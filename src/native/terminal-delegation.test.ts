import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentControlPreferences, TranscriptItem } from "../../shared/agent-contract";
import { delegationPermission } from "../../shared/delegation";
import type { DelegationSignal } from "./native-delegation";
import { createTauriTerminalBridge } from "./tauri-terminal-bridge";
import { createDelegationCoordinator } from "./native-delegation";
import { createNativeDelegationHost } from "./native-delegation-host";
import { createTerminalDelegationAdapter, type TerminalDelegationTiming } from "./terminal-delegation";

const ROLLOUT = "/Users/me/.codex/sessions/2026/12/28/rollout-t1.jsonl";
const AT = () => new Date().toISOString();
const lines = (...rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const user = (content: string): TranscriptItem => ({ id: "u", kind: "message", sessionId: "s", role: "user", content, createdAt: "" }) as TranscriptItem;
const assistant = (content: string): TranscriptItem =>
  ({ id: `a-${content}`, kind: "message", sessionId: "s", role: "assistant", content, createdAt: "" }) as TranscriptItem;

interface Row {
  id: string;
  generation: number;
  running: boolean;
  reported?: boolean;
  status?: { state: string; kind?: string; id?: string };
  argv?: string[];
  pid?: number;
  exitCode?: number;
  input?: {
    seq: number;
    submitSeq: number;
    submitAgeMs?: number;
    typed?: number;
    submitHash?: string;
    submitPasted?: boolean;
    submitSame?: number[];
  };
}

const digest = (text: string) => createHash("sha256").update(text.replace(/\r\n?/gu, "\n").trim()).digest("hex");
const entered = (seq: number, text: string) => ({ seq, submitSeq: seq, submitAgeMs: 1, typed: 0, submitHash: digest(text) });

const adapters: Array<() => void> = [];
afterEach(() => {
  for (const stop of adapters.splice(0)) stop();
});

function fixture(
  options: {
    initial?: unknown[];
    composer?: () => "empty" | "draft" | "unknown";
    sending?: () => Promise<void>;
    loading?: () => Promise<void>;
    unreachable?: () => boolean;
    timing?: Partial<TerminalDelegationTiming>;
    swallowHash?: string;
    resubmitting?: () => boolean;
    oldHost?: boolean;
  } = {},
) {
  let content: string | null = JSON.stringify({ sessions: options.initial ?? [] });
  let nativeHandler: ((payload: unknown) => void) | undefined;
  let hookHandler: ((payload: unknown) => void) | undefined;
  let generation = 0;
  let ids = 0;
  const files = new Map<string, string>();
  const items = new Map<string, TranscriptItem[]>();
  const rows: Row[] = [];
  const sends: Array<{ id: string; text: string; expect?: { generation: number; seq: number } }> = [];
  const resubmits: Array<{ id: string; expect: { generation: number; seq: number }; at: number }> = [];
  const invokeNative = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case "terminal_hooks_start":
        return { claudeSettingsPath: "/hooks/claude-settings.json", ompExtensionPath: "/hooks/omp.js", relayPath: "/hooks/relay.sh" };
      case "terminal_codex_hooks":
        return {
          hooks: (args!.args as string[]).flatMap((argument) => {
            const hook = /command=("(?:[^"\\]|\\.)*")/u.exec(argument)?.[1];
            return hook
              ? [{ key: argument.slice(0, argument.indexOf("=")), currentHash: "sha256:x", command: JSON.parse(hook) as string, source: "sessionFlags" }]
              : [];
          }),
        };
      case "terminal_list":
        if (options.unreachable?.()) throw new Error("terminal host unavailable: Resource temporarily unavailable (os error 35)");
        return rows.map((row) => ({ ...row }));
      case "terminal_start": {
        const request = args!.request as { id: string; cwd: string };
        generation += 1;
        rows.push({ id: request.id, generation, running: true, ...(options.oldHost ? {} : { input: { seq: 0, submitSeq: 0 } }) });
        return { id: request.id, cwd: request.cwd, generation, attached: false, replay: "", replaySeq: 0 };
      }
      case "terminal_send": {
        const sent = args as { id: string; text: string; expect?: { generation: number; seq: number } };
        const row = rows.find((candidate) => candidate.id === sent.id)!;
        if (sent.expect && sent.expect.seq !== row.input!.seq) return { sent: false };
        await options.sending?.();
        sends.push(sent);
        if (options.oldHost) return { sent: true };
        const seq = row.input!.seq + 1;
        row.input = { seq, submitSeq: seq, submitAgeMs: 1, submitHash: options.swallowHash ?? digest(sent.text), submitPasted: true };
        return { sent: true };
      }
      case "terminal_kill": {
        const row = rows.find((candidate) => candidate.id === args!.id);
        if (row) row.running = false;
        return { killed: true };
      }
      case "terminal_resubmit": {
        const sent = args as { id: string; expect: { generation: number; seq: number } };
        resubmits.push({ ...sent, at: Date.now() });
        const row = rows.find((candidate) => candidate.id === sent.id);
        const same = row?.running === true && row.generation === sent.expect.generation && row.input?.seq === sent.expect.seq;
        if (options.oldHost) return { sent: true };
        return { sent: same && (options.resubmitting?.() ?? true) };
      }
      case "terminal_write":
        return null;
      case "terminal_transcript_read": {
        const request = args!.request as { path?: string; claudeCwd?: string; claudeSession?: string; offset: number; limit: number };
        const path = request.path ?? `/claude${request.claudeCwd}/${request.claudeSession}.jsonl`;
        const text = files.get(path);
        if (text === undefined) return { path, missing: true };
        const bytes = new TextEncoder().encode(text);
        const slice = bytes.slice(request.offset, request.offset + request.limit);
        const end = slice.lastIndexOf(10);
        return {
          path,
          size: bytes.length,
          identity: "1:1",
          text: end >= 0 ? new TextDecoder().decode(slice.slice(0, end + 1)) : "",
          consumed: end + 1,
          read: slice.length,
        };
      }
      case "delegate_issue":
        return { command: "/app/themis", args: ["--delegate-mcp"], env: { THEMIS_DELEGATE_SOCKET: "/d.sock", THEMIS_DELEGATE_TOKEN_FILE: "/t" } };
      case "terminal_delegation_config":
        return { path: args?.readWorkspace ? "/data/agent-hooks/claude-read.json" : "/data/delegate-mcp/c.json" };
      default:
        throw new Error(`unexpected ${command}`);
    }
  });
  const bridge = createTauriTerminalBridge(async () => ({ agents: {} }) as unknown as AgentControlPreferences, {
    invokeNative,
    listenEvents: async (handler) => {
      nativeHandler = handler;
      return () => undefined;
    },
    listenHooks: async (handler) => {
      hookHandler = handler;
      return () => undefined;
    },
    listenDragDrop: async () => () => undefined,
    readStore: async () => {
      await options.loading?.();
      return content;
    },
    writeStore: async (_name, next) => {
      content = next;
    },
    readClaudeTranscript: async (_path, sessionId) => items.get(sessionId) ?? [],
    findExecutable: async (name) => (name === "claude" ? "/bin/claude" : name === "codex" ? "/bin/codex" : null),
    programVersion: async () => "2.1.400",
    newId: () => `id${(ids += 1)}`,
    newRef: () => "ref-1",
    readiness: { pollMs: 5 },
  });
  const adapter = createTerminalDelegationAdapter({
    terminal: bridge,
    composerInput: options.composer ?? (() => "empty"),
    timing: { pollMs: 5, watchMs: 10, answerMs: 100, startupNoticeMs: 40, silentMs: 60, acceptMs: 500, deliveryTimeoutMs: 2_000, backgroundMs: 150, settleMs: 80, ...options.timing },
    log: () => undefined,
  });
  const signals: DelegationSignal[] = [];
  const stop = adapter.onSignal((signal) => signals.push(signal));
  adapters.push(() => {
    stop();
    for (const row of rows) nativeHandler?.({ id: row.id, kind: "exit", generation: row.generation, exitCode: 0 });
  });
  const hook = (event: string, session: string, payload: Record<string, unknown> = {}) =>
    hookHandler?.({ kind: "hook", event, session, payload });
  const report = (id: string, payload: string) =>
    nativeHandler?.({ id, kind: "output", generation, data: `\x1b]7501;${payload}\x1b\\` });
  return { bridge, adapter, invokeNative, signals, sends, resubmits, rows, files, items, hook, report, native: (payload: unknown) => nativeHandler?.(payload) };
}

const workerRequest = (agent: "claude" | "codex", access: "read" | "write" = "read") => ({
  delegationId: "dlg-1",
  conductorSessionId: "terminal-lead",
  agent,
  access,
  title: "Worker",
  workspace: "/work",
  permission: delegationPermission(agent, access)!,
});

const message = (text: string) => ({ text, images: [], files: [] });
const turns = (signals: DelegationSignal[]) => signals.filter((signal) => signal.type === "turn");
const codexMain = () => ({ session_id: "t1", transcript_path: ROLLOUT, cwd: "/work" });

