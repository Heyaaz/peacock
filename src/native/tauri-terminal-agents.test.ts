import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentControlPreferences, AgentEvent } from "../../shared/agent-contract";
import type { TerminalSessionRecord } from "../../shared/terminal-ipc";
const repoRun = vi.hoisted(() => vi.fn());
const rendering = vi.hoisted(() => ({ after: undefined as (() => void) | undefined }));

vi.mock("./terminal-screen", async (actual) => {
  const real = (await actual()) as typeof import("./terminal-screen");
  return {
    renderScreenLines: async (...args: Parameters<typeof real.renderScreenLines>) => {
      const lines = await real.renderScreenLines(...args);
      rendering.after?.();
      return lines;
    },
  };
});

vi.mock("./native-bridge", async (actual) => {
  const real = (await actual()) as typeof import("./native-bridge");
  repoRun.mockImplementation(real.nativeRepoRun);
  return { ...real, nativeRepoRun: repoRun };
});

import {
  ReplayBuffer,
  createTauriTerminalBridge,
  type TauriTerminalOptions,
  type TerminalDragDrop,
} from "./tauri-terminal-bridge";

const preferences = () => ({ agents: {} }) as unknown as AgentControlPreferences;
const AT = "2026-11-24T06:23:32.153Z";

function fixture(initial: TerminalSessionRecord[] = [], extra: Partial<TauriTerminalOptions> = {}) {
  let content: string | null = JSON.stringify({ sessions: initial });
  let nativeHandler: ((payload: unknown) => void) | undefined;
  let hookHandler: ((payload: unknown) => void) | undefined;
  let dragHandler: ((event: TerminalDragDrop) => void) | undefined;
  let generation = 0;
  let ids = 0;
  const writeWaiters: Array<() => void> = [];
  const transcriptReads: Array<Record<string, unknown>> = [];
  let transcriptFound: Record<string, unknown> = { path: "/x.jsonl", missing: true };
  const hostRows: Array<Record<string, unknown>> = [];
  let inspection: Record<string, unknown> = { coversHome: false };
  const invokeNative = vi.fn(async (command: string, args?: Record<string, unknown>) => {
    switch (command) {
      case "terminal_hooks_start":
        return { claudeSettingsPath: "/hooks/claude-settings.json", ompExtensionPath: "/hooks/omp-approvals.js", relayPath: "/hooks/relay.sh" };
      case "terminal_codex_hooks": {
        const hooks = (args!.args as string[]).flatMap((argument) => {
          const command = /command=("(?:[^"\\]|\\.)*")/u.exec(argument)?.[1];
          return command
            ? [{ key: argument.slice(0, argument.indexOf("=")), currentHash: "sha256:x", command: JSON.parse(command) as string, source: "sessionFlags" }]
            : [];
        });
        return { codexHome: "/Users/me/.codex", hooks };
      }
      case "terminal_list":
        return hostRows;
      case "native_inspect_workspace":
        return { broad: false, git: false, ...inspection };
      case "terminal_start": {
        generation += 1;
        const request = args?.request as Record<string, unknown>;
        return { id: request.id, cwd: request.cwd, generation, replay: "", replaySeq: 0 };
      }
      case "terminal_transcript_read":
        transcriptReads.push((args as { request: Record<string, unknown> }).request);
        return transcriptFound;
      case "native_save_pasted_image":
        return `/Users/me/Library/Application Support/peacock/attachments/pasted.${String(args?.mimeType).slice(6)}`;
      case "terminal_kill":
        return { killed: true };
      case "terminal_kill_all":
        return 1;
      case "terminal_write":
      case "terminal_resize":
      case "terminal_pause":
      case "terminal_hook_reply":
        return null;
      case "delegate_issue":
        return { command: "/app/peacock", args: ["--delegate-mcp"], env: { PEACOCK_DELEGATE_SOCKET: "/data/d.sock", PEACOCK_DELEGATE_TOKEN_FILE: "/data/t.token" } };
      case "terminal_delegation_config":
        if (args?.readWorkspace) return { path: `/data/agent-hooks/claude-read-${String(args.sessionId)}.json` };
        return { path: args?.content === null ? null : `/data/delegate-mcp/${String(args?.sessionId)}.json` };
      case "terminal_send":
      case "terminal_keys":
        return { sent: true };
      default:
        throw new Error(`unexpected ${command}`);
    }
  });
  const confirm = vi.fn(async () => true);
  const bridge = createTauriTerminalBridge(async () => preferences(), {
    invokeNative,
    listenEvents: async (handler) => {
      nativeHandler = handler;
      return () => undefined;
    },
    listenHooks: async (handler) => {
      hookHandler = handler;
      return () => undefined;
    },
    listenDragDrop: async (handler) => {
      dragHandler = handler;
      return () => undefined;
    },
    readStore: async () => content,
    writeStore: async (_file, next) => {
      content = next;
      writeWaiters.splice(0).forEach((resolve) => resolve());
    },
    findExecutable: async (name) => (name === "claude" ? "/bin/claude" : name === "codex" ? "/bin/codex" : null),
    programVersion: async () => "2.1.400",
    confirm,
    newId: () => `id${(ids += 1)}`,
    newRef: () => "ref-1",
    locale: () => "ko-KR",
    ...extra,
  });
  const events: AgentEvent[] = [];
  bridge.agents.onEvent((event) => events.push(event));
  return {
    bridge,
    invokeNative,
    confirm,
    events,
    hostRows,
    inspectAs: (found: Record<string, unknown>) => {
      inspection = found;
    },
    native: (payload: unknown) => nativeHandler?.(payload),
    hook: (event: string, session: string, payload: Record<string, unknown> = {}) =>
      hookHandler?.({ kind: "hook", event, session, payload }),
    drop: (event: TerminalDragDrop) => dragHandler?.(event),
    nextWrite: () => new Promise<void>((resolve) => writeWaiters.push(resolve)),
    transcriptReads,
    findTranscript: (found: Record<string, unknown>) => {
      transcriptFound = found;
    },
    stored: (): TerminalSessionRecord[] => (content ? (JSON.parse(content) as { sessions: TerminalSessionRecord[] }).sessions : []),
    startRequests: () =>
      invokeNative.mock.calls
        .filter(([command]) => command === "terminal_start")
        .map(([, args]) => (args as { request: Record<string, unknown> }).request),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("native terminal agent sessions", () => {
  it("creates a Claude Code session with its own session id and announces it", async () => {
    const f = fixture();
    const session = await f.bridge.createSession({ title: "Fix", workspace: "/work", agentKind: "claude" });
    expect(session).toMatchObject({
      id: "terminal-id1",
      runtime: "herdr",
      status: "idle",
      agentKind: "claude",
      capabilities: { send: false, cancel: true, git: true, attachments: false },
    });
    expect(f.stored()[0]).toMatchObject({ id: "terminal-id1", agentSessionRef: "ref-1" });
    expect(f.events).toEqual([{ type: "session.created", session }]);
  });

  it("refuses an agent that is not installed before saving it", async () => {
    const f = fixture();
    await expect(f.bridge.createSession({ title: "A", workspace: "/work", agentKind: "antigravity" })).rejects.toThrow(
      "Antigravity: 설치되어 있지 않습니다",
    );
    expect(f.stored()).toEqual([]);
  });

  it("starts a stored Claude Code session with its hooks and the app's locale", async () => {
    const f = fixture();
    const session = await f.bridge.createSession({ title: "Fix", workspace: "/work", agentKind: "claude" });
    await f.bridge.start({ session: session.id, token: 1, cols: 100, rows: 30 });
    expect(f.startRequests()[0]).toMatchObject({
      id: session.id,
      cwd: "/work",
      persistent: true,
      argv: ["/bin/claude", "--session-id", "ref-1", "--settings", "/hooks/claude-settings.json"],
      env: { GAJAE_SESSION_ID: session.id },
      locale: "ko-KR",
    });
    const saved = f.nextWrite();
    f.hook("SessionStart", session.id, { session_id: "ref-1", transcript_path: "/Users/me/.claude/projects/-work/ref-1.jsonl" });
    await saved;
    const [row] = await f.bridge.listSessions();
    expect(row).toMatchObject({ status: "idle", capabilities: { send: true, approvals: true } });
    expect(f.stored()[0]?.transcriptPath).toBe("/Users/me/.claude/projects/-work/ref-1.jsonl");
  });

  it("passes the app's locale to a chat surface shell as well", async () => {
    const f = fixture();
    await f.bridge.start({ cwd: "/work", token: 3 });
    expect(f.startRequests()[0]).toMatchObject({ cwd: "/work", persistent: false, locale: "ko-KR" });
    expect(f.startRequests()[0]?.argv).toBeUndefined();
  });

  it("follows a session whose terminal has no open view", async () => {
    const record: TerminalSessionRecord = { id: "terminal-bg", title: "BG", workspace: "/work", createdAt: AT, agentKind: "claude", agentSessionRef: "ref-1" };
    const f = fixture([record]);
    f.hostRows.push({ id: "terminal-bg", running: true, generation: 4, argv: [] }, { id: "terminal-orphan", running: true, generation: 2, argv: [] });
    await f.bridge.listSessions();
    await f.bridge.agents.start();
    expect(f.invokeNative).toHaveBeenCalledWith("terminal_kill", { id: "terminal-orphan" });
    await f.bridge.onOutput(() => undefined);
    f.native({ kind: "exit", id: "terminal-bg", generation: 4, exitCode: 2 });
    const [row] = await f.bridge.listSessions();
    expect(row?.status).toBe("failed");
    expect(f.events.at(-1)).toMatchObject({ type: "session.activity", sessionId: "terminal-bg", category: "failed" });
  });

  it("recovers stored agent status and defaults hooked sessions after restart", async () => {
    const stored: TerminalSessionRecord = {
      id: "terminal-running",
      title: "Running",
      workspace: "/work",
      createdAt: AT,
      agentKind: "claude",
      agentSessionRef: "ref-1",
      agentStatus: "running",
    };
    const older: TerminalSessionRecord = {
      id: "terminal-older",
      title: "Older",
      workspace: "/work",
      createdAt: AT,
      agentKind: "claude",
      agentSessionRef: "ref-2",
    };
    const f = fixture([stored, older]);
    f.hostRows.push(
      { id: "terminal-running", running: true, generation: 4, argv: ["/bin/claude", "--settings", "/hooks/claude-settings.json"] },
      { id: "terminal-older", running: true, generation: 5, argv: ["/bin/claude", "--settings", "/hooks/claude-settings.json"] },
    );
    await f.bridge.listSessions();
    await f.bridge.agents.start();
    const rows = await f.bridge.listSessions();
    expect(rows.find((row) => row.id === "terminal-running")?.status).toBe("running");
    expect(rows.find((row) => row.id === "terminal-older")?.status).toBe("idle");
  });

  it("does not report the terminals it ended in the background as failed", async () => {
    const record: TerminalSessionRecord = { id: "terminal-bg", title: "BG", workspace: "/work", createdAt: AT, agentKind: "claude", agentSessionRef: "ref-1" };
    const f = fixture([record]);
    f.hostRows.push({ id: "terminal-bg", running: true, generation: 4, argv: [] });
    await f.bridge.listSessions();
    await f.bridge.agents.start();
    await expect(f.bridge.killBackground()).resolves.toBe(1);
    f.native({ kind: "exit", id: "terminal-bg", generation: 4, exitCode: 143, signal: 15 });
    expect(f.events.some((event) => event.type === "session.activity")).toBe(false);
  });

  it("renames and deletes a session with events", async () => {
    const f = fixture();
    const session = await f.bridge.createSession({ title: "Shell", workspace: "/work" });
    await f.bridge.renameSession(session.id, "Renamed");
    await f.bridge.deleteSession(session.id);
    expect(f.events.map((event) => event.type)).toEqual(["session.created", "session.updated", "session.deleted"]);
    expect(f.invokeNative).toHaveBeenCalledWith("terminal_kill", { id: session.id });
    expect(f.stored()).toEqual([]);
  });
});

describe("native terminal session worktrees", () => {
  const made = {
    worktree: { sourceWorkspace: "/repo", path: "/repo.gajae-worktrees/abc", branch: "feat/a", managed: true as const, createdBranch: true },
    branchExisted: false,
  };

  it("creates a session in its own worktree", async () => {
    const createWorktree = vi.fn(async () => made);
    const f = fixture([], { createWorktree });
    const session = await f.bridge.createSession({
      title: "Isolated",
      workspace: "/repo",
      agentKind: "codex",
      isolation: "worktree",
      worktreeBranch: "feat/a",
    });
    expect(createWorktree).toHaveBeenCalledWith({ workspace: "/repo", branch: "feat/a", suffix: expect.stringMatching(/^[a-z0-9]+-[0-9a-f]{6}$/u) });
    expect(session).toMatchObject({ workspace: "/repo.gajae-worktrees/abc", worktree: made.worktree });
    expect(f.stored()[0]).toMatchObject({ workspace: "/repo.gajae-worktrees/abc", worktree: made.worktree });
  });

  it("removes the new worktree when the session cannot be saved", async () => {
    const createWorktree = vi.fn(async () => made);
    const discardWorktree = vi.fn(async () => undefined);
    const f = fixture([], {
      createWorktree,
      discardWorktree,
      writeStore: async () => Promise.reject(new Error("disk full")),
    });
    await expect(
      f.bridge.createSession({ title: "Isolated", workspace: "/repo", isolation: "worktree" }),
    ).rejects.toThrow("disk full");
    expect(discardWorktree).toHaveBeenCalledWith(made);
  });

  it("refuses a worktree branch without worktree isolation", async () => {
    const f = fixture();
    await expect(f.bridge.createSession({ title: "x", workspace: "/repo", worktreeBranch: "feat/a" })).rejects.toThrow(
      "Session worktree branch requires worktree isolation",
    );
  });

  it("asks about the worktree with the removal and removes it after the session", async () => {
    const decision = { sessionId: "terminal-w", worktree: made.worktree, plan: { worktreePath: made.worktree.path, sourceWorkspace: "/repo", uncommittedFiles: 0, detachedCommits: 0 } };
    const worktrees = {
      remember: vi.fn(async () => undefined),
      decide: vi.fn(async () => decision),
      run: vi.fn(async () => ({ status: "removed" as const })),
    };
    const record: TerminalSessionRecord = { id: "terminal-w", title: "W", workspace: made.worktree.path, createdAt: AT, agentKind: "shell", worktree: made.worktree };
    const f = fixture([record], { worktrees });
    await expect(f.bridge.confirmSessionRemoval("terminal-w")).resolves.toBe(true);
    expect(f.confirm).toHaveBeenCalledWith("터미널 세션을 삭제할까요?", "W\n\n이 세션에서 실행 중인 셸과 프로그램을 종료합니다.");
    expect(worktrees.remember).toHaveBeenCalledWith("terminal-w");
    await expect(f.bridge.deleteSession("terminal-w")).resolves.toEqual({ worktree: { status: "removed" } });
    expect(worktrees.run).toHaveBeenCalledWith(decision);
    expect(f.stored()).toEqual([]);
  });

  it("does not ask about a worktree when the removal is declined", async () => {
    const worktrees = { remember: vi.fn(async () => undefined), decide: vi.fn(async () => undefined), run: vi.fn() };
    const record: TerminalSessionRecord = { id: "terminal-w", title: "W", workspace: made.worktree.path, createdAt: AT, agentKind: "shell", worktree: made.worktree };
    const f = fixture([record], { worktrees });
    f.confirm.mockResolvedValueOnce(false);
    await expect(f.bridge.confirmSessionRemoval("terminal-w")).resolves.toBe(false);
    expect(worktrees.remember).not.toHaveBeenCalled();
  });
});

describe("native remote terminal session creation", () => {
  it("creates a shell session on a paired computer", async () => {
    const connectRemoteMachine = vi.fn(async () => ({ hc: {} as never, coreId: "core1", machineId: "machine1", machineName: "Pupu" }));
    const f = fixture([], { connectRemoteMachine });
    const session = await f.bridge.createSession({ title: "Remote", workspace: "/home/pupu", machineId: "machine1" });
    expect(connectRemoteMachine).toHaveBeenCalledWith("machine1");
    expect(session).toMatchObject({ machineId: "machine1", machineName: "Pupu", workspace: "/home/pupu", agentKind: "shell" });
    expect(f.stored()[0]).toMatchObject({ machineId: "machine1", machineName: "Pupu" });
  });

  it("refuses an agent or a worktree on a paired computer", async () => {
    const connectRemoteMachine = vi.fn(async () => ({ hc: {} as never, coreId: "core1", machineId: "machine1", machineName: "Pupu" }));
    const f = fixture([], { connectRemoteMachine });
    await expect(f.bridge.createSession({ title: "R", workspace: "~", machineId: "machine1", agentKind: "claude" })).rejects.toThrow(
      "셸 터미널 세션만",
    );
    await expect(f.bridge.createSession({ title: "R", workspace: "~", machineId: "machine1", isolation: "worktree" })).rejects.toThrow(
      "worktree로 격리할 수 없습니다",
    );
    expect(connectRemoteMachine).not.toHaveBeenCalled();
  });
});

describe("native terminal file drops", () => {
  it("hands the dropped file paths to the terminal under the pointer", async () => {
    const host = new EventTarget();
    const target = { closest: (selector: string) => (selector === ".terminal-pane__host" ? host : null) };
    const dropTarget = vi.fn(() => target as unknown as Element);
    const f = fixture([], { dropTarget });
    await f.bridge.start({ cwd: "/work", token: 1 });
    const dropped: string[][] = [];
    host.addEventListener("drop", (event) => {
      const transfer = (event as Event & { dataTransfer: { types: string[]; files: File[] } }).dataTransfer;
      expect(transfer.types).toEqual(["Files"]);
      dropped.push(transfer.files.map((file) => f.bridge.pathForFile(file)));
    });
    f.drop({ type: "drop", paths: ["/Users/me/a b.txt", "/Users/me/c"], x: 10, y: 20 });
    expect(dropTarget).toHaveBeenCalledWith(10, 20);
    expect(dropped).toEqual([["/Users/me/a b.txt", "/Users/me/c"]]);
    expect(f.bridge.pathForFile(new File([], "other"))).toBe("");
  });

  it("ignores a drop outside a terminal", async () => {
    const f = fixture([], { dropTarget: () => ({ closest: () => null }) as unknown as Element });
    await f.bridge.start({ cwd: "/work", token: 1 });
    expect(() => f.drop({ type: "drop", paths: ["/a"], x: 1, y: 1 })).not.toThrow();
  });
});

describe("native terminal replay", () => {
  it("restores the modes of the part it dropped", () => {
    const replay = new ReplayBuffer(64);
    replay.push("\x1b[?1049h\x1b[?2004h");
    for (let index = 0; index < 20; index += 1) replay.push(`line ${index}\r\n`);
    const text = replay.read();
    expect(text.startsWith("\x1b[?1049h\x1b[?2004h")).toBe(true);
    expect(text.endsWith("line 19\r\n")).toBe(true);
    expect(text).not.toContain("line 0\r\n");
  });

  it("keeps no more than one piece over its limit when one long output fills it", () => {
    const replay = new ReplayBuffer(64 * 1024);
    replay.push("x".repeat(500 * 1024));
    replay.push("end\r\n");
    const kept = (replay as unknown as { chunks: string[] }).chunks.join("").length;
    expect(kept).toBeGreaterThanOrEqual(64 * 1024);
    expect(kept).toBeLessThanOrEqual(64 * 1024 + 8192);
    expect(replay.read().endsWith("xend\r\n")).toBe(true);
  });

  it("reads a long output back the same with emoji on every boundary", () => {
    const text = `a${"🙂".repeat(20_000)}\ud83d`;
    const replay = new ReplayBuffer(100_000);
    replay.push(text);
    expect(replay.read()).toBe(text);
    const chunks = (replay as unknown as { chunks: string[] }).chunks;
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks.slice(0, -1)) expect(chunk.isWellFormed()).toBe(true);
  });

  it("gives a second view the modes the agent set before a long output", async () => {
    const record: TerminalSessionRecord = { id: "terminal-s", title: "S", workspace: "/work", createdAt: AT, agentKind: "shell" };
    const f = fixture([record]);
    await f.bridge.onOutput(() => undefined);
    await f.bridge.start({ session: "terminal-s", token: 1 });
    f.native({ kind: "output", id: "terminal-s", generation: 1, data: "\x1b[?1049h", seq: 8 });
    const big = `${"x".repeat(1023)}\n`.repeat(600);
    f.native({ kind: "output", id: "terminal-s", generation: 1, data: big, seq: 8 + big.length });
    const second = await f.bridge.start({ session: "terminal-s", token: 2 });
    expect(second.replay?.startsWith("\x1b[?1049h")).toBe(true);
    expect(second.replay?.length).toBeLessThanOrEqual(512 * 1024 + 16);
  });
});

