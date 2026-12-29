import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, ToolActivity } from "../../shared/agent-contract";
import type { TerminalSessionRecord } from "../../shared/terminal-ipc";
import {
  TerminalAgentController,
  type TerminalAgentControllerOptions,
  type TerminalAgentGit,
  type TerminalAgentSignal,
} from "./terminal-agent-controller";
import type { TerminalAgentRecord } from "./terminal-agent-delegation";
import { CODEX_HOOK_EVENTS, codexHookCommand } from "./terminal-agent-codex";
import type { TranscriptLocation } from "./terminal-agent-transcripts";
import type { NativeTurnBaselines } from "./native-turn-diff";

const AT = "2026-11-24T06:23:32.153Z";
const common = { isSidechain: false, userType: "external", entrypoint: "cli", cwd: "/work", sessionId: "ref-1", version: "2.1.400" };
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const prompt = (uuid: string, content: string) =>
  line({ parentUuid: null, ...common, type: "user", message: { role: "user", content }, uuid, timestamp: AT });
const answer = (uuid: string, parentUuid: string, textValue: string) =>
  line({
    parentUuid,
    ...common,
    message: { model: "m", id: `msg_${uuid}`, type: "message", role: "assistant", content: [{ type: "text", text: textValue }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
    type: "assistant",
    uuid,
    timestamp: AT,
  });

function claudeRecord(id = "terminal-a", extra: Partial<TerminalSessionRecord> = {}): TerminalSessionRecord {
  return { id, title: "Claude", workspace: "/work", createdAt: AT, agentKind: "claude", agentSessionRef: "ref-1", ...extra };
}

function statusSnapshot(branch = "feat/x", upstream?: string) {
  return { workspace: "/repo.gajae-worktrees/s1", branch, ...(upstream ? { upstream } : {}), ahead: 0, behind: 0, files: [] };
}

function fixture(records: TerminalSessionRecord[], overrides: Partial<TerminalAgentControllerOptions> = {}) {
  const events: AgentEvent[] = [];
  const writes: Array<[string, string]> = [];
  const sends: Array<[string, string]> = [];
  const replies: Array<[number, string]> = [];
  const files = new Map<string, string>();
  let hookHandler: ((payload: unknown) => void) | undefined;
  const git: TerminalAgentGit = {
    diff: vi.fn(async (sessionId: string, workspace: string) => ({ sessionId, workspace, files: [], refreshedAt: AT })),
    status: vi.fn(async () => statusSnapshot()),
    stage: vi.fn(async () => statusSnapshot()),
    unstage: vi.fn(async () => statusSnapshot()),
    commit: vi.fn(async () => statusSnapshot()),
    push: vi.fn(async () => statusSnapshot("feat/x", "origin/feat/x")),
    toplevel: vi.fn(async (workspace: string) => `${workspace}\n`),
    findPull: vi.fn(async () => ({ state: "ok", value: { target: { repo: "o/r", base: "main", branch: "feat/x", head: "feat/x", fork: false }, pull: null, pushed: true, draft: { title: "", body: "" } } })),
    createPull: vi.fn(async () => ({ state: "ok", value: { number: 7 } })),
  };
  const confirm = vi.fn(async () => true);
  const pathOf = (location: TranscriptLocation): string =>
    "path" in location ? location.path : `/claude${location.claudeCwd}/${location.claudeSession}.jsonl`;
  const options: TerminalAgentControllerOptions = {
    get: (sessionId) => records.find((record) => record.id === sessionId),
    list: () => records,
    reportAgentSession: (sessionId, patch) => {
      const record = records.find((candidate) => candidate.id === sessionId);
      if (record) Object.assign(record, patch);
    },
    detect: async (kind) => ({ id: kind, name: kind, installed: true, binary: `/bin/${kind}`, version: "2.1.400" }),
    writeTerminal: async (sessionId, data) => {
      writes.push([sessionId, data]);
    },
    sendTerminal: async (sessionId, sentText) => {
      sends.push([sessionId, sentText]);
    },
    killTerminal: vi.fn(async () => undefined),
    listTerminals: vi.fn(async () => []),
    startHooks: async () => ({ claudeSettingsPath: "/hooks/claude-settings.json", ompExtensionPath: "/hooks/omp-approvals.js" }),
    replyHook: async (channel, answerText) => {
      replies.push([channel, answerText]);
    },
    listenHooks: async (handler) => {
      hookHandler = handler;
      return () => undefined;
    },
    readTranscript: async (location, offset, limit) => {
      const path = pathOf(location);
      const content = files.get(path);
      if (content === undefined) return undefined;
      const bytes = new TextEncoder().encode(content);
      const slice = bytes.slice(offset, offset + limit);
      const end = slice.lastIndexOf(10);
      return {
        path,
        size: bytes.length,
        identity: "1:1",
        text: end >= 0 ? new TextDecoder().decode(slice.slice(0, end + 1)) : "",
        consumed: end + 1,
        read: slice.length,
      };
    },
    git,
    confirm,
    newRef: () => "ref-new",
    log: () => undefined,
    ...overrides,
  };
  const controller = new TerminalAgentController(options);
  controller.onEvent((event) => events.push(event));
  const hook = (event: string, session: string | undefined, payload: Record<string, unknown> = {}, channel?: number) =>
    hookHandler?.({ kind: "hook", event, ...(session ? { session } : {}), payload, ...(channel !== undefined ? { channel } : {}) });
  const rowOf = (id: string) => controller.row(records.find((record) => record.id === id)!);
  return { controller, events, writes, sends, replies, files, git, confirm, hook, rowOf, records, options, closeHook: (channel: number) => hookHandler?.({ kind: "hook-closed", channel }) };
}

async function launched(f: ReturnType<typeof fixture>, id = "terminal-a", generation = 1) {
  await f.controller.start();
  const record = f.records.find((candidate) => candidate.id === id)!;
  const plan = await f.controller.prepareLaunch(record);
  f.controller.observeStart(id, { generation }, plan);
  return plan;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("TerminalAgentController status", () => {
  it("follows a hooked Claude Code session from its hooks", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    expect(f.rowOf("terminal-a")).toMatchObject({ status: "unknown", capabilities: { send: false, git: true, approvals: true } });
    f.hook("SessionStart", "terminal-a", { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl", source: "startup" });
    expect(f.rowOf("terminal-a")).toMatchObject({ status: "idle", capabilities: { send: true } });
    expect(f.records[0]!.transcriptPath).toBe("/claude/work/ref-1.jsonl");
    f.hook("UserPromptSubmit", "terminal-a");
    expect(f.rowOf("terminal-a").status).toBe("running");
    f.hook("Stop", "terminal-a");
    expect(f.rowOf("terminal-a")).toMatchObject({ status: "idle", unread: true });
    expect(f.events.filter((event) => event.type === "session.activity")).toEqual([
      { type: "session.activity", sessionId: "terminal-a", title: "Claude", unread: true, category: "completed" },
    ]);
    f.hook("Notification", undefined, { session_id: "ref-1", notification_type: "permission_prompt", message: "Claude needs your permission" });
    expect(f.rowOf("terminal-a").status).toBe("waiting");
    expect(f.events.at(-1)).toMatchObject({ type: "session.activity", category: "permission" });
    await f.controller.markSessionRead("terminal-a");
    expect(f.rowOf("terminal-a").unread).toBe(false);
  });

  it("keeps the state through a compaction and reports a crash as a failure", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    f.hook("SessionStart", "terminal-a", { source: "startup" });
    f.hook("UserPromptSubmit", "terminal-a");
    f.hook("SessionStart", "terminal-a", { source: "compact" });
    expect(f.rowOf("terminal-a").status).toBe("running");
    f.controller.observeTerminalEvent({ kind: "exit", id: "terminal-a", generation: 1, exitCode: 1 });
    expect(f.rowOf("terminal-a").status).toBe("failed");
    expect(f.events.at(-1)).toMatchObject({ type: "session.activity", category: "failed" });
  });

  it("does not report a terminal it ended itself as failed", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    f.controller.noteKilling(["terminal-a"]);
    f.controller.observeTerminalEvent({ kind: "exit", id: "terminal-a", generation: 1, exitCode: 143, signal: 15 });
    expect(f.rowOf("terminal-a").status).toBe("idle");
    expect(f.events.some((event) => event.type === "session.activity")).toBe(false);
  });

  it("ignores the exit of a terminal generation that was replaced", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f, "terminal-a", 4);
    f.controller.observeTerminalEvent({ kind: "exit", id: "terminal-a", generation: 3, exitCode: 1 });
    expect(f.rowOf("terminal-a").status).toBe("unknown");
  });

  it("lets OSC 7501 reports from the terminal lead over hooks", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    f.controller.observeTerminalEvent({ kind: "output", id: "terminal-a", generation: 1, data: "\x1b]7501;working\x07" });
    expect(f.rowOf("terminal-a")).toMatchObject({ status: "running", capabilities: { send: true } });
    f.hook("Stop", "terminal-a");
    expect(f.rowOf("terminal-a").status).toBe("running");
    f.controller.observeTerminalEvent({ kind: "output", id: "terminal-a", generation: 1, data: '\x1b]7501;{"state":"needs_you","msg":"trust this folder"}\x07' });
    expect(f.rowOf("terminal-a").status).toBe("waiting");
  });

  it("marks a terminal agent without any state report as unknown", async () => {
    const f = fixture([{ id: "terminal-c", title: "Codex", workspace: "/work", createdAt: AT, agentKind: "codex" }]);
    await launched(f, "terminal-c");
    expect(f.rowOf("terminal-c")).toMatchObject({ status: "unknown", capabilities: { send: false, git: true, approvals: false } });
  });
});

describe("TerminalAgentController launch", () => {
  it("starts Claude Code with its session id, the hook settings and a resume when the transcript exists", async () => {
    const f = fixture([claudeRecord()]);
    const fresh = await f.controller.prepareLaunch(f.records[0]!);
    expect(fresh).toEqual({
      argv: ["/bin/claude", "--session-id", "ref-1", "--settings", "/hooks/claude-settings.json"],
      env: { GAJAE_SESSION_ID: "terminal-a" },
      agentSessionRef: "ref-1",
      hooked: true,
    });
    f.files.set("/claude/work/ref-1.jsonl", prompt("u1", "hi"));
    const resumed = await f.controller.prepareLaunch(f.records[0]!);
    expect(resumed.argv.slice(0, 3)).toEqual(["/bin/claude", "--resume", "ref-1"]);
  });

  it("names a new Claude Code session when the record has none and saves it once the terminal starts", async () => {
    const f = fixture([claudeRecord("terminal-a", { agentSessionRef: undefined })]);
    await f.controller.start();
    const plan = await f.controller.prepareLaunch(f.records[0]!);
    expect(plan.argv).toContain("ref-new");
    expect(f.records[0]!.agentSessionRef).toBeUndefined();
    f.controller.observeStart("terminal-a", { generation: 2 }, plan);
    expect(f.records[0]!.agentSessionRef).toBe("ref-new");
  });

  it("keeps the reported state when an open terminal is attached again", async () => {
    const f = fixture([claudeRecord()]);
    const plan = await launched(f, "terminal-a", 5);
    f.hook("SessionStart", "terminal-a", {});
    f.controller.observeStart("terminal-a", { generation: 5 }, plan);
    expect(f.rowOf("terminal-a").status).toBe("idle");
  });

  it("restores an attached host-reported session after an app restart", async () => {
    const argv = ["/bin/claude", "--settings", "/hooks/claude-settings.json"];
    const listTerminals = vi.fn(async () => [
      { id: "terminal-a", running: true, generation: 7, argv },
    ]);
    const f = fixture([claudeRecord()], { listTerminals });
    await f.controller.start();
    const plan = await f.controller.prepareLaunch(f.records[0]!);
    f.controller.observeStart(
      "terminal-a",
      { generation: 7, attached: true, reported: true, status: { state: "working" }, argv },
      plan,
    );
    expect(f.rowOf("terminal-a")).toMatchObject({
      status: "running",
      capabilities: { send: true, approvals: true },
    });
  });

  it("adds the omp approval extension only to a recent omp", async () => {
    const record: TerminalSessionRecord = { id: "terminal-o", title: "omp", workspace: "/work", createdAt: AT, agentKind: "omp" };
    const recent = fixture([record], { detect: async (kind) => ({ id: kind, name: kind, installed: true, binary: "/bin/omp", version: "19.2.0" }) });
    expect((await recent.controller.prepareLaunch(record)).argv).toEqual(["/bin/omp", "-e", "/hooks/omp-approvals.js"]);
    const old = fixture([record], { detect: async (kind) => ({ id: kind, name: kind, installed: true, binary: "/bin/omp", version: "18.0.0" }) });
    expect(await old.controller.prepareLaunch(record)).toMatchObject({ argv: ["/bin/omp"], hooked: false });
  });

  it("refuses to launch an agent that is not installed", async () => {
    const f = fixture([claudeRecord()], {
      detect: async (kind) => ({ id: kind, name: "Claude Code", installed: false, reason: "설치되어 있지 않습니다" }),
    });
    await expect(f.controller.prepareLaunch(f.records[0]!)).rejects.toThrow("Claude Code: 설치되어 있지 않습니다");
  });

  it("does not offer Claude Code approvals without the hook channel", async () => {
    const f = fixture([claudeRecord()], { startHooks: async () => Promise.reject(new Error("not registered")) });
    const plan = await launched(f);
    expect(plan.argv).not.toContain("--settings");
    expect(f.rowOf("terminal-a").capabilities?.approvals).toBe(false);
  });
});

