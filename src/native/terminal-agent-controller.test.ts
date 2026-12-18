import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, ToolActivity } from "../../shared/agent-contract";
import type { TerminalSessionRecord } from "../../shared/terminal-ipc";
import {
  TerminalAgentController,
  type TerminalAgentControllerOptions,
  type TerminalAgentGit,
} from "./terminal-agent-controller";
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
    await expect(f.controller.stageFiles("terminal-a", ["a.txt"])).rejects.toThrow("managed Peacock worktree");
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
    await expect(f.controller.findPullRequest("terminal-a")).rejects.toThrow("Pull requests require a managed Peacock worktree");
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