describe("native first message to a terminal agent", () => {
  it("waits for the hooked agent to reach its prompt", async () => {
    vi.useFakeTimers();
    const record: TerminalSessionRecord = { id: "terminal-h", title: "H", workspace: "/work", createdAt: AT, agentKind: "claude", agentSessionRef: "ref-1" };
    const f = fixture([record], { readiness: { pollMs: 100, timeoutMs: 10_000 } });
    const delivery = f.bridge.sendFirstMessage("terminal-h", { text: "continue", images: [], files: [] });
    await vi.advanceTimersByTimeAsync(300);
    expect(f.startRequests()).toHaveLength(1);
    expect(f.invokeNative).not.toHaveBeenCalledWith("terminal_send", expect.anything());
    f.hook("SessionStart", "terminal-h", {});
    await vi.advanceTimersByTimeAsync(100);
    await expect(delivery).resolves.toBe("prompt");
    expect(f.invokeNative).toHaveBeenCalledWith("terminal_send", { id: "terminal-h", text: "continue" });
    expect(f.invokeNative).not.toHaveBeenCalledWith("terminal_write", expect.anything());
  });
});

describe("native codex terminal sessions", () => {
  const record: TerminalSessionRecord = { id: "terminal-k", title: "K", workspace: "/work", createdAt: AT, agentKind: "codex" };

  it("starts codex with the hooks its app server trusts", async () => {
    const f = fixture([record]);

    await f.bridge.start({ session: "terminal-k", token: 1, cols: 100, rows: 30 });

    const argv = f.startRequests()[0]!.argv as string[];
    expect(argv[0]).toBe("/bin/codex");
    expect(argv.at(-1)).toContain('hooks.state={"hooks.SessionStart"={trusted_hash="sha256:x"}');
    expect(f.invokeNative).toHaveBeenCalledWith("terminal_codex_hooks", {
      binary: "/bin/codex",
      args: argv.slice(1, -2),
      cwd: "/work",
    });
  });

  it("never types a first message into a codex that is asking for trust", async () => {
    vi.useFakeTimers();
    const f = fixture([record], {
      readiness: { pollMs: 100, timeoutMs: 600_000 },
      listenHooks: async () => {
        throw new Error("no hook channel");
      },
    });
    const delivery = f.bridge.sendFirstMessage("terminal-k", { text: "continue", images: [], files: [] });
    await vi.advanceTimersByTimeAsync(300);
    f.native({
      kind: "output",
      id: "terminal-k",
      generation: 1,
      data: "Do you trust this folder?\x1b]7501;state=blocked:app=codex:kind=permission:id=startup/trust\x1b\\",
      seq: 1,
    });
    await vi.advanceTimersByTimeAsync(200);

    await expect(delivery).resolves.toEqual({
      kind: "not_executed",
      detail: "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요.",
    });
    expect(f.invokeNative).not.toHaveBeenCalledWith("terminal_send", expect.anything());
  });
});