describe("TerminalAgentController reconcile", () => {
  it("knows the hooks of a session that started before the app was renamed", async () => {
    const folder = (name: string) => `/data/${name}/agent-hooks/claude-settings.json`;
    const listTerminals = vi.fn(async () => [
      { id: "terminal-a", running: true, generation: 9, argv: ["/bin/claude", "--settings", folder("dev.peacock.native")] },
    ]);
    const f = fixture([claudeRecord()], {
      listTerminals,
      startHooks: async () => ({ claudeSettingsPath: folder("dev.themis.native"), ompExtensionPath: "/hooks/omp.js" }),
    });
    await f.controller.start();
    expect(f.rowOf("terminal-a")).toMatchObject({ status: "idle", capabilities: { approvals: true } });
  });

  it("ends orphan terminals and learns the state of the ones it knows", async () => {
    const listTerminals = vi.fn(async () => [
      { id: "terminal-a", running: true, generation: 9, argv: ["/bin/claude", "--settings", "/hooks/claude-settings.json"] },
      { id: "terminal-gone", running: true, generation: 3, argv: [] },
      { id: "remote-1", running: true, generation: 4, argv: [] },
      { id: "terminal-b", running: false, generation: 2, exitCode: 2, argv: [] },
    ]);
    const killTerminal = vi.fn(async () => undefined);
    const f = fixture([claudeRecord(), claudeRecord("terminal-b")], { listTerminals, killTerminal });
    await f.controller.start();
    expect(killTerminal).toHaveBeenCalledTimes(1);
    expect(killTerminal).toHaveBeenCalledWith("terminal-gone");
    expect(f.rowOf("terminal-a")).toMatchObject({ status: "idle", capabilities: { approvals: true, send: false } });
    f.hook("UserPromptSubmit", "terminal-a");
    expect(f.rowOf("terminal-a").status).toBe("running");
    expect(f.rowOf("terminal-b").status).toBe("failed");
    expect(f.events.some((event) => event.type === "session.activity")).toBe(false);
  });

  it("asks again until the terminals can be listed and ends none meanwhile", async () => {
    let failures = 2;
    const listTerminals = vi.fn(async () => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("terminal host unavailable");
      }
      return [{ id: "terminal-a", running: true, generation: 9, argv: ["/bin/claude", "--settings", "/hooks/claude-settings.json"] }];
    });
    const f = fixture([claudeRecord()], { listTerminals, readiness: { pollMs: 5 } });
    await f.controller.start();
    await vi.waitFor(() => expect(f.rowOf("terminal-a")).toMatchObject({ status: "idle", capabilities: { approvals: true } }));
    expect(listTerminals).toHaveBeenCalledTimes(3);
    expect(f.options.killTerminal).not.toHaveBeenCalled();
    f.controller.dispose();
  });

  it("restores a host-reported status after restart instead of clearing it", async () => {
    const listTerminals = vi.fn(async () => [
      {
        id: "terminal-a",
        running: true,
        generation: 9,
        reported: true,
        status: { state: "working" },
        turn: 2,
        argv: ["/bin/claude", "--settings", "/hooks/claude-settings.json"],
      },
    ]);
    const f = fixture([claudeRecord()], { listTerminals });
    await f.controller.start();
    expect(f.rowOf("terminal-a")).toMatchObject({
      status: "running",
      capabilities: { send: true, approvals: true },
    });
  });

  it("restores a recorded status when the app reconnects to a running agent", async () => {
    const listTerminals = vi.fn(async () => [
      { id: "terminal-a", running: true, generation: 9, argv: ["/bin/claude", "--settings", "/hooks/claude-settings.json"] },
      { id: "terminal-b", running: true, generation: 8, argv: ["/bin/claude", "--settings", "/hooks/claude-settings.json"] },
    ]);
    const reportStatus = vi.fn();
    const f = fixture(
      [claudeRecord("terminal-a", { agentStatus: "running" }), claudeRecord("terminal-b")],
      { listTerminals, reportStatus },
    );
    await f.controller.start();
    expect(f.rowOf("terminal-a").status).toBe("running");
    expect(f.rowOf("terminal-b").status).toBe("idle");
    expect(reportStatus).toHaveBeenCalledWith("terminal-a", "running");
    expect(reportStatus).toHaveBeenCalledWith("terminal-b", "idle");
  });
});

describe("TerminalAgentController messages", () => {
  it("pastes a message into the agent and refuses while it waits on a dialog", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    await expect(f.controller.sendMessage("terminal-a", { text: "hi", images: [], files: [] })).rejects.toThrow(
      "until the agent reports its state",
    );
    f.hook("SessionStart", "terminal-a", {});
    await expect(f.controller.sendMessage("terminal-a", { text: " fix \x1bit ", images: [], files: [] })).resolves.toBe("prompt");
    expect(f.sends).toEqual([["terminal-a", "fix it"]]);
    expect(f.writes).toEqual([]);
    f.hook("PermissionRequest", "terminal-a", { tool_name: "Bash", tool_input: { command: "ls" } });
    await expect(f.controller.sendMessage("terminal-a", { text: "more", images: [], files: [] })).resolves.toEqual({
      kind: "not_executed",
      detail: "approve Bash",
    });
    await expect(
      f.controller.sendMessage("terminal-a", { text: "x", images: [{ data: "", mimeType: "image/png" }] as never, files: [] }),
    ).rejects.toThrow("text only");
  });

  it("refuses chat input for an agent without a transcript", async () => {
    const f = fixture([{ id: "terminal-c", title: "Codex", workspace: "/work", createdAt: AT, agentKind: "codex" }]);
    await expect(f.controller.sendMessage("terminal-c", { text: "hi", images: [], files: [] })).rejects.toThrow(
      "This session does not support sending messages",
    );
  });

  it("interrupts an unreported program with ctrl-c and a reported one with Escape", async () => {
    const f = fixture([claudeRecord()]);
    await f.controller.cancelRun("terminal-a");
    expect(f.writes).toEqual([]);
    await launched(f);
    await f.controller.cancelRun("terminal-a");
    f.controller.observeTerminalEvent({ kind: "output", id: "terminal-a", generation: 1, data: "\x1b]7501;working\x07" });
    await f.controller.cancelRun("terminal-a");
    expect(f.writes).toEqual([
      ["terminal-a", "\x03"],
      ["terminal-a", "\x1b"],
    ]);
  });

  it("starts the terminal and sends once the agent is at its prompt", async () => {
    vi.useFakeTimers();
    const records = [claudeRecord()];
    let f!: ReturnType<typeof fixture>;
    const startTerminal = vi.fn(async (record: TerminalSessionRecord) => {
      const plan = await f.controller.prepareLaunch(record);
      f.controller.observeStart(record.id, { generation: 1 }, plan);
    });
    f = fixture(records, { startTerminal, readiness: { pollMs: 100, timeoutMs: 5_000 } });
    await f.controller.start();
    const delivery = f.controller.sendWhenReady("terminal-a", "hello");
    await vi.advanceTimersByTimeAsync(300);
    expect(startTerminal).toHaveBeenCalledTimes(1);
    expect(f.writes).toEqual([]);
    f.hook("SessionStart", "terminal-a", {});
    await vi.advanceTimersByTimeAsync(100);
    await expect(delivery).resolves.toBe("prompt");
    expect(f.sends[0]).toEqual(["terminal-a", "hello"]);
  });

  it("gives up with the state it waited on", async () => {
    vi.useFakeTimers();
    const f = fixture([claudeRecord()], { readiness: { pollMs: 100, timeoutMs: 1_000 } });
    await launched(f);
    const delivery = f.controller.sendWhenReady("terminal-a", "hello");
    await vi.advanceTimersByTimeAsync(1_100);
    await expect(delivery).resolves.toEqual({ kind: "not_executed", detail: "The agent was not ready for the request: unknown" });
  });

  it("says it cannot tell when typing the request fails", async () => {
    const f = fixture([claudeRecord()], {
      sendTerminal: async () => {
        throw new Error("broken pipe");
      },
    });
    await launched(f);
    f.hook("SessionStart", "terminal-a", {});
    await expect(f.controller.sendWhenReady("terminal-a", "hello")).resolves.toEqual({
      kind: "not_executed",
      detail: "broken pipe",
      uncertain: true,
    });
  });
});