async function deliveredClaude(f: ReturnType<typeof fixture>) {
  const { sessionId } = await f.adapter.createSession(workerRequest("claude"));
  const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
  await vi.waitFor(() => expect(f.rows.length).toBe(1));
  f.hook("SessionStart", sessionId, { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl" });
  await expect(delivery).resolves.toBe("prompt");
  f.hook("UserPromptSubmit", sessionId, { prompt: "task" });
  return sessionId;
}

async function deliveredCodex(f: ReturnType<typeof fixture>) {
  const { sessionId } = await f.adapter.createSession(workerRequest("codex"));
  const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
  await vi.waitFor(() => expect(f.rows.length).toBe(1));
  f.report(sessionId, "state=idle:app=codex");
  await expect(delivery).resolves.toBe("prompt");
  f.files.set(ROLLOUT, lines({ timestamp: AT(), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }));
  f.hook("UserPromptSubmit", sessionId, { ...codexMain(), turn_id: "turn-1", prompt: "task" });
  f.report(sessionId, "state=working:app=codex");
  return sessionId;
}

describe("terminal delegation workers", () => {
  it("creates a read worker, hands it the task once ready and completes on the answer", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    expect(f.adapter.owns(sessionId)).toBe(true);
    expect(f.sends).toEqual([{ id: sessionId, text: "task" }]);
    const argv = (f.invokeNative.mock.calls.find(([name]) => name === "terminal_start")![1] as { request: { argv: string[] } }).request.argv;
    expect(argv).toContain("--disallowedTools");
    expect(argv).not.toContain("--mcp-config");

    f.items.set(sessionId, [user("task")]);
    f.hook("Stop", sessionId, { last_assistant_message: "the answer" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(turns(f.signals)).toEqual([]);
    f.items.set(sessionId, [user("task"), assistant("the answer")]);
    await vi.waitFor(() => expect(turns(f.signals)).toEqual([{ type: "turn", sessionId, outcome: "completed", answer: "the answer" }]));
    expect(f.signals.filter((signal) => signal.type === "user_message")).toEqual([]);

    f.hook("UserPromptSubmit", sessionId, { prompt: "also this" });
    await vi.waitFor(() => expect(f.signals).toContainEqual({ type: "user_message", sessionId }));
  });

  it("asks for the user while the agent is stuck before its prompt, and ends it when told", async () => {
    const f = fixture();
    const { sessionId } = await f.adapter.createSession(workerRequest("claude"));
    const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
    await vi.waitFor(() => expect(f.signals).toContainEqual(expect.objectContaining({ type: "needs_user", sessionId })));
    expect(f.sends).toEqual([]);

    await f.adapter.terminate(sessionId);

    await expect(delivery).resolves.toMatchObject({ kind: "not_executed" });
    expect(f.rows[0]!.running).toBe(false);
    expect(f.sends).toEqual([]);
  });

  it("never types into a codex that asks for folder trust and sends once it is gone", async () => {
    const f = fixture();
    const { sessionId } = await f.adapter.createSession(workerRequest("codex"));
    const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
    await vi.waitFor(() => expect(f.rows.length).toBe(1));
    f.report(sessionId, "state=blocked:app=codex:kind=permission:id=startup/trust");
    await vi.waitFor(() => expect(f.signals).toContainEqual(expect.objectContaining({ type: "needs_user", sessionId })));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(f.sends).toEqual([]);

    f.report(sessionId, "state=clear:id=startup/trust");
    f.report(sessionId, "state=idle:app=codex");

    await expect(delivery).resolves.toBe("prompt");
    expect(f.sends).toHaveLength(1);
  });

  it("gives up on a codex that never reports", async () => {
    const f = fixture();
    const { sessionId } = await f.adapter.createSession(workerRequest("codex"));
    await expect(f.bridge.agents.sendMessage(sessionId, message("task"))).resolves.toMatchObject({ kind: "not_executed" });
    expect(f.sends).toEqual([]);
  });

  it("fails a codex turn whose request could not reach the server", async () => {
    const f = fixture();
    const sessionId = await deliveredCodex(f);
    f.files.set(
      ROLLOUT,
      lines({
        timestamp: AT(),
        type: "event_msg",
        payload: {
          type: "task_complete",
          turn_id: "turn-1",
          last_agent_message: null,
          error: { message: "stream disconnected before completion", codex_error_info: { response_stream_disconnected: { http_status_code: null } } },
        },
      }),
    );
    f.report(sessionId, "state=error:app=codex");

    await vi.waitFor(() =>
      expect(turns(f.signals)).toEqual([{ type: "turn", sessionId, outcome: "failed", detail: "stream disconnected before completion" }]),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(turns(f.signals)).toHaveLength(1);
  });

  it("fails a codex turn on an error report even before the rollout explains it", async () => {
    const f = fixture();
    const sessionId = await deliveredCodex(f);
    f.report(sessionId, "state=error:app=codex");

    await vi.waitFor(() => expect(turns(f.signals)).toEqual([expect.objectContaining({ sessionId, outcome: "failed" })]));
  });

  it("reports a usage limit as a limit", async () => {
    const f = fixture();
    const sessionId = await deliveredCodex(f);
    f.files.set(
      ROLLOUT,
      lines({
        timestamp: AT(),
        type: "event_msg",
        payload: { type: "task_complete", turn_id: "turn-1", error: { message: "usage limit", codex_error_info: "usage_limit_exceeded" } },
      }),
    );

    await vi.waitFor(() => expect(turns(f.signals)).toEqual([expect.objectContaining({ sessionId, outcome: "limit" })]));
  });

  it("finds a Claude API error that no hook reports", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.files.set(
      "/claude/work/ref-1.jsonl",
      lines(
        { type: "user", timestamp: AT(), message: { role: "user", content: "task" } },
        { type: "assistant", timestamp: AT(), isApiErrorMessage: true, message: { role: "assistant", content: [{ type: "text", text: "API Error: Connection error." }] } },
      ),
    );

    await vi.waitFor(() =>
      expect(turns(f.signals)).toEqual([{ type: "turn", sessionId, outcome: "failed", detail: "API Error: Connection error." }]),
    );
  });

  it("confirms an interrupt from the transcript", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.files.set("/claude/work/ref-1.jsonl", lines({ type: "user", timestamp: AT(), message: { role: "user", content: "task" } }));
    await expect(f.adapter.interrupt(sessionId)).resolves.toBe(false);
    expect(f.invokeNative).toHaveBeenCalledWith("terminal_write", expect.objectContaining({ id: sessionId }));
    f.files.set(
      "/claude/work/ref-1.jsonl",
      lines(
        { type: "user", timestamp: AT(), message: { role: "user", content: "task" } },
        { type: "user", timestamp: AT(), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
      ),
    );

    await vi.waitFor(() => expect(turns(f.signals)).toEqual([{ type: "turn", sessionId, outcome: "cancelled" }]));
    expect(f.adapter.interrupted(sessionId)).toBe(true);
    await expect(f.adapter.interrupt(sessionId)).resolves.toBe(true);
  });

  it("ends a worker whose terminal is still starting and resolves only once it is gone", async () => {
    const f = fixture();
    const { sessionId } = await f.adapter.createSession(workerRequest("claude"));
    const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));

    await f.adapter.terminate(sessionId);

    await expect(delivery).resolves.toMatchObject({ kind: "not_executed" });
    expect(f.rows.map((row) => row.running)).toEqual([false]);
    expect(f.sends).toEqual([]);
  });

  it("refuses to call a worker ended while its process survives or cannot be listed", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    const answered = f.invokeNative.getMockImplementation()!;
    f.invokeNative.mockImplementation(async (command, args) =>
      command === "terminal_kill" ? { killed: false } : answered(command, args),
    );
    await expect(f.adapter.terminate(sessionId)).rejects.toThrow();
    f.invokeNative.mockImplementation(async (command, args) => (command === "terminal_list" ? null : answered(command, args)));
    await expect(f.adapter.terminate(sessionId)).rejects.toThrow();
    f.invokeNative.mockImplementation(answered);
    await expect(f.adapter.terminate(sessionId)).resolves.toBeUndefined();
  }, 20_000);

  it("names the exit of an agent that ends before it takes the task", async () => {
    const f = fixture();
    const { sessionId } = await f.adapter.createSession(workerRequest("claude"));
    const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
    await vi.waitFor(() => expect(f.rows.length).toBe(1));
    f.native({ id: sessionId, kind: "exit", generation: 1, exitCode: 3 });

    await expect(delivery).resolves.toEqual({ kind: "not_executed", detail: "워커 에이전트가 시작 중에 종료되었습니다 (3)" });
  });

  it("keeps a completion ahead of an exit that follows it, and ignores late failures of that turn", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.hook("Stop", sessionId, { last_assistant_message: "the answer" });
    f.native({ id: sessionId, kind: "exit", generation: 1, exitCode: 0 });
    f.files.set(
      "/claude/work/ref-1.jsonl",
      lines({ type: "assistant", timestamp: AT(), isApiErrorMessage: true, message: { role: "assistant", content: [{ type: "text", text: "API Error" }] } }),
    );
    f.items.set(sessionId, [user("task"), assistant("the answer")]);

    await vi.waitFor(() => expect(f.signals.map((signal) => signal.type)).toContain("exited"));
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(f.signals.filter((signal) => signal.type === "turn" || signal.type === "exited").map((signal) => signal.type)).toEqual([
      "turn",
      "exited",
    ]);
    expect(turns(f.signals)).toEqual([{ type: "turn", sessionId, outcome: "completed", answer: "the answer" }]);
  });

  it("reports an exit and never calls it a completion", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.native({ id: sessionId, kind: "exit", generation: 1, exitCode: 0 });

    await vi.waitFor(() => expect(f.signals).toContainEqual({ type: "exited", sessionId, exitCode: 0 }));
    expect(turns(f.signals)).toEqual([]);
  });
});