describe("native terminal transcripts for a handoff", () => {
  const claude: TerminalSessionRecord = {
    id: "terminal-c",
    title: "C",
    workspace: "/work",
    createdAt: AT,
    agentKind: "claude",
    agentSessionRef: "ref-1",
    transcriptPath: "/Users/me/.claude/projects/-work/ref-1.jsonl",
  };
  const message = { id: "terminal-c:claude-1", kind: "message" as const, sessionId: "terminal-c", role: "user" as const, content: "hi", createdAt: "10:00" };

  it("reads the Claude Code conversation the session recorded", async () => {
    const readClaudeTranscript = vi.fn(async () => [message]);
    const f = fixture([claude], { readClaudeTranscript });
    f.findTranscript({ path: claude.transcriptPath, size: 10, identity: "1:2", text: "", consumed: 0, read: 0 });
    await expect(f.bridge.getTranscript("terminal-c")).resolves.toEqual([message]);
    expect(f.transcriptReads).toEqual([{ format: "claude", path: claude.transcriptPath, offset: 0, limit: 0 }]);
    expect(readClaudeTranscript).toHaveBeenCalledWith(claude.transcriptPath, "terminal-c");
  });

  it("finds the conversation from the Claude Code session id when no path was reported", async () => {
    const readClaudeTranscript = vi.fn(async () => [message]);
    const { transcriptPath: _omitted, ...record } = claude;
    const f = fixture([record], { readClaudeTranscript });
    f.findTranscript({ path: "/Users/me/.claude/projects/-work/ref-1.jsonl", size: 10, identity: "1:2", text: "", consumed: 0, read: 0 });
    await expect(f.bridge.getTranscript("terminal-c")).resolves.toEqual([message]);
    expect(f.transcriptReads).toEqual([{ format: "claude", claudeCwd: "/work", claudeSession: "ref-1", offset: 0, limit: 0 }]);
    expect(readClaudeTranscript).toHaveBeenCalledWith("/Users/me/.claude/projects/-work/ref-1.jsonl", "terminal-c");
  });

  it("has no conversation before Claude Code writes one", async () => {
    const readClaudeTranscript = vi.fn(async () => [message]);
    const f = fixture([claude], { readClaudeTranscript });
    f.findTranscript({ path: claude.transcriptPath, missing: true });
    await expect(f.bridge.getTranscript("terminal-c")).resolves.toEqual([]);
    expect(readClaudeTranscript).not.toHaveBeenCalled();
  });

  it("reads the Codex conversation through its own parser", async () => {
    const readClaudeTranscript = vi.fn(async () => [message]);
    const path = "/Users/me/.codex/sessions/2026/12/28/rollout-t1.jsonl";
    const codex: TerminalSessionRecord = {
      id: "terminal-k",
      title: "K",
      workspace: "/work",
      createdAt: AT,
      agentKind: "codex",
      agentSessionRef: "t1",
      transcriptPath: path,
    };
    const f = fixture([codex], { readClaudeTranscript });
    const text = `${JSON.stringify({ timestamp: AT, type: "response_item", payload: { type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text: "from codex" }] } })}\n`;
    f.findTranscript({ path, size: text.length, identity: "1:2", text, consumed: text.length, read: text.length });

    await expect(f.bridge.getTranscript("terminal-k")).resolves.toMatchObject([{ kind: "message", role: "assistant", content: "from codex" }]);
    expect(f.transcriptReads[0]).toMatchObject({ format: "codex", path });
    expect(readClaudeTranscript).not.toHaveBeenCalled();
  });

  it("says which terminal sessions it cannot read", async () => {
    const readClaudeTranscript = vi.fn(async () => [message]);
    const antigravity: TerminalSessionRecord = { id: "terminal-x", title: "X", workspace: "/work", createdAt: AT, agentKind: "antigravity" };
    const f = fixture([antigravity], { readClaudeTranscript });
    await expect(f.bridge.getTranscript("terminal-x")).rejects.toThrow("Antigravity 터미널 세션은 대화 기록을 읽을 수 없습니다.");
    await expect(f.bridge.getTranscript("terminal-none")).rejects.toThrow("Terminal session not found");
    expect(readClaudeTranscript).not.toHaveBeenCalled();
  });
});