describe("TerminalAgentController approvals", () => {
  it("holds a permission request as a card until it is answered", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    f.hook("SessionStart", "terminal-a", {});
    f.hook("PreToolUse", "terminal-a", { tool_use_id: "toolu_9", tool_name: "Bash", tool_input: { command: "rm -rf build" } });
    f.hook("PermissionRequest", "terminal-a", { tool_name: "Bash", tool_input: { command: "rm -rf build" } }, 7);
    await vi.waitFor(async () => {
      const items = await f.controller.getTranscript("terminal-a");
      expect(items.at(-1)).toMatchObject({ id: "terminal-a:toolu_9", status: "approval-required" });
    });
    expect(f.rowOf("terminal-a").status).toBe("waiting");
    expect(f.controller.sessionOfTool("terminal-a:toolu_9")).toBe("terminal-a");
    await f.controller.resolveToolCall("terminal-a:toolu_9", { optionId: "allow_once" });
    expect(f.confirm).toHaveBeenCalledWith("이 도구 실행을 허용할까요?", "이번만 허용");
    expect(f.replies).toEqual([[7, JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } })]]);
    const items = await f.controller.getTranscript("terminal-a");
    expect((items.at(-1) as ToolActivity).status).toBe("approved");
    f.closeHook(7);
  });

  it("runs a one-time allow from a paired phone without asking on the Mac, and still asks for anything lasting", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    const ask = async (request: number) => {
      f.hook("PermissionRequest", "terminal-a", { tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: `toolu_${request}` }, request);
      await vi.waitFor(() => expect(f.controller.sessionOfTool(`terminal-a:toolu_${request}`)).toBe("terminal-a"));
      await settled();
    };
    await ask(21);
    await f.controller.resolveToolCall("terminal-a:toolu_21", { optionId: "allow_once" }, "remote");
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.replies.map(([request]) => request)).toEqual([21]);
    await ask(22);
    f.confirm.mockResolvedValueOnce(false);
    await expect(
      f.controller.resolveToolCall("terminal-a:toolu_22", { optionId: "allow_once", rule: { prefix: "ls" } }, "remote"),
    ).rejects.toThrow("Operation cancelled");
    expect(f.confirm).toHaveBeenCalledTimes(1);
    expect(f.replies.map(([request]) => request)).toEqual([21]);
  });

  it("keeps the request open when the allow is not confirmed", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    f.confirm.mockResolvedValueOnce(false);
    f.hook("PermissionRequest", "terminal-a", { tool_use_id: "toolu_1", tool_name: "Bash", tool_input: { command: "ls" } }, 3);
    await vi.waitFor(async () => expect((await f.controller.getTranscript("terminal-a")).length).toBe(1));
    await expect(f.controller.resolveToolCall("terminal-a:toolu_1", { optionId: "allow_once" })).rejects.toThrow("Operation cancelled");
    expect(f.replies).toEqual([]);
    await f.controller.resolveToolCall("terminal-a:toolu_1", { optionId: "reject_once", comment: "no" });
    expect(JSON.parse(f.replies[0]![1])).toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny", message: "no", interrupt: false } } });
  });

  it("answers from a saved command rule without a card", async () => {
    const decide = vi.fn(async () => ({ decision: "reject" as const, prefix: "rm" }));
    const f = fixture([claudeRecord()], { commandRules: { decide, add: vi.fn(async () => undefined) } });
    await launched(f);
    f.hook("PermissionRequest", "terminal-a", { tool_use_id: "toolu_2", tool_name: "Bash", tool_input: { command: "rm x" } }, 4);
    await vi.waitFor(() => expect(f.replies.length).toBe(1));
    expect(decide).toHaveBeenCalledWith("/work", "bash", "rm x");
    expect(JSON.parse(f.replies[0]![1])).toMatchObject({ hookSpecificOutput: { decision: { behavior: "deny" } } });
    const items = await f.controller.getTranscript("terminal-a");
    expect(items.at(-1)).toMatchObject({ status: "denied", autoDecision: { decision: "reject", prefix: "rm" } });
  });

  it("closes a card that was answered in the terminal", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    f.hook("SessionStart", "terminal-a", {});
    f.hook("PermissionRequest", "terminal-a", { tool_use_id: "toolu_3", tool_name: "Bash", tool_input: { command: "ls" } }, 5);
    await vi.waitFor(async () => expect((await f.controller.getTranscript("terminal-a")).length).toBe(1));
    f.hook("PostToolUse", "terminal-a", { tool_use_id: "toolu_3", tool_response: { stdout: "a.txt" } });
    expect(f.replies).toEqual([[5, ""]]);
    expect(f.rowOf("terminal-a").status).toBe("running");
    const items = await f.controller.getTranscript("terminal-a");
    expect(items.at(-1)).toMatchObject({ status: "completed" });
  });

  it("lets a hook for an unknown session go", async () => {
    const f = fixture([claudeRecord()]);
    await f.controller.start();
    f.hook("PermissionRequest", "terminal-zzz", { tool_name: "Bash" }, 8);
    expect(f.replies).toEqual([[8, ""]]);
  });
});