describe("terminal delegation conductors", () => {
  async function conductor(f: ReturnType<typeof fixture>) {
    const session = await f.bridge.createSession({ title: "Lead", workspace: "/work", agentKind: "claude", orchestrator: true });
    await f.bridge.start({ token: 1, session: session.id });
    f.hook("SessionStart", session.id, { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl" });
    return session.id;
  }
  const row = (f: ReturnType<typeof fixture>) => f.rows[0]!;

  it("tells the coordinator whether an ended conductor can be continued", async () => {
    const f = fixture();
    const id = await conductor(f);
    f.native({ id, kind: "exit", generation: 1, exitCode: 1 });
    await vi.waitFor(() => expect(f.signals).toContainEqual({ type: "exited", sessionId: id, exitCode: 1 }));

    const kept = fixture();
    const held = await conductor(kept);
    kept.files.set("/claude/work/ref-1.jsonl", lines({ type: "user", timestamp: AT(), message: { role: "user", content: "hi" } }));
    kept.native({ id: held, kind: "exit", generation: 1, exitCode: 0 });
    await vi.waitFor(() => expect(kept.signals).toContainEqual({ type: "exited", sessionId: held, exitCode: 0, resumable: true }));
  });

  it("is empty only until the user types and again after a confirmed submit", async () => {
    const f = fixture();
    const id = await conductor(f);
    await expect(f.adapter.inputState(id)).resolves.toBe("empty");
    row(f).input = { seq: 3, submitSeq: 0 };
    f.native({ id, kind: "input", generation: 1, seq: 3, key: "text" });
    await expect(f.adapter.inputState(id)).resolves.toBe("unknown");
    row(f).input = { seq: 4, submitSeq: 4, submitAgeMs: 10, submitHash: digest("hi") };
    f.hook("UserPromptSubmit", id, { prompt: "hi" });
    await vi.waitFor(async () => expect(await f.adapter.inputState(id)).toBe("empty"));
    row(f).input = { seq: 5, submitSeq: 4, submitAgeMs: 900 };
    await expect(f.adapter.inputState(id)).resolves.toBe("draft");
    delete row(f).input;
    await expect(f.adapter.inputState(id)).resolves.toBe("unknown");
    await vi.waitFor(() => expect(f.signals).toContainEqual({ type: "conductor", sessionId: id }));
  });

  it("wakes a conductor once everything typed into its prompt is deleted again", async () => {
    const f = fixture();
    const id = await conductor(f);
    f.hook("UserPromptSubmit", id, { prompt: "lead" });
    row(f).input = entered(1, "lead");
    f.hook("UserPromptSubmit", id, { prompt: "lead" });
    f.hook("Stop", id, {});
    await vi.waitFor(async () => expect(await f.adapter.inputState(id)).toBe("empty"));

    row(f).input = { seq: 4, submitSeq: 1, typed: 3, submitHash: digest("lead") };
    f.native({ id, kind: "input", generation: 1, seq: 4, key: "text" });
    await expect(f.adapter.wake(id, "wake")).resolves.toBe("deferred");
    await new Promise((resolve) => setTimeout(resolve, 350));
    const before = f.signals.filter((signal) => signal.type === "conductor").length;

    row(f).input = { seq: 7, submitSeq: 1, typed: 0, submitHash: digest("lead") };
    f.native({ id, kind: "input", generation: 1, seq: 7, key: "text" });
    await vi.waitFor(() => expect(f.signals.filter((signal) => signal.type === "conductor").length).toBeGreaterThan(before));
    await expect(f.adapter.inputState(id)).resolves.toBe("empty");
    await expect(f.adapter.wake(id, "wake")).resolves.toBe("sent");
    expect(f.sends.at(-1)).toEqual({ id, text: "wake", expect: { generation: 1, seq: 7 } });
  });

  it("counts the chat composer draft", async () => {
    const f = fixture({ composer: () => "draft" });
    const id = await conductor(f);
    await expect(f.adapter.inputState(id)).resolves.toBe("draft");
    await expect(f.adapter.wake(id, "wake")).resolves.toBe("deferred");
    expect(f.sends).toEqual([]);
  });

  it("wakes an idle conductor only into an untouched input box", async () => {
    const f = fixture();
    const id = await conductor(f);
    await expect(f.adapter.wake(id, "wake")).resolves.toBe("sent");
    expect(f.sends).toEqual([{ id, text: "wake", expect: { generation: 1, seq: 0 } }]);

    row(f).input = { seq: 9, submitSeq: 1, submitAgeMs: 9_000 };
    await expect(f.adapter.wake(id, "again")).resolves.toBe("deferred");
    expect(f.sends).toHaveLength(1);
  });

  it("drops the wake when the user types between the check and the send", async () => {
    const f = fixture();
    const id = await conductor(f);
    f.invokeNative.mockImplementationOnce(async () => [{ ...row(f) }]);
    const state = f.adapter.wake(id, "wake");
    row(f).input = { seq: 1, submitSeq: 0 };

    await expect(state).resolves.toBe("deferred");
    expect(f.sends).toEqual([]);
  });

  it("does not wake a conductor that is working or was interrupted by the user", async () => {
    const f = fixture();
    const id = await conductor(f);
    row(f).input = { seq: 1, submitSeq: 1, submitAgeMs: 1 };
    f.hook("UserPromptSubmit", id, { prompt: "go" });
    await expect(f.adapter.wake(id, "wake")).resolves.toBe("deferred");
    f.native({ id, kind: "input", generation: 1, seq: 2, key: "escape" });
    f.files.set(
      "/claude/work/ref-1.jsonl",
      lines({ type: "user", timestamp: AT(), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }),
    );
    await vi.waitFor(async () => expect((await f.bridge.listSessions()).find((entry) => entry.id === id)?.status).toBe("idle"));
    expect(f.adapter.interrupted(id)).toBe(true);
    await expect(f.adapter.wake(id, "wake")).resolves.toBe("deferred");
    expect(f.sends).toEqual([]);
  });

  it("reads plan mode from the last hook", async () => {
    const f = fixture();
    const id = await conductor(f);
    const session = (await f.bridge.listSessions()).find((candidate) => candidate.id === id)!;
    expect(f.adapter.planMode!(session)).toBe(false);
    f.hook("UserPromptSubmit", id, { prompt: "plan it", permission_mode: "plan" });
    expect(f.adapter.planMode!(session)).toBe(true);
  });
});

describe("terminal delegation leaves ordinary terminals alone", () => {
  it("does not watch or report a session that is neither worker nor conductor", async () => {
    const f = fixture();
    const session = await f.bridge.createSession({ title: "Plain", workspace: "/work", agentKind: "claude" });
    await f.bridge.start({ token: 1, session: session.id });
    f.hook("SessionStart", session.id, { session_id: "ref-1" });
    const listed = () => f.invokeNative.mock.calls.filter(([name]) => name === "terminal_list").length;
    const before = listed();
    f.hook("UserPromptSubmit", session.id, { prompt: "hi" });
    f.native({ id: session.id, kind: "input", generation: 1, seq: 1, key: "escape" });
    f.native({ id: session.id, kind: "exit", generation: 1, exitCode: 0 });
    await new Promise((resolve) => setTimeout(resolve, 350));
    expect(listed()).toBe(before);
    expect(f.signals).toEqual([]);
  });
});

describe("terminal delegation recovery", () => {
  const stored = {
    id: "terminal-w",
    title: "Worker",
    workspace: "/work",
    createdAt: "2026-12-28T00:00:00.000Z",
    agentKind: "claude",
    agentSessionRef: "ref-1",
    transcriptPath: "/claude/work/ref-1.jsonl",
    delegation: { access: "read" },
  };
  const answered = lines(
    { type: "user", timestamp: "2026-12-28T00:00:01.000Z", message: { role: "user", content: "task" } },
    { type: "assistant", timestamp: "2026-12-28T00:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "done" }], stop_reason: "end_turn" } },
  );

  it("tells a finished turn from an ended process after a restart", async () => {
    const f = fixture({ initial: [stored] });
    f.files.set("/claude/work/ref-1.jsonl", answered);
    f.rows.push({ id: "terminal-w", generation: 3, running: true, input: { seq: 1, submitSeq: 1 } });
    const session = (await f.bridge.listSessions())[0]!;
    await expect(f.adapter.inspect("terminal-w", session)).resolves.toEqual({ activity: "idle", turnCompleted: true });
    f.rows[0]!.running = false;
    await expect(f.adapter.inspect("terminal-w", session)).resolves.toEqual({ activity: "exited", turnCompleted: true });
    await expect(f.adapter.inspect("terminal-gone", undefined)).resolves.toEqual({ activity: "missing" });
  });

  it("does not call a worker that never got its task busy", async () => {
    const f = fixture({ initial: [stored] });
    f.rows.push({ id: "terminal-w", generation: 3, running: true, input: { seq: 0, submitSeq: 0 } });
    const session = (await f.bridge.listSessions())[0]!;
    await expect(f.adapter.inspect("terminal-w", session)).resolves.toEqual({ activity: "idle", unsent: true });
  });

  it("keeps watching a turn that was still open", async () => {
    const f = fixture({ initial: [stored] });
    f.files.set("/claude/work/ref-1.jsonl", lines({ type: "user", timestamp: AT(), message: { role: "user", content: "task" } }));
    f.items.set("terminal-w", [user("task")]);
    f.rows.push({ id: "terminal-w", generation: 3, running: true, input: { seq: 1, submitSeq: 1 } });
    const session = (await f.bridge.listSessions())[0]!;
    await expect(f.adapter.inspect("terminal-w", session)).resolves.toEqual({ activity: "working" });
    f.hook("Stop", "terminal-w", { last_assistant_message: "done" });
    f.items.set("terminal-w", [user("task"), assistant("done")]);
    await vi.waitFor(() => expect(turns(f.signals)).toEqual([{ type: "turn", sessionId: "terminal-w", outcome: "completed", answer: "done" }]));
  });
});

describe("terminal delegation activity", () => {
  const working = (signals: DelegationSignal[]) => signals.filter((signal) => signal.type === "working").length;

  it("says a worker is still working each time its transcript grows, and nothing while it stands still", async () => {
    const f = fixture();
    const sessionId = await deliveredCodex(f);
    await pause(40);
    const before = working(f.signals);
    await pause(60);
    expect(working(f.signals)).toBe(before);
    f.files.set(ROLLOUT, f.files.get(ROLLOUT)! + lines({ timestamp: AT(), type: "event_msg", payload: { type: "agent_message", message: "…" } }));
    await vi.waitFor(() => expect(working(f.signals)).toBe(before + 1));
    await pause(40);
    expect(working(f.signals)).toBe(before + 1);
    expect(f.signals.at(-1)).toEqual({ type: "working", sessionId });
  });

  it("does not call a worker that waits for an approval working because its transcript grew", async () => {
    const f = fixture();
    const sessionId = await deliveredCodex(f);
    await pause(40);
    f.report(sessionId, "state=blocked:app=codex");
    await pause(20);
    const before = working(f.signals);
    f.files.set(ROLLOUT, f.files.get(ROLLOUT)! + lines({ timestamp: AT(), type: "event_msg", payload: { type: "agent_message", message: "…" } }));
    await pause(60);
    expect(working(f.signals)).toBe(before);
  });
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const WAITING_ON_BACKGROUND = "백그라운드 작업이 끝나기를 기다리고 있습니다";
const shellTask = [{ id: "task-1", type: "shell", status: "running", description: "test", command: "npm test" }];
const notices = (signals: DelegationSignal[]) =>
  signals.filter((signal) => signal.type === "needs_user" && signal.summary === WAITING_ON_BACKGROUND);
const escapes = (f: ReturnType<typeof fixture>) =>
  f.invokeNative.mock.calls.filter(([name, args]) => name === "terminal_write" && (args as { data: string }).data.length > 0);

describe("terminal delegation background work", () => {
  it("keeps the turn open while a Stop still has background work and completes on the later answer", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.items.set(sessionId, [user("task"), assistant("still running")]);
    f.hook("Stop", sessionId, { last_assistant_message: "still running", background_tasks: shellTask, session_crons: [] });
    await pause(60);
    expect(turns(f.signals)).toEqual([]);

    f.hook("UserPromptSubmit", sessionId, { prompt: "<task-notification>\n<task-id>task-1</task-id>\n</task-notification>" });
    await pause(250);
    expect(notices(f.signals)).toEqual([]);
    expect(turns(f.signals)).toEqual([]);
    f.items.set(sessionId, [user("task"), assistant("still running"), user("<task-notification>"), assistant("3 failed")]);
    f.hook("Stop", sessionId, { last_assistant_message: "3 failed", background_tasks: [], session_crons: [] });

    await vi.waitFor(() => expect(turns(f.signals)).toEqual([{ type: "turn", sessionId, outcome: "completed", answer: "3 failed" }]));
    expect(f.signals.filter((signal) => signal.type === "user_message")).toEqual([]);
  });

  it("asks for the user when background work or a scheduled wake-up brings no further Stop", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.hook("Stop", sessionId, { last_assistant_message: "waiting", session_crons: [{ id: "c1", schedule: "* * * * *", recurring: false, prompt: "check" }] });
    await pause(60);
    expect(notices(f.signals)).toEqual([]);

    await vi.waitFor(() => expect(notices(f.signals)).toEqual([{ type: "needs_user", sessionId, summary: WAITING_ON_BACKGROUND }]));
    expect(turns(f.signals)).toEqual([]);
    await expect(f.adapter.interrupt(sessionId)).resolves.toBe(true);
    expect(f.rows[0]!.running).toBe(false);
  });

  it("goes on waiting for background work after a restart and completes on the next Stop", async () => {
    const stored = {
      id: "terminal-w",
      title: "Worker",
      workspace: "/work",
      createdAt: "2026-12-28T00:00:00.000Z",
      agentKind: "claude",
      agentSessionRef: "ref-1",
      transcriptPath: "/claude/work/ref-1.jsonl",
      delegation: { access: "read" },
    };
    const f = fixture({ initial: [stored] });
    f.files.set(
      "/claude/work/ref-1.jsonl",
      lines(
        { type: "user", timestamp: AT(), message: { role: "user", content: "task" } },
        { type: "user", timestamp: AT(), message: { role: "user", content: [{ type: "tool_result", content: "started" }] }, toolUseResult: { backgroundTaskId: "b1" } },
        { type: "assistant", timestamp: AT(), message: { role: "assistant", content: [{ type: "text", text: "still running" }], stop_reason: "end_turn" } },
      ),
    );
    f.items.set("terminal-w", [user("task"), assistant("still running")]);
    f.rows.push({ id: "terminal-w", generation: 3, running: true, input: { seq: 1, submitSeq: 1 } });
    const session = (await f.bridge.listSessions())[0]!;

    await expect(f.adapter.inspect("terminal-w", session)).resolves.toEqual({ activity: "working" });
    await vi.waitFor(() => expect(notices(f.signals)).toEqual([{ type: "needs_user", sessionId: "terminal-w", summary: WAITING_ON_BACKGROUND }]));
    f.items.set("terminal-w", [user("task"), assistant("done")]);
    f.hook("Stop", "terminal-w", { last_assistant_message: "done", background_tasks: [] });
    await vi.waitFor(() => expect(turns(f.signals)).toEqual([{ type: "turn", sessionId: "terminal-w", outcome: "completed", answer: "done" }]));
  });
});

describe("terminal delegation cancel before the prompt is accepted", () => {
  it("presses Escape and reports the stop as unconfirmed", async () => {
    const f = fixture();
    const { sessionId } = await f.adapter.createSession(workerRequest("claude"));
    const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
    await vi.waitFor(() => expect(f.rows.length).toBe(1));
    f.hook("SessionStart", sessionId, { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl" });
    await expect(delivery).resolves.toBe("prompt");

    await expect(f.adapter.interrupt(sessionId)).resolves.toBe(false);
    expect(escapes(f)).toHaveLength(1);

    await pause(600);
    expect(turns(f.signals)).toEqual([]);
    f.hook("UserPromptSubmit", sessionId, { prompt: "task" });
    await pause(20);
    expect(f.signals.filter((signal) => signal.type === "user_message")).toEqual([]);
  });

  it("waits for a task that is being typed and then presses Escape", async () => {
    let release = (): void => undefined;
    const typing = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = false;
    const f = fixture({
      sending: () => {
        started = true;
        return typing;
      },
    });
    const { sessionId } = await f.adapter.createSession(workerRequest("claude"));
    const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
    await vi.waitFor(() => expect(f.rows.length).toBe(1));
    f.hook("SessionStart", sessionId, { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl" });
    await vi.waitFor(() => expect(started).toBe(true));

    const stopped = f.adapter.interrupt(sessionId);
    await pause(20);
    expect(escapes(f)).toHaveLength(0);
    release();

    await expect(stopped).resolves.toBe(false);
    expect(escapes(f)).toHaveLength(1);
    await expect(delivery).resolves.toBe("prompt");
  });
});

describe("terminal delegation conductor interrupts", () => {
  async function conductor(f: ReturnType<typeof fixture>) {
    const session = await f.bridge.createSession({ title: "Lead", workspace: "/work", agentKind: "claude", orchestrator: true });
    await f.bridge.start({ token: 1, session: session.id });
    f.hook("SessionStart", session.id, { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl" });
    return session.id;
  }
  const conductorNotices = (f: ReturnType<typeof fixture>) => f.signals.filter((signal) => signal.type === "conductor").length;
  const submissions = (f: ReturnType<typeof fixture>) => f.signals.filter((signal) => signal.type === "user_message").length;
  const interruptedTranscript = () =>
    lines(
      { type: "user", timestamp: AT(), message: { role: "user", content: "go" } },
      { type: "user", timestamp: AT(), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } },
    );

  it("signals an interrupt it only finds in the transcript and the user's next submission", async () => {
    const f = fixture();
    const id = await conductor(f);
    f.hook("UserPromptSubmit", id, { prompt: "go" });
    await vi.waitFor(() => expect(submissions(f)).toBe(1));
    await pause(400);
    const before = conductorNotices(f);
    f.files.set("/claude/work/ref-1.jsonl", interruptedTranscript());

    await vi.waitFor(() => expect(f.adapter.interrupted(id)).toBe(true));
    await vi.waitFor(() => expect(conductorNotices(f)).toBeGreaterThan(before));

    f.hook("UserPromptSubmit", id, { prompt: "again" });
    expect(f.adapter.interrupted(id)).toBe(false);
    await vi.waitFor(() => expect(submissions(f)).toBe(2));
  });

  it("does not call its own wake or a background notification a user submission", async () => {
    const f = fixture();
    const id = await conductor(f);
    await expect(f.adapter.wake(id, "wake up")).resolves.toBe("sent");
    f.hook("UserPromptSubmit", id, { prompt: "wake up" });
    f.hook("Stop", id, {});
    f.hook("UserPromptSubmit", id, { prompt: "<task-notification>\n</task-notification>" });
    f.hook("Stop", id, {});
    await pause(20);
    expect(submissions(f)).toBe(0);
    f.hook("UserPromptSubmit", id, { prompt: "wake up" });
    await vi.waitFor(() => expect(submissions(f)).toBe(1));
  });

  it("forgets an Escape that did not stop the turn once the turn completes", async () => {
    const f = fixture();
    const id = await conductor(f);
    f.hook("UserPromptSubmit", id, { prompt: "go" });
    f.native({ id, kind: "input", generation: 1, seq: 2, key: "escape" });
    expect(f.adapter.interrupted(id)).toBe(true);
    f.hook("Stop", id, { last_assistant_message: "done" });
    expect(f.adapter.interrupted(id)).toBe(false);
  });
});

const promptRow = () => ({ type: "user", timestamp: AT(), message: { role: "user", content: "task" } });
const agentLaunchRow = () => ({
  type: "user",
  timestamp: AT(),
  toolUseResult: { status: "async_launched", agentId: "a1" },
  message: { role: "user", content: [{ type: "tool_result", content: "ok" }] },
});
const writes = (f: ReturnType<typeof fixture>) => f.invokeNative.mock.calls.filter(([name]) => name === "terminal_write").length;

describe("terminal delegation cancel with work in the background", () => {
  const ended = async (f: ReturnType<typeof fixture>, sessionId: string) => {
    await expect(f.adapter.interrupt(sessionId)).resolves.toBe(true);
    expect(f.rows[0]!.running).toBe(false);
    expect(writes(f)).toBe(0);
    expect((await f.bridge.listSessions()).map((session) => session.id)).toContain(sessionId);
  };

  it("ends the process of a claude worker that is waiting on background work", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.files.set("/claude/work/ref-1.jsonl", lines(promptRow()));
    f.hook("Stop", sessionId, { last_assistant_message: "waiting", background_tasks: shellTask, session_crons: [] });
    await ended(f, sessionId);
  });

  it("ends the process when the running turn already launched background work", async () => {
    const written = fixture();
    const first = await deliveredClaude(written);
    written.files.set("/claude/work/ref-1.jsonl", lines(promptRow(), agentLaunchRow()));
    await ended(written, first);

    const hooked = fixture();
    const second = await deliveredClaude(hooked);
    hooked.files.set("/claude/work/ref-1.jsonl", lines(promptRow()));
    hooked.hook("PreToolUse", second, { tool_name: "Agent", tool_input: {} });
    await ended(hooked, second);
  });

  it("ends the process when it cannot tell whether anything was launched", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    await ended(f, sessionId);
  });

  it("presses Escape for a claude turn that launched nothing", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.files.set("/claude/work/ref-1.jsonl", lines(promptRow()));
    f.hook("PreToolUse", sessionId, { tool_name: "Bash", tool_input: { command: "ls" } });
    await expect(f.adapter.interrupt(sessionId)).resolves.toBe(false);
    expect(writes(f)).toBe(1);
    expect(f.rows[0]!.running).toBe(true);
  });

  it("ends the process before confirming a cancel when work was launched as Escape went in", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.files.set("/claude/work/ref-1.jsonl", lines(promptRow()));
    await expect(f.adapter.interrupt(sessionId)).resolves.toBe(false);
    let runningWhenConfirmed: boolean | undefined;
    f.adapter.onSignal((signal) => {
      if (signal.type === "turn") runningWhenConfirmed = f.rows[0]!.running;
    });
    f.files.set(
      "/claude/work/ref-1.jsonl",
      lines(promptRow(), agentLaunchRow(), {
        type: "user",
        timestamp: AT(),
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      }),
    );
    await vi.waitFor(() => expect(turns(f.signals)).toEqual([{ type: "turn", sessionId, outcome: "cancelled" }]));
    expect(runningWhenConfirmed).toBe(false);
  });

  it("leaves a worker the user stops by hand running", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.files.set(
      "/claude/work/ref-1.jsonl",
      lines(promptRow(), agentLaunchRow(), {
        type: "user",
        timestamp: AT(),
        message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] },
      }),
    );
    await vi.waitFor(() => expect(turns(f.signals)).toEqual([{ type: "turn", sessionId, outcome: "cancelled" }]));
    expect(f.rows[0]!.running).toBe(true);
  });

  it("drops the background notice once a tool runs again", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    f.hook("Stop", sessionId, { last_assistant_message: "waiting", background_tasks: shellTask, session_crons: [] });
    await pause(40);
    f.hook("PreToolUse", sessionId, { tool_name: "Read", tool_input: {} });
    await pause(250);
    expect(notices(f.signals)).toEqual([]);
    expect(turns(f.signals)).toEqual([]);
  });

  it("keeps idle updates of an open delegation turn away from the coordinator", async () => {
    const f = fixture();
    const agents = f.bridge.agents;
    const host = createNativeDelegationHost({
      bridge: {
        listSessions: () => agents.listSessions(),
        createSession: (input) => agents.createSession(input),
        sendMessage: (id, input) => agents.sendMessage(id, input),
        cancelRun: (id) => agents.cancelRun(id),
        getTranscript: (id) => f.bridge.getTranscript(id),
        onEvent: (listener) => agents.onEvent(listener),
      },
      terminal: f.adapter,
      invokeNative: async () => null,
      draftChanges: () => () => undefined,
      git: {} as never,
    });
    const seen: DelegationSignal[] = [];
    host.onSignal((signal) => seen.push(signal));
    const sessionId = await deliveredClaude(f);
    const idle = () => seen.filter((signal) => signal.type === "idle" && signal.sessionId === sessionId).length;
    const before = idle();

    f.hook("Stop", sessionId, { last_assistant_message: "waiting", background_tasks: shellTask, session_crons: [] });
    await agents.markSessionRead(sessionId);
    expect(idle()).toBe(before);

    f.items.set(sessionId, [user("task"), assistant("done")]);
    f.hook("UserPromptSubmit", sessionId, { prompt: "<task-notification>" });
    expect(idle()).toBe(before);
    f.hook("Stop", sessionId, { last_assistant_message: "done", background_tasks: [], session_crons: [] });
    expect(idle()).toBeGreaterThan(before);
    await vi.waitFor(() => expect(turns(f.signals)).toHaveLength(1));
    host.dispose();
  });
});