describe("native terminal pasted images", () => {
  it("saves a pasted image through the native image store", async () => {
    const f = fixture();
    const bytes = new Uint8Array([137, 80, 78, 71]);
    await expect(f.bridge.savePastedImage("image/png", bytes.buffer)).resolves.toBe(
      "/Users/me/Library/Application Support/peacock/attachments/pasted.png",
    );
    expect(f.invokeNative).toHaveBeenCalledWith("native_save_pasted_image", { mimeType: "image/png", data: btoa("\x89PNG") });
  });

  it("refuses an image type it cannot save", async () => {
    const f = fixture();
    await expect(f.bridge.savePastedImage("image/svg+xml", new Uint8Array([1]).buffer)).rejects.toThrow(
      "Pasted image type is not supported",
    );
    expect(f.invokeNative).not.toHaveBeenCalledWith("native_save_pasted_image", expect.anything());
  });
});

describe("native terminal sessions in a worktree made elsewhere", () => {
  const worktree = { sourceWorkspace: "/repo", path: "/repo.gajae-worktrees/best-of-1", branch: "best-of/1", managed: true as const, createdBranch: true };

  it("keeps the worktree of a best-of-N attempt with its session", async () => {
    const createWorktree = vi.fn();
    const f = fixture([], { createWorktree });
    const session = await f.bridge.createSession({
      title: "Try · #1",
      workspace: worktree.path,
      agentKind: "codex",
      isolation: "workspace",
      worktree,
    });
    expect(createWorktree).not.toHaveBeenCalled();
    expect(session).toMatchObject({ workspace: worktree.path, worktree });
    expect(f.stored()[0]).toMatchObject({ workspace: worktree.path, worktree });
  });

  it("refuses a worktree that is not the session's folder or not managed", async () => {
    const f = fixture();
    await expect(
      f.bridge.createSession({ title: "T", workspace: "/repo", worktree }),
    ).rejects.toThrow("Session worktree must be the session workspace");
    await expect(
      f.bridge.createSession({ title: "T", workspace: worktree.path, worktree: { ...worktree, managed: false } as never }),
    ).rejects.toThrow("Session worktree is invalid");
    await expect(
      f.bridge.createSession({ title: "T", workspace: worktree.path, isolation: "worktree", worktree }),
    ).rejects.toThrow("A session given its worktree cannot make another one");
    expect(f.stored()).toEqual([]);
  });

  it("leaves a worktree it did not make when the session cannot be saved", async () => {
    const discardWorktree = vi.fn(async () => undefined);
    const f = fixture([], { discardWorktree, writeStore: async () => Promise.reject(new Error("disk full")) });
    await expect(f.bridge.createSession({ title: "T", workspace: worktree.path, worktree })).rejects.toThrow("disk full");
    expect(discardWorktree).not.toHaveBeenCalled();
  });

  it("refuses a worktree for a paired computer", async () => {
    const connectRemoteMachine = vi.fn();
    const f = fixture([], { connectRemoteMachine });
    await expect(
      f.bridge.createSession({ title: "R", workspace: worktree.path, machineId: "machine1", worktree }),
    ).rejects.toThrow("worktree로 격리할 수 없습니다");
    expect(connectRemoteMachine).not.toHaveBeenCalled();
  });
});