describe("TerminalAgentController transcripts", () => {
  it("shows the folder the agent moved into with that folder's branch, and drops it back at the workspace", async () => {
    const f = fixture([claudeRecord("terminal-a", { transcriptPath: "/claude/work/ref-1.jsonl" })]);
    vi.mocked(f.git.status).mockImplementation(async (workspace: string) => ({ ...statusSnapshot(workspace === "/work/app-297" ? "feat/297" : "main"), workspace }));
    const at = (cwd: string, uuid: string) =>
      line({ parentUuid: null, ...common, cwd, type: "user", message: { role: "user", content: uuid }, uuid, timestamp: AT });
    f.files.set("/claude/work/ref-1.jsonl", at("/work", "u1") + at("/work/app-297/", "u2"));
    await f.controller.getTranscriptPage("terminal-a");
    await vi.waitFor(() => expect(f.rowOf("terminal-a").currentDirectory).toEqual({ path: "/work/app-297", branch: "feat/297" }));
    expect(f.git.status).toHaveBeenCalledWith("/work/app-297");

    f.files.set("/claude/work/ref-1.jsonl", at("/work", "u1") + at("/work/app-297/", "u2") + at("/work", "u3"));
    await f.controller.getTranscriptPage("terminal-a");
    expect(f.rowOf("terminal-a").currentDirectory).toBeUndefined();
    f.controller.dispose();
  });

  it("reads the Claude Code transcript and reports what it appends", async () => {
    vi.useFakeTimers();
    const f = fixture([claudeRecord("terminal-a", { transcriptPath: "/claude/work/ref-1.jsonl" })], { transcripts: { pollMs: 50 } });
    f.files.set("/claude/work/ref-1.jsonl", prompt("u1", "List the files"));
    const page = await f.controller.getTranscriptPage("terminal-a");
    expect(page.items.map((item) => item.id)).toEqual(["terminal-a:u1"]);
    f.controller.watchTranscripts(["terminal-a"]);
    f.files.set("/claude/work/ref-1.jsonl", prompt("u1", "List the files") + answer("a1", "u1", "Two files."));
    await vi.advanceTimersByTimeAsync(60);
    expect(f.events).toContainEqual({
      type: "transcript.appended",
      item: expect.objectContaining({ id: "terminal-a:a1:0", content: "Two files." }),
      revision: expect.any(String),
    });
    expect(await f.controller.getTranscriptRevision("terminal-a")).toMatch(/ref-1\.jsonl/u);
    f.controller.dispose();
  });

  it("pauses transcript polling while the window is hidden and resumes when visible", async () => {
    vi.useFakeTimers();
    const listeners = new Map<string, Set<() => void>>();
    const fakeDocument = {
      hidden: true,
      addEventListener(type: string, listener: () => void) {
        const set = listeners.get(type) ?? new Set();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener(type: string, listener: () => void) {
        listeners.get(type)?.delete(listener);
      },
    };
    vi.stubGlobal("document", fakeDocument);
    const f = fixture([claudeRecord("terminal-a", { transcriptPath: "/claude/work/ref-1.jsonl" })], {
      transcripts: { pollMs: 50 },
    });
    f.files.set("/claude/work/ref-1.jsonl", prompt("u1", "List the files"));
    await f.controller.getTranscriptPage("terminal-a");
    f.controller.watchTranscripts(["terminal-a"]);
    f.files.set("/claude/work/ref-1.jsonl", prompt("u1", "List the files") + answer("a1", "u1", "Two files."));
    await vi.advanceTimersByTimeAsync(200);
    expect(f.events).toEqual([]);
    fakeDocument.hidden = false;
    for (const listener of listeners.get("visibilitychange") ?? []) listener();
    await vi.advanceTimersByTimeAsync(60);
    expect(f.events).toContainEqual({
      type: "transcript.appended",
      item: expect.objectContaining({ id: "terminal-a:a1:0", content: "Two files." }),
      revision: expect.any(String),
    });
    f.controller.dispose();
  });

  it("finds the transcript from the session id when no hook named it", async () => {
    const f = fixture([claudeRecord()]);
    f.files.set("/claude/work/ref-1.jsonl", prompt("u1", "hi"));
    expect((await f.controller.getTranscript("terminal-a")).map((item) => item.id)).toEqual(["terminal-a:u1"]);
  });

  it("has no chat for a shell", async () => {
    const f = fixture([{ id: "terminal-s", title: "zsh", workspace: "/work", createdAt: AT, agentKind: "shell" }]);
    expect(await f.controller.getTranscriptPage("terminal-s")).toEqual({ items: [], hasMoreBefore: false, hasMoreAfter: false, requests: [] });
  });
});

describe("TerminalAgentController git", () => {
  const managed = (): TerminalSessionRecord =>
    claudeRecord("terminal-w", {
      workspace: "/repo.gajae-worktrees/s1",
      worktree: { sourceWorkspace: "/repo", path: "/repo.gajae-worktrees/s1", branch: "feat/x", managed: true, createdBranch: true },
    });

  it("reads the changes of any terminal session and reports a failure in the snapshot", async () => {
    const f = fixture([claudeRecord()]);
    await expect(f.controller.getDiff("terminal-a")).resolves.toMatchObject({ sessionId: "terminal-a", workspace: "/work" });
    vi.mocked(f.git.diff).mockRejectedValueOnce(new Error("not a git repository"));
    await expect(f.controller.getDiff("terminal-a")).resolves.toMatchObject({ files: [], error: "not a git repository" });
    await f.controller.getGitStatus("terminal-a");
    expect(f.git.status).toHaveBeenCalledWith("/work");
  });

  it("changes the index only in a managed worktree", async () => {
    const f = fixture([claudeRecord(), managed()]);
    await expect(f.controller.stageFiles("terminal-a", ["a.txt"])).rejects.toThrow("managed Themis worktree");
    await f.controller.stageFiles("terminal-w", ["a.txt"]);
    expect(f.git.stage).toHaveBeenCalledWith("/repo.gajae-worktrees/s1", ["a.txt"]);
    vi.mocked(f.git.toplevel).mockResolvedValueOnce("/elsewhere\n");
    await expect(f.controller.unstageFiles("terminal-w", ["a.txt"])).rejects.toThrow("verification failed");
  });

  it("asks before committing and pushing", async () => {
    const f = fixture([managed()]);
    f.confirm.mockResolvedValueOnce(false);
    await expect(f.controller.commitChanges("terminal-w", "fix: x")).rejects.toThrow("Operation cancelled");
    expect(f.git.commit).not.toHaveBeenCalled();
    await f.controller.commitChanges("terminal-w", "fix: x");
    expect(f.confirm).toHaveBeenLastCalledWith("스테이징된 변경을 커밋할까요?", "fix: x");
    expect(f.git.commit).toHaveBeenCalledWith("/repo.gajae-worktrees/s1", "fix: x");
    await f.controller.pushChanges("terminal-w");
    expect(f.confirm).toHaveBeenLastCalledWith("커밋을 push할까요?", "origin/feat/x에 push하고 upstream으로 연결합니다");
    expect(f.git.push).toHaveBeenCalledWith("/repo.gajae-worktrees/s1");
  });

  it("creates a pull request from a managed worktree after asking", async () => {
    const f = fixture([claudeRecord(), managed()]);
    await expect(f.controller.findPullRequest("terminal-a")).rejects.toThrow("Pull requests require a managed Themis worktree");
    await expect(f.controller.createPullRequest("terminal-w", { title: "Add x", body: "Body" })).resolves.toEqual({ state: "ok", value: { number: 7 } });
    expect(f.confirm).toHaveBeenLastCalledWith("Pull request를 만들까요?", "o/r\nmain \u2190 feat/x\n\nAdd x");
    expect(f.git.createPull).toHaveBeenCalledWith("/repo.gajae-worktrees/s1", "Add x", "Body", {
      repo: "o/r",
      base: "main",
      branch: "feat/x",
      head: "feat/x",
      fork: false,
    });
    vi.mocked(f.git.findPull).mockResolvedValueOnce({ state: "ok", value: { target: { repo: "o/r", base: "main", branch: "feat/x", head: "feat/x", fork: false }, pull: null, pushed: false, draft: { title: "", body: "" } } });
    await expect(f.controller.createPullRequest("terminal-w", { title: "Add x", body: "" })).resolves.toEqual({ state: "not-pushed", branch: "feat/x" });
  });
});

describe("TerminalAgentController parity", () => {
  it("hides shell sessions from remote clients and exposes session management", async () => {
    const created = {
      id: "terminal-new",
      title: "New",
      subtitle: "Claude",
      workspace: "/work",
      runtime: "herdr",
      status: "idle",
      updatedAt: "now",
      updatedAtMs: 3,
      pinned: false,
      unread: false,
      accent: "#56d4dd",
      ownership: "gajae",
      attachment: "attached",
      agentKind: "claude",
    } as const;
    const createSession = vi.fn(async () => created);
    const renameSession = vi.fn(async () => undefined);
    const deleteSession = vi.fn(async () => undefined);
    const confirmSessionRemoval = vi.fn(async () => true);
    const terminal = { id: "terminal-s", title: "zsh", workspace: "/work", createdAt: AT, agentKind: "shell" } as const;
    const f = fixture([claudeRecord(), terminal], {
      createSession,
      renameSession,
      deleteSession,
      confirmSessionRemoval,
    });
    expect(f.controller.hiddenFromRemote("terminal-s")).toBe(true);
    expect(f.controller.hiddenFromRemote("terminal-a")).toBe(false);
    await expect(
      f.controller.createSession({ workspace: "/work", runtime: "herdr", isolation: "workspace", agentKind: "claude" }),
    ).resolves.toBe(created);
    expect(createSession).toHaveBeenCalledWith({
      title: "",
      workspace: "/work",
      isolation: "workspace",
      agentKind: "claude",
    });
    await f.controller.renameSession("terminal-a", "Renamed");
    await f.controller.deleteSession("terminal-a");
    await expect(f.controller.confirmSessionRemoval("terminal-a")).resolves.toBe(true);
    expect(renameSession).toHaveBeenCalledWith("terminal-a", "Renamed");
    expect(deleteSession).toHaveBeenCalledWith("terminal-a");
    expect(confirmSessionRemoval).toHaveBeenCalledWith("terminal-a");
  });

  it("previews and lists workspace files for terminal sessions", async () => {
    const preview = { path: "a.txt", name: "a.txt", kind: "text" as const, mimeType: "text/plain", content: "hello", size: 5 };
    const index = { files: ["a.txt"], truncated: false, source: "scan" as const };
    const previewFile = vi.fn(async () => preview);
    const listWorkspaceFiles = vi.fn(async () => index);
    const f = fixture([claudeRecord()], { previewFile, listWorkspaceFiles });
    await expect(f.controller.previewFile("terminal-a", "a.txt")).resolves.toBe(preview);
    await expect(f.controller.listWorkspaceFiles("terminal-a")).resolves.toBe(index);
    expect(previewFile).toHaveBeenCalledWith("/work", "a.txt");
    expect(listWorkspaceFiles).toHaveBeenCalledWith("/work");
  });

  it("locates and remembers OMP transcripts", async () => {
    const record: TerminalSessionRecord = { id: "terminal-o", title: "omp", workspace: "/work", createdAt: AT, agentKind: "omp" };
    const locate = vi.fn(async () => ({ path: "/home/.omp/agent/sessions/work/ref.jsonl", id: "ref-omp" }));
    const f = fixture([record], { locateOmpSession: locate });
    await expect(f.controller.transcriptLocation("terminal-o")).resolves.toEqual({
      format: "omp",
      path: "/home/.omp/agent/sessions/work/ref.jsonl",
    });
    expect(f.records[0]).toMatchObject({
      transcriptPath: "/home/.omp/agent/sessions/work/ref.jsonl",
      agentSessionRef: "ref-omp",
    });
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(1);
  });

  it("backs off failed OMP locate attempts and resets backoff on terminal activity or restart", async () => {
    let clock = 10_000;
    const record: TerminalSessionRecord = { id: "terminal-o", title: "omp", workspace: "/work", createdAt: AT, agentKind: "omp" };
    const locate = vi.fn(async () => undefined);
    const f = fixture([record], { locateOmpSession: locate, now: () => clock });
    await expect(f.controller.transcriptLocation("terminal-o")).resolves.toBeUndefined();
    expect(locate).toHaveBeenCalledTimes(1);

    clock += 1_999;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(1);

    clock += 1;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(2);

    clock += 3_999;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(2);

    clock += 1;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(3);

    clock += 7_999;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(3);

    clock += 1;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(4);

    clock += 14_999;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(4);

    clock += 1;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(5);

    clock += 3_000;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(5);

    f.controller.observeTerminalEvent({ kind: "output", id: "terminal-o", generation: 1, data: "ready" });
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(6);

    clock += 1_000;
    const plan = await f.controller.prepareLaunch(record);
    f.controller.observeStart("terminal-o", { generation: 2, attached: false }, plan);
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(7);
  });

  it("extends OMP locate TTL when a valid transcript path is known and actively receiving updates", async () => {
    let clock = 50_000;
    const ompPath = "/home/.omp/agent/sessions/work/active.jsonl";
    const record: TerminalSessionRecord = { id: "terminal-o", title: "omp", workspace: "/work", createdAt: AT, agentKind: "omp" };
    const locate = vi.fn(async () => ({ path: ompPath, id: "ref-active" }));
    const f = fixture([record], { locateOmpSession: locate, now: () => clock });
    f.files.set(
      ompPath,
      line({ type: "session", id: "ref-active", cwd: "/work", timestamp: AT }) +
        line({ type: "message", id: "m1", timestamp: AT, message: { role: "user", content: "hello" } }),
    );
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(1);

    clock += 9_000;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(1);

    clock += 2_000;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(2);

    await f.controller.getTranscript("terminal-o");
    expect(locate).toHaveBeenCalledTimes(2);

    clock += 25_000;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(2);

    clock += 6_000;
    await f.controller.transcriptLocation("terminal-o");
    expect(locate).toHaveBeenCalledTimes(3);
  });

  it("recovers a Claude session id from the pid file on startup", async () => {
    const record = claudeRecord("terminal-a", {
      agentSessionRef: "stale",
      transcriptPath: "/claude/work/stale.jsonl",
    });
    const recoverClaudeSession = vi.fn(async () => ({
      sessionId: "a5a6-ffa2",
      transcriptPath: "/claude/work/a5a6-ffa2.jsonl",
    }));
    const f = fixture([record], {
      recoverClaudeSession,
      listTerminals: vi.fn(async () => [{ id: "terminal-a", running: true, pid: 4242, state: "running" }]),
    });
    await f.controller.start();
    expect(recoverClaudeSession).toHaveBeenCalledWith(4242, "/work");
    expect(f.records[0]).toMatchObject({
      agentSessionRef: "a5a6-ffa2",
      transcriptPath: "/claude/work/a5a6-ffa2.jsonl",
    });
  });

  it("serves turn-scoped diffs from its own turn baselines", async () => {
    const turnSnapshot = {
      sessionId: "terminal-a",
      workspace: "/work",
      files: [{ id: "a.txt", path: "a.txt", patch: "diff" }],
      refreshedAt: AT,
      scope: "turn" as const,
      turn: { state: "ready" as const, startedAt: AT },
    };
    const turnBaselines = {
      seed: vi.fn(),
      observe: vi.fn(),
      state: vi.fn(() => ({ state: "ready" as const, startedAt: AT })),
      diff: vi.fn(async () => turnSnapshot),
    } as unknown as NativeTurnBaselines;
    const f = fixture([claudeRecord()], { turnBaselines });
    await expect(f.controller.getDiff("terminal-a", { scope: "turn" })).resolves.toBe(turnSnapshot);
    await expect(f.controller.getDiff("terminal-a")).resolves.toMatchObject({
      scope: "all",
      turn: { state: "ready", startedAt: AT },
    });
    expect(turnBaselines.diff).toHaveBeenCalledWith("terminal-a");
  });
});

describe("TerminalAgentController session events", () => {
  it("announces created, renamed and deleted sessions", () => {
    const f = fixture([claudeRecord()]);
    f.controller.created(f.records[0]!);
    f.controller.renamed("terminal-a");
    f.controller.deleted("terminal-a");
    expect(f.events.map((event) => event.type)).toEqual(["session.created", "session.updated", "session.deleted"]);
  });
});

const RELAY = "/hooks/relay.sh";
const ROLLOUT = "/home/.codex/sessions/2026/12/28/rollout-2026-12-28T00-00-00-t1.jsonl";
const rolloutOf = (ref: string) => ROLLOUT.replace("t1.jsonl", `${ref}.jsonl`);

function codexRecord(extra: Partial<TerminalSessionRecord> = {}): TerminalSessionRecord {
  return { id: "terminal-c", title: "Codex", workspace: "/work", createdAt: AT, agentKind: "codex", ...extra };
}

function codexFixture(records = [codexRecord()], overrides: Partial<TerminalAgentControllerOptions> = {}) {
  const listCodexHooks = vi.fn(async () => ({
    hooks: CODEX_HOOK_EVENTS.map((event) => ({
      key: event,
      currentHash: `sha256:${event}`,
      command: codexHookCommand("terminal-c", RELAY, event),
      source: "sessionFlags",
    })),
  }));
  const f = fixture(records, {
    startHooks: async () => ({ claudeSettingsPath: "/hooks/claude-settings.json", ompExtensionPath: "/hooks/omp.js", relayPath: RELAY }),
    listCodexHooks,
    ...overrides,
  });
  const main = (ref = "t1") => ({ session_id: ref, transcript_path: rolloutOf(ref), cwd: "/work" });
  const report = (payload: string) =>
    f.controller.observeTerminalEvent({ id: "terminal-c", kind: "output", generation: 1, data: `\x1b]7501;${payload}\x1b\\` });
  const completed = () => f.events.filter((event) => event.type === "session.activity" && event.category === "completed");
  const status = () => f.rowOf("terminal-c").status;
  return { ...f, listCodexHooks, main, report, completed, status };
}

async function codexLaunched(f: ReturnType<typeof codexFixture>) {
  return launched(f, "terminal-c");
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("TerminalAgentController codex", () => {
  it("starts codex with trusted session hooks", async () => {
    const f = codexFixture();

    const plan = await codexLaunched(f);

    expect(plan.hooked).toBe(true);
    expect(plan.env).toEqual({ GAJAE_SESSION_ID: "terminal-c" });
    expect(plan.argv[0]).toBe("/bin/codex");
    expect(plan.argv.at(-1)).toContain("hooks.state={");
    expect(plan.argv.join(" ")).not.toContain("bypass");
    expect(f.listCodexHooks).toHaveBeenCalledWith("/bin/codex", plan.argv.slice(1, -2), "/work");
    expect(f.rowOf("terminal-c").capabilities).toMatchObject({ approvals: true, send: false, git: true });
  });

  it("opens a plain terminal when the hooks cannot be trusted", async () => {
    const f = codexFixture([codexRecord()], {
      listCodexHooks: async () => {
        throw new Error("no app-server");
      },
    });

    const plan = await codexLaunched(f);

    expect(plan).toMatchObject({ argv: ["/bin/codex"], hooked: false });
    expect(f.rowOf("terminal-c").capabilities).toMatchObject({ approvals: false });
  });

  it("resumes a stored session only while its rollout exists", async () => {
    const stored = codexRecord({ agentSessionRef: "t1", transcriptPath: ROLLOUT, launch: { model: "m1" } });
    const f = codexFixture([stored]);
    f.files.set(ROLLOUT, "{}\n");

    const plan = await codexLaunched(f);

    expect(plan.argv.slice(0, 4)).toEqual(["/bin/codex", "resume", "t1", "-c"]);
    expect(plan.argv.slice(-2)).toEqual(["--model", "m1"]);
    f.files.clear();
    expect((await f.controller.prepareLaunch(stored)).argv).not.toContain("resume");
  });

  it("takes its state from the terminal reports over the hooks", async () => {
    const f = codexFixture();
    await codexLaunched(f);

    f.report("state=idle:app=codex");
    expect(f.status()).toBe("idle");
    f.report("state=working:app=codex");
    f.hook("UserPromptSubmit", "terminal-c", f.main());
    expect(f.status()).toBe("running");
    f.hook("Stop", "terminal-c", { ...f.main(), last_assistant_message: "ok" });
    expect(f.status()).toBe("running");
    f.report("state=done:app=codex");
    f.report("state=idle:app=codex");

    expect(f.status()).toBe("idle");
    expect(f.completed()).toHaveLength(1);
  });

  it("keeps the completion when codex skips straight back to idle", async () => {
    const f = codexFixture();
    await codexLaunched(f);

    f.report("state=working:app=codex");
    f.hook("UserPromptSubmit", "terminal-c", f.main());
    f.hook("Stop", "terminal-c", f.main());
    f.report("state=idle:app=codex");
    expect(f.completed()).toHaveLength(1);
    f.report("state=working:app=codex");
    f.report("state=idle:app=codex");
    expect(f.completed()).toHaveLength(1);
    f.report("state=working:app=codex");
    f.hook("UserPromptSubmit", "terminal-c", f.main());
    f.hook("Interrupt", "terminal-c", f.main());
    f.report("state=idle:app=codex");
    expect(f.completed()).toHaveLength(1);
  });

  it("falls back to the hooks when codex reports nothing", async () => {
    const f = codexFixture();
    await codexLaunched(f);

    f.hook("SessionStart", "terminal-c", { ...f.main(), source: "startup" });
    f.hook("UserPromptSubmit", "terminal-c", f.main());
    expect(f.status()).toBe("running");
    f.hook("Interrupt", "terminal-c", f.main());
    expect(f.status()).toBe("idle");
    expect(f.completed()).toHaveLength(0);
    f.hook("UserPromptSubmit", "terminal-c", f.main());
    f.hook("Stop", "terminal-c", f.main());
    expect(f.completed()).toHaveLength(1);
  });

  it("ignores the memory agent, other sessions and subagent identities", async () => {
    const f = codexFixture();
    await codexLaunched(f);
    f.report("state=idle:app=codex");
    f.hook("SessionStart", "terminal-c", { ...f.main(), source: "startup" });

    f.hook("SessionStart", "terminal-c", { session_id: "memory", transcript_path: null, cwd: "/memories", source: "startup" });
    f.hook("PermissionRequest", "terminal-c", { session_id: "memory", transcript_path: null, tool_name: "Bash", tool_input: { command: "ls" } }, 1);
    f.hook("SessionStart", "terminal-c", { ...f.main("other"), cwd: "/elsewhere", source: "startup" });
    f.hook("UserPromptSubmit", "terminal-c", f.main("other"));
    f.hook("Stop", "terminal-c", { ...f.main("other"), last_assistant_message: "no" });
    f.hook("PreToolUse", "terminal-c", { session_id: "t1", transcript_path: rolloutOf("child"), agent_id: "a1", tool_name: "Bash", tool_use_id: "c1", tool_input: {} });

    expect(f.records[0]).toMatchObject({ agentSessionRef: "t1", transcriptPath: ROLLOUT });
    expect(f.replies).toEqual([[1, ""]]);
    expect(f.status()).toBe("idle");
    expect(await f.controller.lastCompletedAnswer("terminal-c")).toBeUndefined();
  });

  it("follows the session codex switches to", async () => {
    const f = codexFixture();
    await codexLaunched(f);
    f.hook("SessionStart", "terminal-c", { ...f.main(), source: "startup" });

    f.hook("SessionStart", "terminal-c", { ...f.main("t2"), source: "clear" });
    expect(f.records[0]).toMatchObject({ agentSessionRef: "t2", transcriptPath: rolloutOf("t2") });
    f.hook("SessionStart", "terminal-c", { ...f.main("t3"), source: "startup" });
    expect(f.records[0]!.agentSessionRef).toBe("t3");
    f.hook("SessionStart", "terminal-c", { ...f.main("t4"), cwd: "/other", source: "resume" });
    expect(f.records[0]!.agentSessionRef).toBe("t4");
  });

  it("holds an approval as waiting until it is answered in Themis", async () => {
    const f = codexFixture();
    await codexLaunched(f);
    f.report("state=working:app=codex");
    f.hook("PreToolUse", "terminal-c", { ...f.main(), tool_name: "Bash", tool_use_id: "call-1", tool_input: { command: "rm x" } });
    f.hook("PermissionRequest", "terminal-c", { ...f.main(), tool_name: "Bash", tool_input: { command: "rm x", description: "why" } }, 1);
    await settled();

    f.report("state=working:app=codex");
    f.hook("PostToolUse", "terminal-c", { ...f.main(), tool_name: "Bash", tool_use_id: "call-0" });
    expect(f.status()).toBe("waiting");
    expect(f.replies).toEqual([]);
    expect(await f.controller.getTranscript("terminal-c")).toMatchObject([
      { id: "terminal-c:call-1", status: "approval-required" },
    ]);

    await f.controller.resolveToolCall("terminal-c:call-1", { optionId: "reject_once" });
    await settled();

    expect(JSON.parse(f.replies[0]![1])).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: expect.any(String) },
      },
    });
    expect(f.status()).toBe("running");
  });

  it("hands an approval back to the codex terminal", async () => {
    const f = codexFixture();
    await codexLaunched(f);
    f.report("state=working:app=codex");
    f.hook("PermissionRequest", "terminal-c", { ...f.main(), tool_name: "Bash", tool_input: { command: "ls" } }, 1);
    await settled();
    const [card] = await f.controller.getTranscript("terminal-c");

    expect(f.controller.toolDecisionInfo(card!.id, { optionId: "defer" }).requiresConfirmation).toBe(false);
    await f.controller.resolveToolCall(card!.id, { optionId: "defer" });
    await settled();

    expect(f.replies).toEqual([[1, ""]]);
    expect(await f.controller.getTranscript("terminal-c")).toEqual([]);
    expect(f.status()).toBe("running");
    f.report("state=blocked:app=codex:kind=permission");
    expect(f.status()).toBe("waiting");
  });

  it("does not type into a codex startup dialog", async () => {
    const f = codexFixture([codexRecord()], { readiness: { pollMs: 1, timeoutMs: 60_000 } });
    await codexLaunched(f);
    f.report("state=blocked:app=codex:kind=permission:id=startup/trust");

    expect(f.status()).toBe("waiting");
    expect(await f.controller.sendWhenReady("terminal-c", "hello")).toEqual({
      kind: "not_executed",
      detail: "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요.",
    });
    expect(f.sends).toEqual([]);
  });

  it("sends once codex reports idle and gives up on a silent codex", async () => {
    const f = codexFixture([codexRecord()], { readiness: { pollMs: 1, timeoutMs: 60_000, silentMs: 20 } });
    await codexLaunched(f);

    expect(await f.controller.sendWhenReady("terminal-c", "hello")).toMatchObject({ kind: "not_executed" });
    expect(f.sends).toEqual([]);
    f.report("state=error:app=codex");
    expect(await f.controller.sendWhenReady("terminal-c", "two\nlines")).toBe("prompt");
    expect(f.sends).toEqual([["terminal-c", "two\nlines"]]);
  });

  it("interrupts codex with escape", async () => {
    const f = codexFixture();
    await codexLaunched(f);

    await f.controller.cancelRun("terminal-c");

    expect(f.writes).toEqual([["terminal-c", "\x1b"]]);
  });
});