const CLAUDE_LOG = "/claude/work/ref-1.jsonl";
const LEAD_LOG = "/claude/work/lead.jsonl";
const NOT_SENT = "앱이 다시 시작되어 작업을 보내지 못했습니다. 워커 터미널에서 직접 입력하거나 취소해 주세요";
const lead = {
  id: "terminal-lead",
  title: "Lead",
  workspace: "/work",
  createdAt: "2026-12-28T00:00:00.000Z",
  agentKind: "claude",
  agentSessionRef: "lead",
  transcriptPath: LEAD_LOG,
  orchestrator: true,
};
const workerRecord = (agent: "claude" | "codex", extra: Record<string, unknown> = {}) => ({
  id: "terminal-w",
  title: "Worker",
  workspace: "/work",
  createdAt: "2026-12-28T00:00:00.000Z",
  agentKind: agent,
  ...(agent === "codex" ? { agentSessionRef: "t1", transcriptPath: ROLLOUT } : { agentSessionRef: "ref-1", transcriptPath: CLAUDE_LOG }),
  delegation: { access: "read" },
  ...extra,
});
const codexOpen = () => ({ timestamp: AT(), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } });
const codexDone = (text: string) => ({ timestamp: AT(), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1", last_agent_message: text } });
const codexItems = (text: string) => ({ timestamp: AT(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text }] } });
const codexAsked = () => ({ timestamp: AT(), type: "event_msg", payload: { type: "user_message", message: "task" } });
const claudeAsked = () => ({ type: "user", timestamp: AT(), message: { role: "user", content: "task" } });
const claudeDone = (text: string) => ({
  type: "assistant",
  timestamp: AT(),
  message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" },
});
const claudeCalling = () => ({
  type: "assistant",
  timestamp: AT(),
  message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "x" } }], stop_reason: "tool_use" },
});