describe("native delegation terminal sessions", () => {
  it("stores the delegation and the conductor flag and keeps them across a reload", async () => {
    const f = fixture();
    const conductor = await f.bridge.createSession({ title: "Lead", workspace: "/work", agentKind: "claude", orchestrator: true });
    const worker = await f.bridge.createSession({
      title: "Read",
      workspace: "/work",
      agentKind: "codex",
      orchestrator: true,
      delegation: { access: "read" },
    });
    expect(conductor.orchestrator).toBe(true);
    expect(worker.orchestrator).toBeUndefined();
    expect(f.stored().find((record) => record.id === worker.id)).toMatchObject({ delegation: { access: "read" } });
    expect(f.stored().find((record) => record.id === worker.id)).not.toHaveProperty("orchestrator");

    const again = fixture(f.stored());
    const rows = await again.bridge.listSessions();
    expect(rows.find((row) => row.id === conductor.id)?.orchestrator).toBe(true);
    expect(again.stored()).toEqual(f.stored());
  });

  it("refuses a delegation or a conductor it cannot run", async () => {
    const f = fixture();
    await expect(
      f.bridge.createSession({ title: "S", workspace: "/work", agentKind: "shell", delegation: { access: "read" } }),
    ).rejects.toThrow();
    await expect(
      f.bridge.createSession({ title: "S", workspace: "/work", agentKind: "claude", delegation: { access: "admin" as never } }),
    ).rejects.toThrow();
    const shell = await f.bridge.createSession({ title: "S", workspace: "/work", orchestrator: true });
    expect(shell.orchestrator).toBeUndefined();
  });

  it("starts a conductor with its delegation server and forgets the config with the session", async () => {
    const f = fixture();
    const session = await f.bridge.createSession({ title: "Lead", workspace: "/work", agentKind: "claude", orchestrator: true });
    await f.bridge.start({ token: 1, session: session.id });
    expect(f.startRequests()[0]!.argv).toContain(`/data/delegate-mcp/${session.id}.json`);
    expect(f.invokeNative).toHaveBeenCalledWith("delegate_issue", { sessionId: session.id });

    await f.bridge.deleteSession(session.id);
    expect(f.invokeNative).toHaveBeenCalledWith("terminal_delegation_config", { sessionId: session.id, content: null });
  });

  it("starts a Claude read worker on its own sandbox settings and removes them with the session", async () => {
    const f = fixture();
    const session = await f.bridge.createSession({ title: "Read", workspace: "/work", agentKind: "claude", delegation: { access: "read" } });
    await f.bridge.start({ token: 1, session: session.id });
    expect(f.startRequests()[0]!.argv).toContain(`/data/agent-hooks/claude-read-${session.id}.json`);
    expect(f.startRequests()[0]!.argv).not.toContain("/hooks/claude-settings.json");
    expect(f.invokeNative).toHaveBeenCalledWith("terminal_delegation_config", {
      sessionId: session.id,
      content: null,
      readWorkspace: "/work",
    });
    await f.bridge.deleteSession(session.id);
    expect(f.invokeNative).toHaveBeenCalledWith("terminal_delegation_config", { sessionId: session.id, content: null });
  });

  it("sends only while the input counter is still the one it saw", async () => {
    const f = fixture();
    const session = await f.bridge.createSession({ title: "Lead", workspace: "/work", agentKind: "claude" });
    await expect(f.bridge.agents.sendIfUnchanged(session.id, "wake\x1b", { generation: 1, seq: 4 })).resolves.toBe(true);
    expect(f.invokeNative).toHaveBeenCalledWith("terminal_send", {
      id: session.id,
      text: "wake",
      expect: { generation: 1, seq: 4 },
    });
  });
});