describe("TerminalAgentController last completed answer", () => {
  const rollout = (...rows: Array<Record<string, unknown>>) =>
    rows.map((payload) => line({ timestamp: AT, type: "event_msg", payload })).join("");

  it("prefers the stop hook and tracks the turn it belongs to", async () => {
    const f = codexFixture();
    await codexLaunched(f);
    expect(f.controller.turnSequence("terminal-c")).toBe(0);

    f.hook("UserPromptSubmit", "terminal-c", { ...f.main(), turn_id: "turn-1" });
    f.hook("Stop", "terminal-c", { ...f.main(), turn_id: "turn-1", last_assistant_message: "first" });

    expect(await f.controller.lastCompletedAnswer("terminal-c")).toEqual({
      text: "first",
      turnId: "turn-1",
      sequence: 1,
      source: "hook",
    });
    expect(await f.controller.lastCompletedAnswer("terminal-c", { after: 1 })).toBeUndefined();
  });

  it("never hands out an interrupted or earlier turn", async () => {
    const f = codexFixture();
    await codexLaunched(f);
    f.files.set(ROLLOUT, rollout({ type: "task_complete", turn_id: "turn-1", last_agent_message: "first" }));
    f.hook("UserPromptSubmit", "terminal-c", { ...f.main(), turn_id: "turn-1" });
    f.hook("Stop", "terminal-c", { ...f.main(), turn_id: "turn-1", last_assistant_message: "first" });
    f.hook("UserPromptSubmit", "terminal-c", { ...f.main(), turn_id: "turn-2" });

    expect(await f.controller.lastCompletedAnswer("terminal-c")).toBeUndefined();
    f.hook("Interrupt", "terminal-c", { ...f.main(), turn_id: "turn-2" });
    expect(await f.controller.lastCompletedAnswer("terminal-c")).toBeUndefined();
  });

  it("reads a finished codex turn from its rollout", async () => {
    const f = codexFixture([codexRecord({ agentSessionRef: "t1", transcriptPath: ROLLOUT })]);
    await f.controller.start();
    const started = { type: "task_started", turn_id: "turn-1" };
    const done = { type: "task_complete", turn_id: "turn-1", last_agent_message: "from disk" };

    f.files.set(ROLLOUT, rollout(started, done));
    expect(await f.controller.lastCompletedAnswer("terminal-c")).toEqual({
      text: "from disk",
      turnId: "turn-1",
      sequence: 0,
      source: "transcript",
    });
    for (const rows of [
      [started, done, { type: "task_started", turn_id: "turn-2" }],
      [started, { type: "turn_aborted", turn_id: "turn-1", reason: "interrupted" }],
      [started, { ...done, error: { message: "limit" } }],
      [started, { ...done, last_agent_message: null }],
    ]) {
      f.files.set(ROLLOUT, rollout(...rows));
      expect(await f.controller.lastCompletedAnswer("terminal-c")).toBeUndefined();
    }
  });

  it("reads a finished claude turn only when it ended normally", async () => {
    const f = fixture([claudeRecord("terminal-a", { transcriptPath: "/claude/work/ref-1.jsonl" })]);
    await f.controller.start();
    const set = (content: string) => f.files.set("/claude/work/ref-1.jsonl", content);

    set(prompt("u1", "go") + answer("a1", "u1", "claude says"));
    expect(await f.controller.lastCompletedAnswer("terminal-a")).toMatchObject({ text: "claude says", source: "transcript" });
    set(prompt("u1", "go") + answer("a1", "u1", "claude says") + prompt("u2", "again"));
    expect(await f.controller.lastCompletedAnswer("terminal-a")).toBeUndefined();
    set(prompt("u1", "go") + answer("a1", "u1", "partial") + prompt("u2", "[Request interrupted by user]"));
    expect(await f.controller.lastCompletedAnswer("terminal-a")).toBeUndefined();

    f.hook("UserPromptSubmit", "terminal-a");
    f.hook("Stop", "terminal-a", { last_assistant_message: "hooked" });
    expect(await f.controller.lastCompletedAnswer("terminal-a")).toMatchObject({ text: "hooked", source: "hook", sequence: 1 });
  });
});

const delegatedClaude = (access: "read" | "write", extra: Partial<TerminalAgentRecord> = {}): TerminalAgentRecord => ({
  ...claudeRecord("terminal-a", { launch: { model: "opus", permissionMode: "bypassPermissions" } }),
  delegation: { access },
  ...extra,
});
const conductorServer = {
  command: "/app/themis",
  args: ["--delegate-mcp"],
  env: { THEMIS_DELEGATE_SOCKET: "/data/d.sock", THEMIS_DELEGATE_TOKEN_FILE: "/data/a.token" },
};
const READ_SETTINGS = "/hooks/claude-read-terminal-a.json";
const conductorOptions = (overrides: Partial<TerminalAgentControllerOptions> = {}): Partial<TerminalAgentControllerOptions> => ({
  issueDelegationServer: vi.fn(async () => conductorServer),
  saveReadWorkerSettings: vi.fn(async () => ({ path: READ_SETTINGS })),
  saveDelegationConfig: vi.fn(async () => ({ path: "/data/delegate-mcp/terminal-a.json" })),
  ...overrides,
});