interface Boot {
  agent?: "claude" | "codex";
  state?: string;
  resumeState?: string;
  session?: Record<string, unknown>;
  row?: Partial<Row>;
  files?: Record<string, unknown[]>;
  items?: TranscriptItem[];
  unreachable?: () => boolean;
}

async function restarted(plan: Boot) {
  const agent = plan.agent ?? "claude";
  const f = fixture({
    initial: [lead, workerRecord(agent, plan.session)],
    loading: () => new Promise((resolve) => setTimeout(resolve, 30)),
    ...(plan.unreachable ? { unreachable: plan.unreachable } : {}),
  });
  for (const [path, rows] of Object.entries(plan.files ?? {})) f.files.set(path, lines(...rows));
  if (plan.items) f.items.set("terminal-w", plan.items);
  f.rows.push(
    { id: "terminal-lead", generation: 1, running: true, argv: ["/bin/claude", "--settings", "/hooks/claude-settings.json"], input: { seq: 0, submitSeq: 0 } },
    { id: "terminal-w", generation: 1, running: true, input: { seq: 0, submitSeq: 0 }, ...plan.row },
  );
  const at = Date.now();
  const store = new Map([
    [
      "delegations.json",
      JSON.stringify({
        delegations: [
          {
            id: "dlg-1",
            requestId: "r1",
            conductorSessionId: "terminal-lead",
            agent,
            access: "read",
            title: "Worker",
            sessionId: "terminal-w",
            workspace: "/work",
            state: plan.state ?? "running",
            ...(plan.resumeState ? { resumeState: plan.resumeState, attention: "워커 터미널에서 시작 확인이 필요합니다" } : {}),
            createdAt: at,
            updatedAt: at,
            activityAt: at,
            seq: 1,
            reportedSeq: 0,
          },
        ],
        wakeOff: [],
        workers: ["terminal-w"],
      }),
    ],
  ]);
  const agents = f.bridge.agents;
  const host = createNativeDelegationHost({
    bridge: {
      listSessions: () => agents.listSessions(),
      createSession: (input) => agents.createSession(input),
      sendMessage: (id, input) => agents.sendMessage(id, input),
      cancelRun: (id) => agents.cancelRun(id),
      getTranscript: (id) => f.bridge.getTranscript(id),
      onEvent: (listener) => agents.onEvent(listener),
    },
    terminal: f.adapter,
    invokeNative: async () => null,
    draftChanges: () => () => undefined,
    composerInput: () => "empty",
    git: {} as never,
  });
  const coordinator = createDelegationCoordinator({
    host,
    readStore: async (name) => store.get(name) ?? null,
    writeStore: async (name, content) => {
      store.set(name, content);
    },
    deleteStore: async () => undefined,
    dataDir: async () => "/data",
    wakeDelayMs: 20,
  });
  adapters.push(() => {
    coordinator.dispose();
    host.dispose();
  });
  await coordinator.start();
  const record = () => coordinator.list()[0]!;
  const killed = () => f.invokeNative.mock.calls.filter(([name]) => name === "terminal_kill").length;
  return { f, coordinator, host, record, killed };
}