describe("native trust screen of a background terminal", () => {
  const project = "/private/tmp/work/example-000000000000/projects/trust-fixturesx/claude-project";
  const wasm = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is read from its own output and answered only against the screen it was read from", async () => {
    vi.stubGlobal("fetch", async () => new Response(readFileSync(fileURLToPath(wasm)), { headers: { "Content-Type": "application/wasm" } }));
    const raw = readFileSync("src/native/__fixtures__/trust-screens/claude-2.1.358-trust.raw", "utf8");
    const bytes = new TextEncoder().encode(raw).length;
    const f = fixture();
    const session = await f.bridge.createSession({ title: "A", workspace: project, agentKind: "claude" });
    await f.bridge.agents.startInBackground(session.id);
    f.hostRows.push({ id: session.id, generation: 1, running: true, input: { seq: 0, submitSeq: 0 } });
    f.native({ kind: "output", id: session.id, generation: 1, data: raw, seq: bytes });
    const prompt = await vi.waitFor(
      async () => {
        const [row] = await f.bridge.listSessions();
        expect(row?.trustPrompt).toBeDefined();
        return row!.trustPrompt!;
      },
      { timeout: 4_000 },
    );
    expect(prompt.path).toBe(project);

    const answer = f.bridge.agents.answerTrust(session.id, prompt.id, "trust");
    await vi.waitFor(() => expect(f.invokeNative).toHaveBeenCalledWith("terminal_keys", expect.anything()));
    expect(f.invokeNative).toHaveBeenCalledWith("terminal_keys", {
      id: session.id,
      data: "\x1b[B",
      expect: { generation: 1, seq: 0, output: bytes },
    });
    const moved = "\x1b[2J\x1b[H Trust this folder?\r\n\r\n " + project + "\r\n\r\n Files here can run code without asking.\r\n\r\n   No, exit\r\n \u276f Yes, I trust this folder\r\n\r\n enter to confirm \u00b7 esc to cancel";
    const second = bytes + new TextEncoder().encode(moved).length;
    f.native({ kind: "output", id: session.id, generation: 1, data: moved, seq: second });
    await vi.waitFor(() =>
      expect(f.invokeNative).toHaveBeenCalledWith("terminal_keys", {
        id: session.id,
        data: "\r",
        expect: { generation: 1, seq: 0, output: second },
      }),
    );
    f.native({ kind: "output", id: session.id, generation: 1, data: "\x1b[2J\x1b[H ? for shortcuts", seq: second + 24 });
    await expect(answer).resolves.toBe("trusted");
    expect(f.invokeNative.mock.calls.filter(([command]) => command === "terminal_write" || command === "terminal_send")).toEqual([]);
  });
});