describe("TerminalAgentController delegation launch", () => {
  it("pins a delegated read worker to its permissions on the first launch and on resume, without conductor tools", async () => {
    const record = delegatedClaude("read", { orchestrator: true, transcriptPath: "/claude/work/ref-1.jsonl" });
    const options = conductorOptions();
    const f = fixture([record], options);

    const first = await launched(f);

    expect(first.argv).toEqual([
      "/bin/claude",
      "--session-id",
      "ref-1",
      "--settings",
      READ_SETTINGS,
      "--model",
      "opus",
      "--permission-mode",
      "bypassPermissions",
      "--no-chrome",
      "--disallowedTools",
      "Edit",
      "Write",
      "NotebookEdit",
      "EnterWorktree",
    ]);
    f.files.set("/claude/work/ref-1.jsonl", answer("a1", "p1", "done"));
    const resumed = await f.controller.prepareLaunch(record);
    expect(resumed.argv.slice(1, 3)).toEqual(["--resume", "ref-1"]);
    expect(resumed.argv.slice(-8)).toEqual(["--permission-mode", "bypassPermissions", "--no-chrome", "--disallowedTools", "Edit", "Write", "NotebookEdit", "EnterWorktree"]);
    for (const argv of [first.argv, resumed.argv]) expect(argv.filter((argument) => argument === "--no-chrome")).toHaveLength(1);
    expect(options.issueDelegationServer).not.toHaveBeenCalled();
    expect(resumed.argv.slice(3, 5)).toEqual(["--settings", READ_SETTINGS]);
    expect(options.saveReadWorkerSettings).toHaveBeenCalledTimes(2);
    expect(options.saveReadWorkerSettings).toHaveBeenCalledWith("terminal-a", "/work");
  });

  it("does not open a Claude read worker whose sandbox settings cannot be saved", async () => {
    for (const saveReadWorkerSettings of [
      vi.fn(async () => ({ path: null })),
      vi.fn(async () => Promise.reject(new Error("disk full"))),
      undefined,
    ]) {
      const f = fixture([delegatedClaude("read")], conductorOptions({ saveReadWorkerSettings }));
      await f.controller.start();
      await expect(f.controller.prepareLaunch(f.records[0]!)).rejects.toThrow();
    }
  });

  it("leaves write workers and ordinary sessions on the shared hook settings", async () => {
    for (const record of [delegatedClaude("write"), claudeRecord()]) {
      const options = conductorOptions();
      const f = fixture([record], options);
      const plan = await launched(f);
      expect(plan.argv.filter((argument) => argument === "--no-chrome")).toHaveLength("delegation" in record ? 1 : 0);
      expect(plan.argv).toContain("/hooks/claude-settings.json");
      expect(options.saveReadWorkerSettings).not.toHaveBeenCalled();
    }
  });

  it("still treats a running read worker as hooked after a restart", async () => {
    const f = fixture([delegatedClaude("read")], {
      ...conductorOptions(),
      listTerminals: vi.fn(async () => [
        { id: "terminal-a", generation: 1, running: true, pid: 4242, argv: ["/bin/claude", "--resume", "ref-1", "--settings", READ_SETTINGS] },
      ]),
    });
    await f.controller.start();
    expect(f.controller.launchState("terminal-a")).toMatchObject({ state: "live", hooked: true });
  });

  it("gives a Claude conductor the server in a private file and allows only its tools", async () => {
    const options = conductorOptions();
    const f = fixture([{ ...claudeRecord(), orchestrator: true } as TerminalAgentRecord], options);

    const plan = await launched(f);

    expect(options.issueDelegationServer).toHaveBeenCalledWith("terminal-a");
    expect(options.saveDelegationConfig).toHaveBeenCalledWith(
      "terminal-a",
      `${JSON.stringify({ mcpServers: { themis: { type: "stdio", ...conductorServer } } })}\n`,
    );
    expect(plan.argv).toEqual([
      "/bin/claude",
      "--session-id",
      "ref-1",
      "--settings",
      "/hooks/claude-settings.json",
      "--mcp-config",
      "/data/delegate-mcp/terminal-a.json",
      "--allowedTools",
      "mcp__themis__delegate",
      "mcp__themis__wait",
      "mcp__themis__cancel",
    ]);
  });

  it("gives a Codex conductor the server as overrides and keeps the token out of its arguments", async () => {
    const options = conductorOptions();
    const f = codexFixture([{ ...codexRecord(), orchestrator: true } as TerminalAgentRecord], options);

    const plan = await codexLaunched(f);

    expect(plan.argv).toContain('mcp_servers.themis.command="/app/themis"');
    expect(plan.argv).toContain('mcp_servers.themis.default_tools_approval_mode="approve"');
    expect(plan.argv.join(" ")).toContain("THEMIS_DELEGATE_TOKEN_FILE");
    expect(options.saveDelegationConfig).not.toHaveBeenCalled();
  });

  it("opens a conductor without tools when the server is refused or too slow", async () => {
    const log = vi.fn();
    const refused = fixture([{ ...claudeRecord(), orchestrator: true } as TerminalAgentRecord], {
      ...conductorOptions({
        issueDelegationServer: async () => {
          throw new Error("no channel");
        },
      }),
      log,
    });
    expect((await launched(refused)).argv).not.toContain("--mcp-config");
    expect(log).toHaveBeenCalled();

    const slow = fixture([{ ...claudeRecord(), orchestrator: true } as TerminalAgentRecord], conductorOptions({
      issueDelegationServer: () => new Promise(() => undefined),
    }));
    await slow.controller.start();
    vi.useFakeTimers();
    const pending = slow.controller.prepareLaunch(slow.records[0]!);
    await vi.advanceTimersByTimeAsync(20_001);
    expect((await pending).argv).not.toContain("--mcp-config");
  });

  it("carries the delegation and conductor flags into a new terminal session", async () => {
    const createSession = vi.fn(async () => ({}) as never);
    const f = fixture([], { createSession });

    await f.controller.createSession({
      workspace: "/work",
      agentKind: "codex",
      runtime: "herdr",
      isolation: "workspace",
      orchestrator: true,
      delegation: { access: "read" },
    });

    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ orchestrator: true, delegation: { access: "read" } }));
  });

  it("gives no delegation tools to a session that was not saved as a conductor", async () => {
    const options = conductorOptions();
    const f = fixture([claudeRecord()], options);

    const plan = await launched(f);

    expect(plan.argv).not.toContain("--mcp-config");
    expect(options.issueDelegationServer).not.toHaveBeenCalled();
  });

  it("reads no terminal before the sessions are loaded, so none is ended as an orphan", async () => {
    const records: TerminalSessionRecord[] = [];
    let release = (): void => undefined;
    const loading = new Promise<void>((resolve) => {
      release = resolve;
    });
    const listTerminals = vi.fn(async () => [{ id: "terminal-a", generation: 1, running: true }]);
    const f = fixture(records, { ready: () => loading, listTerminals });
    const started = f.controller.start();
    const listed = f.controller.listSessions();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listTerminals).not.toHaveBeenCalled();
    records.push(claudeRecord());
    release();
    await started;
    expect(await listed).toHaveLength(1);
    expect(f.options.killTerminal).not.toHaveBeenCalled();
  });

  it("calls a session missing only once the sessions could be loaded", async () => {
    const loaded = fixture([claudeRecord()], { ready: async () => undefined });
    expect(await loaded.controller.sessionMissing("terminal-a")).toBe(false);
    expect(await loaded.controller.sessionMissing("terminal-gone")).toBe(true);
    const failed = fixture([], { ready: async () => Promise.reject(new Error("store failed")) });
    await expect(failed.controller.sessionMissing("terminal-a")).rejects.toThrow("store failed");
  });

  it("reports the conductor on its row", () => {
    const f = fixture([{ ...claudeRecord(), orchestrator: true } as TerminalAgentRecord, claudeRecord("terminal-b")]);
    expect(f.rowOf("terminal-a").orchestrator).toBe(true);
    expect(f.rowOf("terminal-b").orchestrator).toBeUndefined();
  });

  it("answers a read worker from a saved command rule like any other session", async () => {
    const decide = vi.fn(async () => ({ decision: "allow" as const, prefix: "rm" }));
    const f = fixture([delegatedClaude("read")], { ...conductorOptions(), commandRules: { decide, add: vi.fn(async () => undefined) } });
    await launched(f);
    f.hook("PermissionRequest", "terminal-a", { tool_use_id: "toolu_2", tool_name: "Bash", tool_input: { command: "rm x" } }, 4);
    await vi.waitFor(() => expect(f.replies).toHaveLength(1));
    expect(decide).toHaveBeenCalledWith("/work", "bash", "rm x");
  });
});