describe("terminal delegation after the app restarts", () => {
  const working = { reported: true, status: { state: "working" } };

  it("takes a codex turn over while the sessions are still loading and delivers its answer", async () => {
    const boot = await restarted({ agent: "codex", row: working, files: { [ROLLOUT]: [codexOpen(), codexAsked()] } });
    await pause(250);
    expect(boot.record().state).toBe("running");
    expect(boot.killed()).toBe(0);

    boot.f.files.set(ROLLOUT, lines(codexOpen(), codexAsked(), codexItems("add"), codexDone("add")));
    await vi.waitFor(() => expect(boot.record()).toMatchObject({ state: "completed", answer: "add" }), { timeout: 3_000 });
  });

  it("delivers the answer of a turn that ended while the app was closed", async () => {
    const codex = await restarted({
      agent: "codex",
      row: { reported: true, status: { state: "done" } },
      files: { [ROLLOUT]: [codexOpen(), codexAsked(), codexItems("add"), codexDone("add")] },
    });
    await vi.waitFor(() => expect(codex.record()).toMatchObject({ state: "completed", answer: "add" }), { timeout: 3_000 });

    const claude = await restarted({
      files: { [CLAUDE_LOG]: [claudeAsked(), claudeDone("sum")] },
      items: [user("task"), assistant("sum")],
      session: { agentStatus: "running" },
    });
    await vi.waitFor(() => expect(claude.record()).toMatchObject({ state: "completed", answer: "sum" }), { timeout: 3_000 });
    expect(claude.killed()).toBe(0);
  });

  it("waits for a status that is not known yet and then follows the open turn", async () => {
    const boot = await restarted({
      row: { argv: ["/bin/claude", "--settings", "/hooks/claude-read-terminal-w.json"] },
      files: { [CLAUDE_LOG]: [claudeAsked()] },
      items: [user("task")],
    });
    await pause(250);
    expect(boot.record().state).toBe("running");

    boot.f.items.set("terminal-w", [user("task"), assistant("late")]);
    boot.f.hook("Stop", "terminal-w", { last_assistant_message: "late", background_tasks: [], session_crons: [] });
    await vi.waitFor(() => expect(boot.record()).toMatchObject({ state: "completed", answer: "late" }), { timeout: 3_000 });
  });

  it("keeps a worker stuck at its start-up notice waiting for the user and sends nothing again", async () => {
    const boot = await restarted({ state: "needs_user", resumeState: "starting" });
    await vi.waitFor(() => expect(boot.record().attention).toBe(NOT_SENT), { timeout: 3_000 });
    boot.f.hook("SessionStart", "terminal-w", { session_id: "ref-1", transcript_path: CLAUDE_LOG });
    await boot.f.bridge.agents.markSessionRead("terminal-w");
    await pause(50);
    expect(boot.record().state).toBe("needs_user");
    expect(boot.f.sends).toEqual([]);

    boot.f.files.set(CLAUDE_LOG, lines(claudeAsked()));
    boot.f.hook("UserPromptSubmit", "terminal-w", { prompt: "task" });
    await vi.waitFor(() => expect(boot.record().state).toBe("running"));
    boot.f.items.set("terminal-w", [user("task"), assistant("typed")]);
    boot.f.hook("Stop", "terminal-w", { last_assistant_message: "typed", background_tasks: [], session_crons: [] });
    await vi.waitFor(() => expect(boot.record()).toMatchObject({ state: "completed", answer: "typed" }), { timeout: 3_000 });
  });

  it("asks for a task that was never sent and does not send it", async () => {
    const boot = await restarted({ state: "starting" });
    await vi.waitFor(() => expect(boot.record()).toMatchObject({ state: "needs_user", attention: NOT_SENT }), { timeout: 3_000 });
    expect(boot.f.sends).toEqual([]);
    expect(boot.killed()).toBe(0);
  });

  it("keeps a worker that was waiting for an approval waiting until it works again", async () => {
    const boot = await restarted({
      state: "needs_user",
      resumeState: "running",
      session: { agentStatus: "waiting" },
      row: { argv: ["/bin/claude", "--settings", "/hooks/claude-read-terminal-w.json"] },
      files: { [CLAUDE_LOG]: [claudeAsked(), claudeCalling()] },
      items: [user("task")],
    });
    await pause(250);
    await boot.f.bridge.agents.markSessionRead("terminal-w");
    await pause(50);
    expect(boot.record().state).toBe("needs_user");

    boot.f.hook("PostToolUse", "terminal-w", { tool_name: "Bash", tool_input: {} });
    await vi.waitFor(() => expect(boot.record().state).toBe("running"));
  });

  it("wakes the conductor for a result that arrives after the restart once its prompt is known to be empty", async () => {
    const boot = await restarted({ agent: "codex", row: working, files: { [ROLLOUT]: [codexOpen(), codexAsked()] } });
    boot.f.rows[0]!.input = { seq: 4, submitSeq: 4, submitAgeMs: 90_000 };
    await pause(150);
    boot.f.files.set(ROLLOUT, lines(codexOpen(), codexAsked(), codexItems("add"), codexDone("add")));
    await vi.waitFor(() => expect(boot.record().state).toBe("completed"), { timeout: 3_000 });
    await pause(100);
    expect(boot.f.sends).toEqual([]);
    expect(boot.record().reportedSeq).toBeLessThan(boot.record().seq);

    boot.f.rows[0]!.input = entered(6, "status?");
    boot.f.hook("UserPromptSubmit", "terminal-lead", { prompt: "status?" });
    boot.f.hook("Stop", "terminal-lead", { last_assistant_message: "ok", background_tasks: [], session_crons: [] });
    await vi.waitFor(() => expect(boot.f.sends.map((sent) => sent.id)).toEqual(["terminal-lead"]), { timeout: 3_000 });
  });

  it("keeps a delegation as it is while the terminal host cannot be reached and follows it afterwards", async () => {
    let down = true;
    const boot = await restarted({
      unreachable: () => down,
      row: { reported: true, status: { state: "working" } },
      files: { [CLAUDE_LOG]: [claudeAsked()] },
      items: [user("task")],
      session: { agentStatus: "running" },
    });
    await pause(300);
    expect(boot.record().state).toBe("running");
    expect(boot.killed()).toBe(0);

    down = false;
    await pause(150);
    expect(boot.record().state).toBe("running");
    boot.f.items.set("terminal-w", [user("task"), assistant("late")]);
    boot.f.hook("Stop", "terminal-w", { last_assistant_message: "late", background_tasks: [], session_crons: [] });
    await vi.waitFor(() => expect(boot.record()).toMatchObject({ state: "completed", answer: "late" }), { timeout: 3_000 });
  });

  it("does not call a task unsent before the terminal host answers", async () => {
    let down = true;
    const boot = await restarted({ unreachable: () => down, state: "starting" });
    await pause(300);
    expect(boot.record().state).toBe("starting");

    down = false;
    await vi.waitFor(() => expect(boot.record()).toMatchObject({ state: "needs_user", attention: NOT_SENT }), { timeout: 3_000 });
    expect(boot.f.sends).toEqual([]);
    expect(boot.killed()).toBe(0);
  });

  it("does not report a worker stopped while the terminal host cannot be reached", async () => {
    let down = true;
    const boot = await restarted({
      unreachable: () => down,
      row: { reported: true, status: { state: "working" } },
      files: { [CLAUDE_LOG]: [claudeAsked()] },
      items: [user("task")],
    });
    await pause(50);
    const stopped = vi.fn();
    void boot.f.adapter.interrupt("terminal-w").then(stopped);
    await pause(150);
    expect(stopped).not.toHaveBeenCalled();
    expect(boot.killed()).toBe(0);

    down = false;
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledWith(false), { timeout: 3_000 });
  });
});