describe("native first message when the agent's hooks are not listening", () => {
  const wasm = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;
  const record: TerminalSessionRecord = { id: "terminal-h", title: "H", workspace: "/work", createdAt: AT, agentKind: "claude" };
  const captured = (name: string) => readFileSync(`src/native/__fixtures__/trust-screens/${name}.raw`, "utf8");

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const typing = (timeoutMs = 3_000) => {
    vi.stubGlobal("fetch", async () => new Response(readFileSync(fileURLToPath(wasm)), { headers: { "Content-Type": "application/wasm" } }));
    const f = fixture([record], {
      readiness: { timeoutMs },
      listenHooks: async () => {
        throw new Error("no hook channel");
      },
    });
    let seq = 0;
    const show = (data: string) => {
      seq += new TextEncoder().encode(data).length;
      f.native({ kind: "output", id: "terminal-h", generation: 1, data, seq });
    };
    const typed = () => f.invokeNative.mock.calls.filter(([command]) => command === "terminal_send" || command === "terminal_write");
    const send = async () => {
      const delivery = f.bridge.sendFirstMessage("terminal-h", { text: "continue", images: [], files: [] });
      await vi.waitFor(() => expect(f.startRequests()).toHaveLength(1));
      return delivery;
    };
    const answerSendWith = (answer: () => unknown) => {
      const usual = f.invokeNative.getMockImplementation()!;
      f.invokeNative.mockImplementation(async (command, args) => (command === "terminal_send" ? (answer() as never) : usual(command, args)));
    };
    const start = async (output: string) => {
      const delivery = f.bridge.sendFirstMessage("terminal-h", { text: "continue", images: [], files: [] });
      await vi.waitFor(() => expect(f.startRequests()).toHaveLength(1));
      show(output);
      return { delivery };
    };
    return { f, show, typed, send, start, answerSendWith };
  };
  const firstMessageOnto = async (output: string, timeoutMs?: number) => {
    const t = typing(timeoutMs);
    const result = await (await t.start(output)).delivery;
    return { result, typed: t.typed() };
  };
  const screenOf = (...lines: string[]) => `\x1b[2J\x1b[H${lines.join("\r\n")}`;
  const RULE = "─".repeat(60);
  const READY = screenOf(" Welcome back", "", RULE, " \u276f ", RULE, "  ? for shortcuts");
  const QUESTION = screenOf(
    " Do you trust the files in this workspace?",
    "",
    " \u276f Yes, go on",
    "   No, leave",
    "",
    " Enter to confirm · Esc to cancel",
  );
  const TRUST_FIRST = { kind: "not_executed", detail: "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요." };

  it.each([
    ["the conversation speaks of trusting files", screenOf(" ● Only continue if you trust the files.", "", RULE, " \u276f Try a task", RULE, "  ? for shortcuts")],
    ["a hint says how to send", screenOf(" Welcome back", "", RULE, " \u276f ", RULE, "  press enter to send · enter to queue, ctrl+o to select")],
  ])("types the message when %s", async (_why, output) => {
    const { result, typed } = await firstMessageOnto(output);
    expect(result).toBe("prompt");
    expect(typed).toHaveLength(1);
  });

  it("types nothing onto an unknown question about trust that has choices", async () => {
    const { result, typed } = await firstMessageOnto(QUESTION);
    expect(result).toEqual(TRUST_FIRST);
    expect(typed).toEqual([]);
  });

  it("waits within the limit for something to be drawn", async () => {
    const t = typing(5_000);
    const { delivery } = await t.start("\x1b[?2004h\x1b[2J");
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(t.typed()).toEqual([]);
    t.show(READY);
    await expect(delivery).resolves.toBe("prompt");
    expect(t.typed()).toHaveLength(1);
  });

  it.each([
    ["a question appears", QUESTION, TRUST_FIRST, 0],
    ["something harmless is drawn", "\r\n ", "prompt", 1],
  ])("looks again when %s while the screen is being read", async (_why, later, expected, sends) => {
    const t = typing(5_000);
    const { delivery } = await t.start(READY);
    const shownAt = Date.now();
    rendering.after = () => {
      if (Date.now() - shownAt < 390) return;
      rendering.after = undefined;
      t.show(later);
    };
    await expect(delivery).resolves.toEqual(expected);
    expect(rendering.after).toBeUndefined();
    expect(t.typed()).toHaveLength(sends);
  });

  it("looks again when the host says someone typed in between", async () => {
    const t = typing(5_000);
    let answers = 0;
    t.answerSendWith(() => ({ sent: (answers += 1) > 1 }));
    t.f.hostRows.push({ id: "terminal-h", generation: 1, running: true, input: { seq: 3, submitSeq: 0 } });
    const { delivery } = await t.start(READY);
    await expect(delivery).resolves.toBe("prompt");
    const output = new TextEncoder().encode(READY).length;
    const expected = ["terminal_send", { id: "terminal-h", text: "continue", expect: { generation: 1, seq: 3, output } }];
    expect(t.typed()).toEqual([expected, expected]);
  });

  it("says it cannot tell when typing fails", async () => {
    const t = typing();
    t.answerSendWith(() => {
      throw new Error("broken pipe");
    });
    const { delivery } = await t.start(READY);
    await expect(delivery).resolves.toEqual({ kind: "not_executed", detail: "broken pipe", uncertain: true });
    expect(t.typed()).toHaveLength(1);
  });

  it.each(["claude-2.1.358-trust", "claude-2.1.358-repository-worktree", "claude-2.1.358-trust-wrapped"])(
    "types nothing onto the trust screen %s",
    async (name) => {
      const { result, typed } = await firstMessageOnto(captured(name));
      expect(result).toEqual({ kind: "not_executed", detail: "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요." });
      expect(typed).toEqual([]);
    },
  );

  it("types nothing onto another startup question", async () => {
    const { result, typed } = await firstMessageOnto(captured("claude-2.1.358-onboarding"));
    expect(result).toEqual({ kind: "not_executed", detail: "터미널에서 확인 창에 먼저 답해 주세요." });
    expect(typed).toEqual([]);
  });

  it.each([
    ["nothing is drawn yet", "\x1b[?2004h\x1b[2J"],
    ["an unknown screen speaks of trust", "\x1b[2J\x1b[H Do you trust this folder before going on?"],
  ])("types nothing when %s", async (_why, output) => {
    const { result, typed } = await firstMessageOnto(output, 1_500);
    expect(result).toMatchObject({ kind: "not_executed" });
    expect(typed).toEqual([]);
  });

  it("types the message onto a screen that asks nothing", async () => {
    const { result, typed } = await firstMessageOnto("\x1b[2J\x1b[H Welcome back\r\n\r\n \u276f \r\n  ? for shortcuts");
    expect(result).toBe("prompt");
    expect(typed).toEqual([["terminal_send", { id: "terminal-h", text: "continue" }]]);
  });
});