describe("TerminalAgentController delegation signals", () => {
  const signals = (f: ReturnType<typeof fixture>) => {
    const seen: TerminalAgentSignal[] = [];
    f.controller.onSignal((signal) => seen.push(signal));
    return seen;
  };

  it("reports tool hooks and knows whether a claude turn could leave work behind", async () => {
    const f = fixture([delegatedClaude("write")], conductorOptions());
    await launched(f);
    const seen = signals(f);
    f.hook("SessionStart", "terminal-a", { session_id: "ref-1", transcript_path: "/claude/work/ref-1.jsonl" });
    await expect(f.controller.mayLeaveWork("terminal-a")).resolves.toBe(true);
    f.files.set("/claude/work/ref-1.jsonl", prompt("p1", "go"));
    await expect(f.controller.mayLeaveWork("terminal-a")).resolves.toBe(false);

    f.hook("PreToolUse", "terminal-a", { tool_name: "Bash", tool_input: { command: "npm test", run_in_background: true } });
    expect(seen.at(-1)).toEqual({ type: "working", sessionId: "terminal-a" });
    await expect(f.controller.mayLeaveWork("terminal-a")).resolves.toBe(true);
    f.hook("Stop", "terminal-a", { background_tasks: [], session_crons: [] });
    await expect(f.controller.mayLeaveWork("terminal-a")).resolves.toBe(false);

    f.hook("PostToolUse", "terminal-a", { tool_name: "Bash", tool_input: {}, tool_response: { backgroundTaskId: "b1" } });
    await expect(f.controller.mayLeaveWork("terminal-a")).resolves.toBe(true);
    f.controller.observeTerminalEvent({ id: "terminal-a", kind: "exit", generation: 1, exitCode: 0 });
    await expect(f.controller.mayLeaveWork("terminal-a")).resolves.toBe(false);
  });

  it("marks a Stop with background work or a scheduled wake-up and keeps no final answer for a worker", async () => {
    for (const pending of [{ background_tasks: [{ id: "b1", type: "shell", status: "running" }] }, { session_crons: [{ id: "c1" }] }]) {
      const f = fixture([delegatedClaude("write")], conductorOptions());
      await launched(f);
      const seen = signals(f);
      f.hook("SessionStart", "terminal-a", { session_id: "ref-1" });
      f.hook("UserPromptSubmit", "terminal-a", { prompt: "go" });
      f.hook("Stop", "terminal-a", { last_assistant_message: "still running", ...pending });

      expect(seen.at(-1)).toEqual({ type: "completed", sessionId: "terminal-a", answer: "still running", background: true });
      expect(await f.controller.lastCompletedAnswer("terminal-a")).toBeUndefined();

      f.hook("Stop", "terminal-a", { last_assistant_message: "done", background_tasks: [], session_crons: [] });
      expect(seen.at(-1)).toEqual({ type: "completed", sessionId: "terminal-a", answer: "done" });
      expect(await f.controller.lastCompletedAnswer("terminal-a")).toMatchObject({ text: "done" });
    }
  });

  it("shows an ordinary session finished even while background work goes on", async () => {
    const shown = async (payload: Record<string, unknown>) => {
      const f = fixture([claudeRecord()]);
      await launched(f);
      f.hook("SessionStart", "terminal-a", { session_id: "ref-1" });
      f.hook("UserPromptSubmit", "terminal-a", { prompt: "go" });
      const before = f.events.length;
      f.hook("Stop", "terminal-a", payload);
      return {
        status: f.rowOf("terminal-a").status,
        activities: f.events.slice(before).flatMap((event) => (event.type === "session.activity" ? [event.category] : [])),
        answer: (await f.controller.lastCompletedAnswer("terminal-a"))?.text,
      };
    };
    const plain = await shown({ last_assistant_message: "ok" });
    await expect(shown({ last_assistant_message: "ok", background_tasks: [{ id: "b1" }] })).resolves.toEqual(plain);
    expect(plain.answer).toBe("ok");
  });

  it("names each turn, the answer of a completed one, and the exit of the process", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    const seen = signals(f);
    f.hook("SessionStart", "terminal-a", { session_id: "ref-1" });
    f.hook("UserPromptSubmit", "terminal-a", { prompt: "go", permission_mode: "plan" });
    f.hook("Stop", "terminal-a", { last_assistant_message: "all done" });
    f.controller.observeTerminalEvent({ id: "terminal-a", kind: "input", generation: 1, seq: 3, key: "escape" });
    f.controller.observeTerminalEvent({ id: "terminal-a", kind: "exit", generation: 1, exitCode: 0 });

    expect(seen).toEqual([
      { type: "submitted", sessionId: "terminal-a", prompt: "go" },
      { type: "completed", sessionId: "terminal-a", answer: "all done" },
      { type: "input", sessionId: "terminal-a", key: "escape" },
      { type: "exited", sessionId: "terminal-a", exitCode: 0, killed: false },
    ]);
    expect(f.controller.permissionMode("terminal-a")).toBe("plan");
  });

  it("names a Codex interrupt and an error reported by the terminal", async () => {
    const f = codexFixture();
    await codexLaunched(f);
    const seen = signals(f);
    f.hook("UserPromptSubmit", "terminal-c", { ...f.main(), turn_id: "turn-1" });
    f.report("state=working:app=codex");
    f.report("state=error:app=codex");
    f.report("state=error:app=codex");
    f.hook("Interrupt", "terminal-c", { ...f.main(), turn_id: "turn-2" });

    expect(seen).toEqual([
      { type: "submitted", sessionId: "terminal-c", turnId: "turn-1" },
      { type: "error", sessionId: "terminal-c" },
      { type: "interrupted", sessionId: "terminal-c", turnId: "turn-2" },
    ]);
  });

  it("hands the first message to the holder once", async () => {
    const f = fixture([claudeRecord()]);
    await launched(f);
    f.hook("SessionStart", "terminal-a", {});
    const deliver = vi.fn(async () => "prompt" as const);
    f.controller.holdFirstMessage("terminal-a", deliver);

    await f.controller.sendMessage("terminal-a", { text: "task", images: [], files: [] });
    expect(deliver).toHaveBeenCalledWith("task");
    expect(f.sends).toEqual([]);
    await f.controller.sendMessage("terminal-a", { text: "more", images: [], files: [] });
    expect(f.sends).toEqual([["terminal-a", "more"]]);
  });
});

describe("TerminalAgentController requests answered by a command rule", () => {
  const waits = (f: ReturnType<typeof fixture>) =>
    f.events.filter(
      (event) =>
        (event.type === "session.activity" && event.category === "permission") ||
        (event.type === "session.updated" && event.session.status === "waiting"),
    );
  const ask = { tool_use_id: "toolu_2", tool_name: "Bash", tool_input: { command: "npm test" } };
  const rule = (matches: boolean) => ({
    decide: vi.fn(async () => (matches ? { decision: "allow" as const, prefix: "npm" } : undefined)),
    add: vi.fn(async () => undefined),
  });

  it("never announces that Claude waits", async () => {
    const f = fixture([claudeRecord()], { commandRules: rule(true) });
    await launched(f);
    f.hook("SessionStart", "terminal-a", {});
    f.hook("UserPromptSubmit", "terminal-a");
    f.hook("PermissionRequest", "terminal-a", ask, 4);
    await vi.waitFor(() => expect(f.replies.length).toBe(1));
    expect(waits(f)).toEqual([]);
    expect(f.rowOf("terminal-a").status).toBe("running");
  });

  it("never announces that Codex waits, and keeps following its reports", async () => {
    const f = codexFixture([codexRecord()], { commandRules: rule(true) });
    await codexLaunched(f);
    f.hook("UserPromptSubmit", "terminal-c", f.main());
    f.report("state=working:app=codex");
    f.hook("PermissionRequest", "terminal-c", { ...f.main(), ...ask }, 4);
    f.report("state=idle:app=codex");
    await vi.waitFor(() => expect(f.replies.length).toBe(1));
    expect(waits(f)).toEqual([]);
    expect(f.status()).toBe("idle");
  });

  it("does not let a saved rule take a Codex read worker out of its sandbox", async () => {
    const commandRules = rule(true);
    const f = codexFixture([{ ...codexRecord(), delegation: { access: "read" } } as TerminalAgentRecord], { commandRules });
    await codexLaunched(f);
    f.hook("UserPromptSubmit", "terminal-c", f.main());
    f.report("state=working:app=codex");
    f.hook("PermissionRequest", "terminal-c", { ...f.main(), ...ask }, 4);
    await vi.waitFor(() => expect(f.status()).toBe("waiting"));
    expect(commandRules.decide).not.toHaveBeenCalled();
    expect(f.replies).toEqual([]);
    f.closeHook(4);
  });

  it("still announces the request a rule does not answer", async () => {
    const claude = fixture([claudeRecord()], { commandRules: rule(false) });
    await launched(claude);
    claude.hook("SessionStart", "terminal-a", {});
    claude.hook("UserPromptSubmit", "terminal-a");
    claude.hook("PermissionRequest", "terminal-a", ask, 4);
    await vi.waitFor(() => expect(claude.rowOf("terminal-a").status).toBe("waiting"));
    expect(waits(claude).some((event) => event.type === "session.activity")).toBe(true);
    claude.closeHook(4);

    const codex = codexFixture([codexRecord()], { commandRules: rule(false) });
    await codexLaunched(codex);
    codex.hook("UserPromptSubmit", "terminal-c", codex.main());
    codex.report("state=working:app=codex");
    codex.hook("PermissionRequest", "terminal-c", { ...codex.main(), ...ask }, 4);
    await vi.waitFor(() => expect(codex.status()).toBe("waiting"));
    codex.report("state=working:app=codex");
    expect(codex.status()).toBe("waiting");
    expect(waits(codex).some((event) => event.type === "session.activity")).toBe(true);
    codex.closeHook(4);
  });
});

const toolUse = (uuid: string, parentUuid: string, id: string) =>
  line({
    parentUuid,
    ...common,
    message: { model: "m", id: `msg_${uuid}`, type: "message", role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "sleep 600" } }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } },
    type: "assistant",
    uuid,
    timestamp: AT,
  });
const OPEN_TURN = prompt("p1", "run it") + toolUse("a1", "p1", "toolu_1");
const CLAUDE_PATH = "/claude/work/ref-1.jsonl";
const toolStatuses = async (f: ReturnType<typeof fixture>) =>
  (await f.controller.getTranscript("terminal-a")).flatMap((item) => (item.kind === "tool" ? [item.status] : []));

describe("TerminalAgentController ended terminals", () => {
  const running = () => {
    const rows: Array<Record<string, unknown>> = [];
    const f = fixture([claudeRecord()], {
      listTerminals: vi.fn(async () => rows),
      killTerminal: vi.fn(async () => {
        rows.splice(0);
      }),
    });
    const signals: TerminalAgentSignal[] = [];
    f.controller.onSignal((signal) => signals.push(signal));
    return { ...f, hostRows: rows, signals };
  };

  it("stops showing a session as working once it ended the terminal, even if no exit event arrives", async () => {
    const f = running();
    await launched(f);
    f.hostRows.push({ id: "terminal-a", running: true, generation: 1 });
    f.hook("UserPromptSubmit", "terminal-a");
    expect(f.rowOf("terminal-a").status).toBe("running");
    f.events.splice(0);
    await f.controller.stopTerminal("terminal-a");
    expect(f.rowOf("terminal-a").status).toBe("idle");
    expect(f.events.filter((event) => event.type === "session.updated").at(-1)).toMatchObject({ session: { status: "idle" } });
    expect(f.events.some((event) => event.type === "session.activity")).toBe(false);
    f.controller.observeTerminalEvent({ kind: "exit", id: "terminal-a", generation: 1, exitCode: 143, signal: 15 });
    expect(f.rowOf("terminal-a").status).toBe("idle");
    expect(f.signals.filter((signal) => signal.type === "exited")).toEqual([
      { type: "exited", sessionId: "terminal-a", exitCode: 143, killed: true },
    ]);
  });

  it("keeps the failure of a program that had died by itself", async () => {
    const f = running();
    await launched(f);
    f.hook("UserPromptSubmit", "terminal-a");
    f.hostRows.push({ id: "terminal-a", running: false, generation: 1, exitCode: 1 });
    await f.controller.stopTerminal("terminal-a");
    expect(f.rowOf("terminal-a").status).toBe("failed");
  });

  it("leaves a replacement terminal alone", async () => {
    const f = running();
    await launched(f);
    f.hook("UserPromptSubmit", "terminal-a");
    vi.mocked(f.options.listTerminals).mockImplementationOnce(async () => {
      f.controller.observeTerminalEvent({ kind: "output", id: "terminal-a", generation: 2, data: "new" });
      return [];
    });
    await f.controller.stopTerminal("terminal-a");
    expect(f.rowOf("terminal-a").status).toBe("running");
  });

  it("settles a tool that never finished once the terminal is gone", async () => {
    const f = running();
    f.files.set(CLAUDE_PATH, OPEN_TURN);
    await launched(f);
    f.hostRows.push({ id: "terminal-a", running: true, generation: 1 });
    f.hook("UserPromptSubmit", "terminal-a");
    await expect(toolStatuses(f)).resolves.toEqual(["running"]);
    await f.controller.stopTerminal("terminal-a");
    await expect(toolStatuses(f)).resolves.toEqual(["cancelled"]);
  });

  it("settles an open turn whose terminal is gone after a restart", async () => {
    const f = fixture([claudeRecord("terminal-a", { agentStatus: "running" })]);
    f.files.set(CLAUDE_PATH, OPEN_TURN);
    await f.controller.start();
    expect(f.rowOf("terminal-a").status).toBe("idle");
    await expect(toolStatuses(f)).resolves.toEqual(["cancelled"]);
  });
});

const CLAUDE_ASKING = [
  "────────────────────────────────────────",
  " Bash command",
  "",
  '   node -e "console.log(6*7)"',
  "   Run shell command",
  "",
  " Rule Bash(node:*) from shared project settings says to ask.",
  "",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. No",
  "",
  " Tab to amend · ctrl+e to explain · Esc to cancel",
];
const CLAUDE_BUSY = [
  "⏺ Bash(sleep 100)",
  "  ⎿  Running…",
  "",
  "✻ Cogitating… (esc to interrupt)",
  "",
  "────────────────────────────────────────",
  "❯ ",
  "────────────────────────────────────────",
  "  ? for shortcuts",
];
const CODEX_ASKING = [
  "  Would you like to run the following command?",
  "",
  '  $ node -e "console.log(6*7)"',
  "",
  "› 1. Yes, proceed (y)",
  "  2. Yes, and don't ask again for commands that start with `node` (p)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  "  Press enter to confirm or esc to cancel",
];