describe("terminal delegation conductor input evidence", () => {
  async function ready(f: ReturnType<typeof fixture>) {
    const session = await f.bridge.createSession({ title: "Lead", workspace: "/work", agentKind: "claude", orchestrator: true });
    await f.bridge.start({ token: 1, session: session.id });
    f.hook("SessionStart", session.id, { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl" });
    f.rows[0]!.input = entered(1, "lead");
    f.hook("UserPromptSubmit", session.id, { prompt: "lead" });
    f.hook("Stop", session.id, {});
    await vi.waitFor(async () => expect(await f.adapter.inputState(session.id)).toBe("empty"));
    return session.id;
  }
  const submit = async (f: ReturnType<typeof fixture>, id: string, prompt: string) => {
    f.hook("UserPromptSubmit", id, { prompt });
    f.hook("Stop", id, {});
    await pause(40);
  };
  const heldBack = async (f: ReturnType<typeof fixture>, id: string) => {
    const sent = f.sends.length;
    expect(await f.adapter.inputState(id)).not.toBe("empty");
    await expect(f.adapter.wake(id, "wake")).resolves.toBe("deferred");
    expect(f.sends).toHaveLength(sent);
  };

  it("does not take a background notification as proof that a newline Enter emptied the box", async () => {
    const f = fixture();
    const id = await ready(f);
    f.rows[0]!.input = entered(12, "first line\\");
    await submit(f, id, "<task-notification>\n<task-id>t</task-id>\n</task-notification>");
    await heldBack(f, id);
  });

  it("does not take a queued prompt as proof that a newline Enter emptied the box", async () => {
    const f = fixture();
    const id = await ready(f);
    f.rows[0]!.input = entered(20, "half a thought\\");
    await submit(f, id, "queued earlier");
    await heldBack(f, id);
  });

  it("does not take its own wake as proof for an Enter the user pressed after it", async () => {
    const f = fixture();
    const id = await ready(f);
    await expect(f.adapter.wake(id, "wake up")).resolves.toBe("sent");
    f.rows[0]!.input = entered(9, "my draft\\");
    await submit(f, id, "wake up");
    await heldBack(f, id);
  });

  it("stays unknown when the terminal cannot say what the Enter submitted", async () => {
    const f = fixture();
    const id = await ready(f);
    f.rows[0]!.input = { seq: 8, submitSeq: 8, submitAgeMs: 1, typed: 0 };
    await submit(f, id, "edited in place");
    await heldBack(f, id);
  });

  it("applies the confirmations in the order the prompts were submitted", async () => {
    const f = fixture();
    const id = await ready(f);
    const answered = f.invokeNative.getMockImplementation()!;
    f.rows[0]!.input = entered(3, "one");
    const older = await answered("terminal_list");
    f.invokeNative.mockImplementationOnce(async () => {
      await pause(40);
      return older;
    });
    f.hook("UserPromptSubmit", id, { prompt: "one" });
    f.rows[0]!.input = entered(5, "two");
    f.hook("UserPromptSubmit", id, { prompt: "two" });
    f.hook("Stop", id, {});
    await pause(80);
    await expect(f.adapter.inputState(id)).resolves.toBe("empty");
  });

  it("keeps waking after a long message the CLI hands back wrapped as pasted content", async () => {
    const f = fixture();
    const id = await ready(f);
    const long = "one\ntwo\nthree\nfour";
    await expect(f.adapter.wake(id, long)).resolves.toBe("sent");
    await submit(f, id, `\n\n<pasted_content id="1a2b">\n${long}\n</pasted_content id="1a2b">\n`);
    expect(f.signals.filter((signal) => signal.type === "user_message")).toHaveLength(1);
    await expect(f.adapter.wake(id, "next")).resolves.toBe("sent");
  });

  it("confirms a prompt that waited in the queue and not an identical one still waiting", async () => {
    const f = fixture();
    const id = await ready(f);
    f.rows[0]!.input = { ...entered(9, "go on"), submitAgeMs: 90_000, submitSame: [5, 9] };
    await submit(f, id, "go on");
    await heldBack(f, id);
    await submit(f, id, "go on");
    await expect(f.adapter.wake(id, "wake")).resolves.toBe("sent");
  });

  it("keeps waking a conductor after its own wakes and plain or multi-line submits", async () => {
    const f = fixture();
    const id = await ready(f);
    await expect(f.adapter.wake(id, "first")).resolves.toBe("sent");
    await submit(f, id, "first");
    await expect(f.adapter.wake(id, "second")).resolves.toBe("sent");
    await submit(f, id, "second");
    f.rows[0]!.input = entered(30, "one\ntwo");
    await submit(f, id, "  one\r\ntwo\n");
    await expect(f.adapter.wake(id, "third")).resolves.toBe("sent");
  });
});

describe("terminal delegation reading and waiting", () => {
  const contentReads = (f: ReturnType<typeof fixture>) =>
    f.invokeNative.mock.calls.filter(
      ([name, args]) => name === "terminal_transcript_read" && (args!.request as { limit: number }).limit > 0,
    ).length;

  it("does not read an unchanged transcript again between inspections", async () => {
    const f = fixture();
    const sessionId = await deliveredCodex(f);
    await f.adapter.inspect(sessionId, undefined);
    await pause(40);
    const read = contentReads(f);

    await f.adapter.inspect(sessionId, undefined);
    await pause(40);

    expect(contentReads(f)).toBe(read);
  });

  it("clears the acceptance timer once the task is submitted", async () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    const f = fixture({ timing: { acceptMs: 45_678 } });

    await deliveredClaude(f);

    const timers = set.mock.calls.flatMap(([, ms], index) => (ms === 45_678 ? [set.mock.results[index]!.value] : []));
    expect(timers).toHaveLength(1);
    for (const timer of timers) expect(cleared.mock.calls.map(([handle]) => handle)).toContain(timer);
    set.mockRestore();
    cleared.mockRestore();
  });

  it("clears the acceptance timer when the worker is ended before it submits", async () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    const cleared = vi.spyOn(globalThis, "clearTimeout");
    const f = fixture({ timing: { acceptMs: 45_678 } });
    const { sessionId } = await f.adapter.createSession(workerRequest("claude"));
    const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
    await vi.waitFor(() => expect(f.rows.length).toBe(1));
    f.hook("SessionStart", sessionId, { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl" });
    await expect(delivery).resolves.toBe("prompt");

    await f.adapter.terminate(sessionId);

    const timers = set.mock.calls.flatMap(([, ms], index) => (ms === 45_678 ? [set.mock.results[index]!.value] : []));
    expect(timers).toHaveLength(1);
    expect(cleared.mock.calls.map(([handle]) => handle)).toContain(timers[0]);
    set.mockRestore();
    cleared.mockRestore();
  });

  it("hands over the task as soon as the worker reports ready, without waiting for a poll", async () => {
    const f = fixture({ timing: { pollMs: 60_000, startupNoticeMs: 120_000, deliveryTimeoutMs: 600_000 } });
    const { sessionId } = await f.adapter.createSession(workerRequest("claude"));
    const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
    await vi.waitFor(() => expect(f.rows.length).toBe(1));

    f.hook("SessionStart", sessionId, { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl" });

    await expect(delivery).resolves.toBe("prompt");
  });

  it("ends a waiting delivery at once when the worker is terminated", async () => {
    const f = fixture({ timing: { pollMs: 60_000, deliveryTimeoutMs: 600_000 } });
    const { sessionId } = await f.adapter.createSession(workerRequest("claude"));
    const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
    await vi.waitFor(() => expect(f.rows.length).toBe(1));

    await f.adapter.terminate(sessionId);

    await expect(delivery).resolves.toMatchObject({ kind: "not_executed" });
  });

  it("publishes a completion whose answer is already in the transcript without a retry wait", async () => {
    const f = fixture({ timing: { pollMs: 60_000, answerMs: 600_000, deliveryTimeoutMs: 600_000 } });
    const sessionId = await deliveredClaude(f);
    f.items.set(sessionId, [user("task"), assistant("the answer")]);
    f.files.set("/claude/work/ref-1.jsonl", "{}\n");

    f.hook("Stop", sessionId, { last_assistant_message: "the answer" });

    await vi.waitFor(() => expect(turns(f.signals)).toEqual([{ type: "turn", sessionId, outcome: "completed", answer: "the answer" }]));
  });
});

describe("terminal delegation submit retry", () => {
  const offsets = { resubmitMs: [60, 140], acceptMs: 2_000 };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function unaccepted(f: ReturnType<typeof fixture>) {
    const { sessionId } = await f.adapter.createSession(workerRequest("claude"));
    const delivery = f.bridge.agents.sendMessage(sessionId, message("task"));
    await vi.waitFor(() => expect(f.rows.length).toBe(1));
    f.hook("SessionStart", sessionId, { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl" });
    await expect(delivery).resolves.toBe("prompt");
    return sessionId;
  }

  it("submits an unaccepted task again at each offset without sending the text twice", async () => {
    const f = fixture({ timing: offsets });
    const started = Date.now();
    const sessionId = await unaccepted(f);
    await vi.waitFor(() => expect(f.resubmits).toHaveLength(2));
    expect(f.resubmits.map(({ id, expect: mark }) => ({ id, mark }))).toEqual([
      { id: sessionId, mark: { generation: 1, seq: 1 } },
      { id: sessionId, mark: { generation: 1, seq: 1 } },
    ]);
    expect(f.resubmits[1]!.at - started).toBeGreaterThanOrEqual(135);
    await pause(100);
    expect(f.resubmits).toHaveLength(2);
    expect(f.sends).toHaveLength(1);
    expect(turns(f.signals)).toEqual([]);
  });

  it("submits again on a terminal host that does not report its input", async () => {
    const f = fixture({ timing: offsets, oldHost: true });
    const sessionId = await unaccepted(f);
    await vi.waitFor(() => expect(f.resubmits).toHaveLength(1));
    f.hook("UserPromptSubmit", sessionId, { prompt: "task" });
    await pause(220);
    expect(f.resubmits).toHaveLength(1);
    expect(f.sends).toHaveLength(1);
    expect(f.signals.filter((signal) => signal.type === "user_message")).toEqual([]);
  });

  it("stops once the task is submitted and still treats that submit as its own", async () => {
    const f = fixture({ timing: offsets });
    const sessionId = await unaccepted(f);
    f.hook("UserPromptSubmit", sessionId, { prompt: "task" });
    await pause(220);
    expect(f.resubmits).toEqual([]);
    expect(f.signals.filter((signal) => signal.type === "user_message")).toEqual([]);
  });

  it("stops once the agent is seen working before the submit is reported", async () => {
    const f = fixture({ timing: offsets });
    const sessionId = await unaccepted(f);
    f.hook("PreToolUse", sessionId, { tool_name: "Read", tool_input: {} });
    await pause(220);
    expect(f.resubmits).toEqual([]);
    f.hook("UserPromptSubmit", sessionId, { prompt: "task" });
    await pause(20);
    expect(f.signals.filter((signal) => signal.type === "user_message")).toEqual([]);
  });

  it("gives up after a refused resubmit, as when the user has typed since", async () => {
    const f = fixture({ timing: offsets });
    await unaccepted(f);
    await pause(20);
    f.rows[0]!.input = { ...f.rows[0]!.input!, seq: 2 };
    await pause(220);
    expect(f.resubmits).toHaveLength(1);
  });

  it("gives up when the terminal declines the resubmit", async () => {
    const f = fixture({ timing: offsets, resubmitting: () => false });
    await unaccepted(f);
    await pause(220);
    expect(f.resubmits).toHaveLength(1);
  });

  it("does not submit while the agent is asking something", async () => {
    const f = fixture({ timing: offsets });
    const sessionId = await unaccepted(f);
    f.report(sessionId, "state=blocked:kind=permission");
    await pause(220);
    expect(f.resubmits).toEqual([]);
  });

  it("does not submit when the last Enter carried something else", async () => {
    const f = fixture({ timing: offsets, swallowHash: digest("something else") });
    await unaccepted(f);
    await pause(220);
    expect(f.resubmits).toEqual([]);
  });

  it("releases an idle worker terminal and keeps its session", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    await expect(f.adapter.release(sessionId)).resolves.toBe(false);
    expect(f.rows[0]!.running).toBe(true);
    f.files.set("/claude/work/ref-1.jsonl", lines({ type: "user" }));
    f.items.set(sessionId, [user("task"), assistant("done")]);
    f.hook("Stop", sessionId, { last_assistant_message: "done" });
    await vi.waitFor(() => expect(turns(f.signals)).toHaveLength(1));
    const size = await f.bridge.agents.transcriptSize(sessionId);
    expect(size).toBeGreaterThan(0);
    await expect(f.adapter.release(sessionId)).resolves.toBe(true);
    expect(f.rows[0]!.running).toBe(false);
    expect((await f.bridge.listSessions()).map((session) => session.id)).toContain(sessionId);
    await expect(f.bridge.agents.transcriptSize(sessionId)).resolves.toBe(size);
    await expect(f.adapter.release(sessionId)).resolves.toBe(true);
  });

  it.each([
    ["claude", deliveredClaude, "/claude/work/ref-1.jsonl", () => ({ type: "user", timestamp: AT(), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } })],
    ["codex", deliveredCodex, ROLLOUT, () => ({ timestamp: AT(), type: "event_msg", payload: { type: "turn_aborted", turn_id: "turn-1", reason: "interrupted" } })],
  ] as const)("sees a cancelled %s worker as done when only its state is asked for", async (kind, deliver, path, ending) => {
    const f = fixture();
    const sessionId = await deliver(f);
    f.files.set(path, `${f.files.get(path) ?? lines({ type: "user", timestamp: AT(), message: { role: "user", content: "task" } })}${lines(ending())}`);
    if (kind === "codex") f.report(sessionId, "state=idle:app=codex");
    else f.hook("Notification", sessionId, { notification_type: "idle_prompt" });
    await vi.waitFor(() => expect(f.adapter.turnOpen?.(sessionId)).toBe(false));
    await expect(f.adapter.inspect(sessionId, undefined, { settled: true })).resolves.toMatchObject({ activity: "idle" });
    expect(f.adapter.turnOpen?.(sessionId)).toBe(false);
    await expect(f.adapter.release(sessionId)).resolves.toBe(true);
    expect(f.rows[0]!.running).toBe(false);
  });

  it("neither rereads the answer nor waits for the host when only the state is asked for", async () => {
    let down = false;
    const f = fixture({ unreachable: () => down, timing: { answerMs: 60_000 } });
    const sessionId = await deliveredClaude(f);
    f.files.set("/claude/work/ref-1.jsonl", lines({ type: "user" }));
    f.items.set(sessionId, [user("task"), assistant("done")]);
    f.hook("Stop", sessionId, { last_assistant_message: "done" });
    await vi.waitFor(() => expect(turns(f.signals)).toHaveLength(1));
    f.items.set(sessionId, []);
    await expect(f.adapter.release(sessionId)).resolves.toBe(true);
    await expect(f.adapter.inspect(sessionId, undefined, { settled: true })).resolves.toEqual({ activity: "exited" });
    down = true;
    await expect(f.adapter.inspect(sessionId, undefined, { settled: true })).rejects.toThrow("terminal host unavailable");
  });

  it("refuses to release a worker whose task is not accepted yet", async () => {
    const f = fixture({ timing: offsets });
    const sessionId = await unaccepted(f);
    await expect(f.adapter.release(sessionId)).resolves.toBe(false);
    expect(f.rows[0]!.running).toBe(true);
  });

  it("refuses to release a worker waiting for an approval", async () => {
    const f = fixture();
    const sessionId = await deliveredClaude(f);
    const pending = vi.spyOn(f.bridge.agents, "hasPendingApproval").mockReturnValue(true);
    f.hook("Stop", sessionId, { last_assistant_message: "done" });
    await vi.waitFor(() => expect(f.adapter.turnOpen?.(sessionId)).toBe(false));
    await expect(f.adapter.release(sessionId)).resolves.toBe(false);
    expect(f.rows[0]!.running).toBe(true);
    pending.mockRestore();
  });
});