describe("native trust screen of a delegated worktree", () => {
  const pad = "/private/tmp/example-00/s/000000000000/scratchpad/rvw-trust";
  const wasm = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("asks git for the repository and offers that to the phone", async () => {
    vi.stubGlobal("fetch", async () => new Response(readFileSync(fileURLToPath(wasm)), { headers: { "Content-Type": "application/wasm" } }));
    repoRun.mockResolvedValue({ code: 0, stdout: `${pad}/repo/.git\n`, stderr: "" });
    const raw = readFileSync("src/native/__fixtures__/trust-screens/claude-2.1.358-repository-worktree.raw", "utf8");
    const f = fixture();
    const session = await f.bridge.createSession({ title: "A", workspace: `${pad}/wt`, agentKind: "claude" });
    await f.bridge.agents.startInBackground(session.id);
    f.hostRows.push({ id: session.id, generation: 1, running: true, input: { seq: 0, submitSeq: 0 } });
    f.native({ kind: "output", id: session.id, generation: 1, data: raw, seq: new TextEncoder().encode(raw).length });
    await vi.waitFor(
      async () => {
        const [row] = await f.bridge.listSessions();
        expect(row?.trustPrompt).toMatchObject({ path: `${pad}/repo`, repository: true, workspace: `${pad}/wt` });
      },
      { timeout: 4_000 },
    );
    expect(repoRun).toHaveBeenCalledWith("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], `${pad}/wt`);
    repoRun.mockReset();
  });
});

describe("native trust screen and the home folder", () => {
  const project = "/private/tmp/work/example-000000000000/projects/trust-fixturesx/claude-project";
  const wasm = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["the folder holds home", { coversHome: true }],
    ["the Mac cannot say where home is", {}],
  ])("asks the Mac about the folder and makes no card when %s", async (_why, found) => {
    vi.stubGlobal("fetch", async () => new Response(readFileSync(fileURLToPath(wasm)), { headers: { "Content-Type": "application/wasm" } }));
    const raw = readFileSync("src/native/__fixtures__/trust-screens/claude-2.1.358-trust.raw", "utf8");
    const f = fixture();
    f.inspectAs(found);
    const session = await f.bridge.createSession({ title: "A", workspace: project, agentKind: "claude" });
    await f.bridge.agents.startInBackground(session.id);
    f.hostRows.push({ id: session.id, generation: 1, running: true, input: { seq: 0, submitSeq: 0 } });
    f.native({ kind: "output", id: session.id, generation: 1, data: raw, seq: new TextEncoder().encode(raw).length });
    await vi.waitFor(
      async () => {
        const [row] = await f.bridge.listSessions();
        expect(row?.terminalStartup).toBe("needs-answer");
      },
      { timeout: 4_000 },
    );
    const [row] = await f.bridge.listSessions();
    expect(row).not.toHaveProperty("trustPrompt");
    expect(f.invokeNative).toHaveBeenCalledWith("native_inspect_workspace", { workspace: project });
  });
});

describe("native terminal sessions reattached after a restart", () => {
  const wasm = new URL("../doriterm/ghostty-wasm/wasm/ghostty-vt.wasm", import.meta.url).href;
  const record: TerminalSessionRecord = { id: "terminal-r", title: "R", workspace: "/work", createdAt: AT, agentKind: "claude", agentSessionRef: "ref-1" };
  const row = { id: record.id, running: true, generation: 1, cols: 100, rows: 30, argv: ["/bin/claude", "--settings", "/hooks/claude-settings.json"] };
  const asking = " Bash command\r\n\r\n Do you want to proceed?\r\n \u276f 1. Yes\r\n   2. No\r\n\r\n Tab to amend \u00b7 Esc to cancel";

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("hears a terminal exit without any terminal view open", async () => {
    const f = fixture([{ ...record, agentStatus: "idle" }]);
    f.hostRows.push(row);
    await f.bridge.listSessions();
    await f.bridge.agents.start();
    f.hook("UserPromptSubmit", record.id);
    f.native({ kind: "exit", id: record.id, generation: 1, exitCode: 0 });
    const [session] = await f.bridge.listSessions();
    expect(session?.status).toBe("idle");
  });

  it("attaches to read the screen and holds chat back while a permission prompt is up", async () => {
    vi.stubGlobal("fetch", async () => new Response(readFileSync(fileURLToPath(wasm)), { headers: { "Content-Type": "application/wasm" } }));
    const f = fixture([{ ...record, agentStatus: "waiting" }]);
    const answer = f.invokeNative.getMockImplementation()!;
    f.invokeNative.mockImplementation(async (command, args) =>
      command === "terminal_start"
        ? { id: record.id, cwd: record.workspace, generation: 1, attached: true, replay: asking, replaySeq: asking.length, argv: row.argv }
        : answer(command, args),
    );
    f.hostRows.push(row);
    await f.bridge.listSessions();
    await vi.waitFor(
      async () => {
        const [session] = await f.bridge.listSessions();
        expect(session).toMatchObject({ status: "waiting", terminalStartup: "needs-answer" });
      },
      { timeout: 4_000 },
    );
    expect(f.startRequests()).toMatchObject([{ id: record.id, cols: 100, rows: 30, persistent: true }]);
    await expect(f.bridge.agents.sendMessage(record.id, { text: "from the phone", images: [], files: [] })).resolves.toMatchObject({
      kind: "not_executed",
    });
    expect(f.invokeNative.mock.calls.filter(([command]) => command === "terminal_send" || command === "terminal_write" || command === "terminal_keys")).toEqual([]);
  });
});