describe("TerminalAgentController reattached turns", () => {
  const argv = ["/bin/claude", "--settings", "/hooks/claude-settings.json"];
  const listed = async () => [{ id: "terminal-a", running: true, generation: 3, cols: 100, rows: 30, argv }];
  const message = { text: "from the phone", images: [], files: [] };

  async function reattached(
    extra: Partial<TerminalSessionRecord> = {},
    overrides: Partial<TerminalAgentControllerOptions> = {},
    screen: string[] | null = CLAUDE_ASKING,
    transcript = OPEN_TURN,
  ) {
    const shown: { lines: string[] | null } = { lines: screen };
    const readScreen = vi.fn(async () => (shown.lines ? { lines: shown.lines, generation: 3, outputSeq: 1 } : undefined));
    const f = fixture([claudeRecord("terminal-a", { agentStatus: "waiting", ...extra })], {
      listTerminals: vi.fn(listed),
      readScreen,
      screenSettleMs: 1,
      ...overrides,
    });
    f.files.set(CLAUDE_PATH, transcript);
    await f.controller.start();
    const output = () => f.controller.observeTerminalEvent({ kind: "output", id: "terminal-a", generation: 3, data: "." });
    return { ...f, shown, readScreen, output };
  }

  it("shows a permission prompt found on the screen as waiting and refuses chat until a hook reports", async () => {
    const f = await reattached();
    await vi.waitFor(() =>
      expect(f.rowOf("terminal-a")).toMatchObject({ status: "waiting", terminalStartup: "needs-answer" }),
    );
    expect(f.events.filter((event) => event.type === "session.activity")).toMatchObject([{ category: "permission" }]);
    await expect(f.controller.sendMessage("terminal-a", message)).resolves.toMatchObject({ kind: "not_executed" });
    await expect(f.controller.sendIfUnchanged("terminal-a", "x", { generation: 3, seq: 0 })).resolves.toBe(false);
    expect(f.sends).toEqual([]);
    expect(f.controller.hasPendingApproval("terminal-a")).toBe(false);
    f.hook("PostToolUse", "terminal-a", { tool_name: "Bash" });
    expect(f.rowOf("terminal-a").status).toBe("running");
    expect(f.rowOf("terminal-a").terminalStartup).toBeUndefined();
    await expect(f.controller.sendMessage("terminal-a", message)).resolves.toBe("prompt");
  });

  it("does the same for a Codex approval", async () => {
    const rollout = "/home/.codex/sessions/2026/12/28/rollout-t1.jsonl";
    const shown = { lines: CODEX_ASKING };
    const f = fixture([codexRecord({ agentStatus: "running", agentSessionRef: "t1", transcriptPath: rollout })], {
      listTerminals: vi.fn(async () => [{ id: "terminal-c", running: true, generation: 3, argv: [] }]),
      readScreen: async () => ({ lines: shown.lines, generation: 3, outputSeq: 1 }),
      screenSettleMs: 1,
    });
    f.files.set(rollout, line({ type: "event_msg", payload: { type: "task_started" } }));
    await f.controller.start();
    await vi.waitFor(() =>
      expect(f.rowOf("terminal-c")).toMatchObject({ status: "waiting", terminalStartup: "needs-answer" }),
    );
    await expect(f.controller.sendMessage("terminal-c", message)).resolves.toMatchObject({ kind: "not_executed" });
    expect(f.sends).toEqual([]);
  });

  it("keeps a session that was waiting as waiting while the screen cannot be read", async () => {
    const f = await reattached({}, {}, null);
    await vi.waitFor(() => expect(f.readScreen).toHaveBeenCalled());
    expect(f.rowOf("terminal-a").status).toBe("waiting");
    expect(f.rowOf("terminal-a").terminalStartup).toBeUndefined();
    expect(f.events.some((event) => event.type === "session.activity")).toBe(false);
    await expect(f.controller.sendMessage("terminal-a", message)).resolves.toMatchObject({ kind: "not_executed" });
  });

  it("notifies once the screen confirms the prompt of a session that was already waiting", async () => {
    const f = await reattached();
    await vi.waitFor(() => expect(f.rowOf("terminal-a").terminalStartup).toBe("needs-answer"));
    f.output();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.events.filter((event) => event.type === "session.activity")).toHaveLength(1);
  });

  it("ignores a screen read that finishes after a hook reported", async () => {
    let release: (() => void) | undefined;
    const readScreen = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { lines: CLAUDE_ASKING, generation: 3, outputSeq: 1 };
    });
    const f = await reattached({}, { readScreen });
    await vi.waitFor(() => expect(release).toBeDefined());
    f.hook("Stop", "terminal-a");
    release!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.rowOf("terminal-a").status).toBe("idle");
    expect(f.rowOf("terminal-a").terminalStartup).toBeUndefined();
  });

  it("ignores a screen read that finishes after the terminal exited", async () => {
    let release: (() => void) | undefined;
    const readScreen = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return { lines: CLAUDE_ASKING, generation: 3, outputSeq: 1 };
    });
    const f = await reattached({}, { readScreen });
    await vi.waitFor(() => expect(release).toBeDefined());
    f.controller.observeTerminalEvent({ kind: "exit", id: "terminal-a", generation: 3, exitCode: 0 });
    release!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.rowOf("terminal-a").status).toBe("idle");
    expect(f.rowOf("terminal-a").terminalStartup).toBeUndefined();
  });

  it("stays working and sends nothing while the screen cannot be read", async () => {
    const f = await reattached({ agentStatus: "running" }, {}, null);
    await vi.waitFor(() => expect(f.readScreen).toHaveBeenCalled());
    expect(f.rowOf("terminal-a").status).toBe("running");
    await expect(f.controller.sendMessage("terminal-a", message)).resolves.toMatchObject({ kind: "not_executed" });
    expect(f.sends).toEqual([]);
    f.hook("Stop", "terminal-a");
    expect(f.rowOf("terminal-a").status).toBe("idle");
    await expect(f.controller.sendMessage("terminal-a", message)).resolves.toBe("prompt");
  });

  it("takes chat again when the screen shows the agent at work with its input box", async () => {
    const f = await reattached({}, {}, CLAUDE_BUSY);
    await vi.waitFor(async () => expect(await f.controller.sendMessage("terminal-a", message)).toBe("prompt"));
    expect(f.rowOf("terminal-a").status).toBe("running");
    expect(f.rowOf("terminal-a").terminalStartup).toBeUndefined();
  });

  it("is released when the prompt is refused in the terminal without any hook", async () => {
    const f = await reattached();
    await vi.waitFor(() => expect(f.rowOf("terminal-a").terminalStartup).toBe("needs-answer"));
    f.files.set(CLAUDE_PATH, OPEN_TURN + prompt("p2", "[Request interrupted by user for tool use]"));
    f.shown.lines = CLAUDE_BUSY;
    f.output();
    await vi.waitFor(() => expect(f.rowOf("terminal-a").status).toBe("idle"));
    expect(f.rowOf("terminal-a").terminalStartup).toBeUndefined();
    await expect(f.controller.sendMessage("terminal-a", message)).resolves.toBe("prompt");
  });

  it("drops a stale working state when the turn had ended", async () => {
    const f = await reattached({ agentStatus: "running" }, {}, CLAUDE_BUSY, prompt("p1", "hi") + answer("a1", "p1", "done"));
    await vi.waitFor(() => expect(f.rowOf("terminal-a").status).toBe("idle"));
    await expect(f.controller.sendMessage("terminal-a", message)).resolves.toBe("prompt");
  });

  it("attaches at the terminal's own size before reading the screen", async () => {
    let attached = false;
    const attachTerminal = vi.fn(async () => {
      attached = true;
    });
    const f = await reattached(
      {},
      { attachTerminal, readScreen: async () => (attached ? { lines: CLAUDE_ASKING, generation: 3, outputSeq: 1 } : undefined) },
    );
    await vi.waitFor(() => expect(f.rowOf("terminal-a").terminalStartup).toBe("needs-answer"));
    expect(attachTerminal).toHaveBeenCalledExactlyOnceWith(f.records[0], { cols: 100, rows: 30 });
  });

  it("keeps a newer prompt when an older look finds the input box late", async () => {
    let release: (() => void) | undefined;
    let held = false;
    const f = await reattached({}, {}, CLAUDE_ASKING);
    await vi.waitFor(() => expect(f.rowOf("terminal-a").terminalStartup).toBe("needs-answer"));
    const read = f.options.readTranscript;
    f.options.readTranscript = async (location, offset, limit) => {
      if (held) {
        held = false;
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return read(location, offset, limit);
    };
    held = true;
    f.shown.lines = CLAUDE_BUSY;
    f.output();
    await vi.waitFor(() => expect(release).toBeDefined());
    f.shown.lines = CLAUDE_ASKING;
    f.output();
    await new Promise((resolve) => setTimeout(resolve, 20));
    release!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.rowOf("terminal-a")).toMatchObject({ status: "waiting", terminalStartup: "needs-answer" });
    await expect(f.controller.sendMessage("terminal-a", message)).resolves.toMatchObject({ kind: "not_executed" });
  });

  it("tries to attach only once when attaching fails", async () => {
    const attachTerminal = vi.fn(async () => {
      throw new Error("no agent");
    });
    const f = await reattached({}, { attachTerminal }, null);
    await vi.waitFor(() => expect(attachTerminal).toHaveBeenCalled());
    f.output();
    await new Promise((resolve) => setTimeout(resolve, 20));
    f.output();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(attachTerminal).toHaveBeenCalledTimes(1);
    expect(f.rowOf("terminal-a").status).toBe("waiting");
  });

  it("does not look at the screen of a session that was at rest", async () => {
    const f = await reattached({ agentStatus: "idle" }, {}, CLAUDE_ASKING, prompt("p1", "hi") + answer("a1", "p1", "done"));
    await expect(f.controller.sendMessage("terminal-a", message)).resolves.toBe("prompt");
    expect(f.rowOf("terminal-a").status).toBe("idle");
    expect(f.readScreen).not.toHaveBeenCalled();
  });
});

describe("TerminalAgentController resubmit", () => {
  const mark = { generation: 1, seq: 1 };

  it("delegates only for a live terminal and only when the host can resubmit", async () => {
    const resubmitTerminal = vi.fn(async () => true);
    const f = fixture([claudeRecord()], { resubmitTerminal });
    await expect(f.controller.resubmitIfUnchanged("terminal-a", mark)).resolves.toBe(false);
    await launched(f);
    await expect(f.controller.resubmitIfUnchanged("terminal-a", mark)).resolves.toBe(true);
    expect(resubmitTerminal.mock.calls).toEqual([["terminal-a", mark]]);

    const without = fixture([claudeRecord()]);
    await launched(without);
    await expect(without.controller.resubmitIfUnchanged("terminal-a", mark)).resolves.toBe(false);
  });

  it("does not submit into a reattached terminal that is asking", async () => {
    const resubmitTerminal = vi.fn(async () => true);
    const f = fixture([claudeRecord("terminal-a", { agentStatus: "waiting" })], {
      resubmitTerminal,
      listTerminals: vi.fn(async () => [{ id: "terminal-a", running: true, generation: 3, argv: [] }]),
      readScreen: async () => ({ lines: CLAUDE_ASKING, generation: 3, outputSeq: 1 }),
      screenSettleMs: 1,
    });
    await f.controller.start();
    await vi.waitFor(() => expect(f.rowOf("terminal-a").terminalStartup).toBe("needs-answer"));
    await expect(f.controller.resubmitIfUnchanged("terminal-a", { generation: 3, seq: 0 })).resolves.toBe(false);
    expect(resubmitTerminal).not.toHaveBeenCalled();
  });
});
