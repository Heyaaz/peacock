import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentSession, CreateSessionInput } from "../../shared/agent-contract";
import type { AgentAvailability } from "../../shared/terminal-ipc";
import type { TauriGjcBridge } from "./tauri-gjc-bridge";
import { createTauriParallelBridge, type ParallelTerminalHost } from "./tauri-parallel-bridge";

const T0 = Date.parse("2026-12-15T00:00:00.000Z");
const GROUP_ID = "11111111-2222-4333-8444-555555555555";

interface NativeCall {
  command: string;
  argv: string[];
}

function fakeNative(options: { worktreeList?: string } = {}) {
  const calls: NativeCall[] = [];
  const state = { branchesExist: false };
  const invokeNative = (async (command: string, args?: Record<string, unknown>) => {
    const argv = (args?.args ?? []) as string[];
    calls.push({ command, argv });
    if (command !== "native_repo_run") throw new Error("unexpected command " + command);
    if (argv[0] === "rev-parse" && argv[1] === "--show-toplevel")
      return { stdout: "/tmp/workspace\n", stderr: "", code: 0 };
    if (argv[0] === "show-ref") return { stdout: "", stderr: "", code: state.branchesExist ? 0 : 1 };
    if (argv[0] === "worktree" && argv[1] === "list")
      return { stdout: options.worktreeList ?? "", stderr: "", code: 0 };
    return { stdout: "", stderr: "", code: 0 };
  }) as never;
  return { calls, invokeNative, state };
}

function chatSession(input: CreateSessionInput, id: string): AgentSession {
  const path = "/tmp/workspace.gajae-worktrees/" + id;
  return {
    id,
    title: input.title ?? "Parallel",
    workspace: input.isolation === "worktree" ? path : input.workspace,
    runtime: "omp-rpc",
    status: "idle",
    updatedAt: "now",
    updatedAtMs: 1,
    ...(input.isolation === "worktree"
      ? {
          worktree: {
            sourceWorkspace: "/tmp/workspace",
            path,
            branch: input.worktreeBranch ?? "",
            managed: true as const,
          },
        }
      : {}),
  } as AgentSession;
}

function fakeBridge(options: { failCreate?: boolean; delivery?: unknown } = {}) {
  const created: CreateSessionInput[] = [];
  const sent: { sessionId: string; text: string }[] = [];
  const sessions: AgentSession[] = [];
  const listeners: ((event: AgentEvent) => void)[] = [];
  const hidden: string[] = [];
  let next = 0;
  const bridge = {
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return () => undefined;
    },
    async listSessions() {
      return sessions;
    },
    async createSession(input: CreateSessionInput) {
      created.push(input);
      if (options.failCreate) throw new Error("must not create a session");
      const session = chatSession(input, "parallel-session-" + (next += 1));
      sessions.push(session);
      return session;
    },
    async sendMessage(sessionId: string, message: { text: string }) {
      sent.push({ sessionId, text: message.text });
      return options.delivery ?? "prompt";
    },
    async hideSession(sessionId: string) {
      hidden.push(sessionId);
    },
  } as unknown as TauriGjcBridge;
  return { bridge, created, sent, sessions, listeners, hidden };
}

function parallelWith(
  bridge: TauriGjcBridge,
  extra: Partial<Parameters<typeof createTauriParallelBridge>[0]> = {},
) {
  const store = new Map<string, string>();
  return createTauriParallelBridge({
    bridge,
    readStore: async (name) => store.get(name) ?? null,
    writeStore: async (name, content) => {
      store.set(name, content);
    },
    now: () => T0,
    newId: () => GROUP_ID,
    confirm: () => true,
    notify: () => undefined,
    ...extra,
  });
}

describe("createTauriParallelBridge", () => {
  it("creates each GJC attempt through a managed worktree session and adopts one", async () => {
    const { bridge, created, sent } = fakeBridge();
    const native = fakeNative();
    const parallel = parallelWith(bridge, { invokeNative: native.invokeNative });
    await parallel.list();
    const group = await parallel.start({
      title: "Try two models",
      workspace: "/tmp/workspace",
      prompt: "Do the thing",
      presets: ["default", "codex-pro"],
    });
    expect(group.attempts.map((attempt) => attempt.branch)).toEqual([
      "peacock/best-of-11111111-1",
      "peacock/best-of-11111111-2",
    ]);
    expect(group.workspace).toBe("/tmp/workspace");
    await parallel.idle?.();
    const started = await parallel.list();
    expect(started[0]?.state.kind).toBe("running");
    expect(started[0]?.attempts.map((attempt) => attempt.state)).toEqual([
      { kind: "started", sessionId: "parallel-session-1", worktreePath: "/tmp/workspace.gajae-worktrees/parallel-session-1" },
      { kind: "started", sessionId: "parallel-session-2", worktreePath: "/tmp/workspace.gajae-worktrees/parallel-session-2" },
    ]);
    expect(created).toEqual([
      expect.objectContaining({
        runtime: "gjc",
        agentKind: "gjc",
        isolation: "worktree",
        worktreeBranch: "peacock/best-of-11111111-1",
        workspace: "/tmp/workspace",
      }),
      expect.objectContaining({
        runtime: "gjc",
        agentKind: "gjc",
        isolation: "worktree",
        worktreeBranch: "peacock/best-of-11111111-2",
        modelPreset: "codex-pro",
      }),
    ]);
    expect(created[0]).not.toHaveProperty("modelPreset");
    expect(sent.map((entry) => entry.text)).toEqual(["Do the thing", "Do the thing"]);
    expect(native.calls.some((call) => call.argv[0] === "worktree" && call.argv[1] === "add")).toBe(false);
    const adopted = await parallel.adopt(group.id, "1");
    expect(adopted.state).toMatchObject({ kind: "adopted", attemptId: "1" });
  });

  it("passes launch options and the per-attempt model to an omp run", async () => {
    const { bridge, created } = fakeBridge();
    const parallel = parallelWith(bridge, { invokeNative: fakeNative().invokeNative });
    await parallel.start({
      title: "omp",
      workspace: "/tmp/workspace",
      prompt: "go",
      presets: ["default", "anthropic/claude-sonnet"],
      agentKind: "omp",
      launch: { permissionMode: "write" },
    });
    await parallel.idle?.();
    expect(created).toEqual([
      expect.objectContaining({ agentKind: "omp", launch: { permissionMode: "write" } }),
      expect.objectContaining({
        agentKind: "omp",
        launch: { permissionMode: "write", model: "anthropic/claude-sonnet" },
      }),
    ]);
  });

  it("rejects launch options the way the Electron handler does", async () => {
    const { bridge } = fakeBridge();
    const parallel = parallelWith(bridge, { invokeNative: fakeNative().invokeNative });
    const base = { title: "x", workspace: "/tmp/workspace", prompt: "go", presets: ["default", "fast"] };
    await expect(parallel.start({ ...base, launch: { permissionMode: "write" } })).rejects.toThrow(
      "A GJC parallel run takes model presets, not launch options",
    );
    await expect(
      parallel.start({ ...base, agentKind: "omp", launch: { model: "a/b" } as never }),
    ).rejects.toThrow("Parallel run launch options are invalid");
    await expect(
      parallel.start({ ...base, agentKind: "omp", launch: { permissionMode: "nope" } }),
    ).rejects.toThrow("permissionMode");
    await expect(parallel.start({ ...base, agentKind: "bogus" as never })).rejects.toThrow(
      "Parallel run agent is invalid",
    );
  });

  it("fails an attempt whose prompt was not delivered", async () => {
    const { bridge } = fakeBridge({ delivery: { kind: "not_executed", detail: "omp is busy" } });
    const parallel = parallelWith(bridge, { invokeNative: fakeNative().invokeNative });
    await parallel.start({
      title: "undelivered",
      workspace: "/tmp/workspace",
      prompt: "go",
      presets: ["default", "fast"],
    });
    await parallel.idle?.();
    const [group] = await parallel.list();
    expect(group?.attempts.map((attempt) => attempt.state)).toEqual([
      expect.objectContaining({ kind: "failed", reason: "omp is busy" }),
      expect.objectContaining({ kind: "failed", reason: "omp is busy" }),
    ]);
  });

  it("keeps worktrees when the cleanup confirmation is declined", async () => {
    const { bridge } = fakeBridge();
    const native = fakeNative();
    const asked: string[] = [];
    const parallel = parallelWith(bridge, {
      invokeNative: native.invokeNative,
      confirm: async (message: string) => {
        asked.push(message);
        return false;
      },
    });
    const group = await parallel.start({
      title: "Decline",
      workspace: "/tmp/workspace",
      prompt: "x",
      presets: ["default", "fast"],
    });
    await parallel.idle?.();
    await parallel.adopt(group.id, "1");
    await expect(parallel.cleanup(group.id)).rejects.toThrow("cleanup cancelled");
    expect(asked).toHaveLength(1);
    const argvs = native.calls.map((call) => call.argv);
    expect(argvs.filter((argv) => argv[0] === "worktree" && argv[1] === "remove")).toEqual([]);
    expect(argvs.filter((argv) => argv[0] === "branch" && argv[1] === "-D")).toEqual([]);
  });

  it("does not delete worktrees or branches when session creation fails", async () => {
    const { bridge } = fakeBridge({ failCreate: true });
    const native = fakeNative();
    const parallel = parallelWith(bridge, { invokeNative: native.invokeNative });
    const group = await parallel.start({
      title: "Failure",
      workspace: "/tmp/workspace",
      prompt: "x",
      presets: ["default", "fast"],
    });
    await parallel.idle?.();
    const argvs = native.calls.map((call) => call.argv);
    expect(argvs.filter((argv) => argv[0] === "worktree" && argv[1] === "remove")).toEqual([]);
    expect(argvs.filter((argv) => argv[0] === "branch" && argv[1] === "-D")).toEqual([]);
    const stored = (await parallel.list()).find((item) => item.id === group.id);
    expect(stored?.state.kind).toBe("comparing");
    expect(stored?.attempts.every((attempt) => attempt.state.kind === "failed")).toBe(true);
  });

  describe("terminal agents", () => {
    const installed = (id: AgentAvailability["id"], isInstalled: boolean): AgentAvailability => ({
      id,
      name: id,
      installed: isInstalled,
      ...(isInstalled ? {} : { reason: "설치되어 있지 않습니다" }),
    });

    function terminalHost(agents: AgentAvailability[], failCreate = false) {
      const createdInputs: unknown[] = [];
      const firstMessages: { sessionId: string; text: string }[] = [];
      const deleted: string[] = [];
      const listeners: ((event: AgentEvent) => void)[] = [];
      const emit = (sessionId: string, status: AgentSession["status"]): void => {
        const session = { id: sessionId, status } as AgentSession;
        for (const listener of listeners) listener({ type: "session.updated", session });
      };
      const host: ParallelTerminalHost = {
        agents: {
          onEvent: (listener) => {
            listeners.push(listener);
            return () => undefined;
          },
        },
        listAgents: async () => agents,
        deleteSession: async (sessionId) => {
          deleted.push(sessionId);
        },
        createSession: async (input) => {
          createdInputs.push(input);
          if (failCreate) throw new Error("pty failed");
          return {
            id: "terminal-" + createdInputs.length,
            title: input.title,
            workspace: input.workspace,
          } as AgentSession;
        },
        sendFirstMessage: async (sessionId, message) => {
          firstMessages.push({ sessionId, text: message.text });
          return "prompt";
        },
      };
      return { host, createdInputs, firstMessages, deleted, emit };
    }

    function fakeWorktree() {
      const requests: unknown[] = [];
      const createWorktree = (async (request: { suffix: string; branch?: string }) => {
        requests.push(request);
        return {
          worktree: {
            sourceWorkspace: "/tmp/workspace",
            path: "/tmp/workspace.gajae-worktrees/" + request.suffix,
            branch: request.branch ?? "",
            managed: true as const,
          },
          branchExisted: false,
        };
      }) as never;
      return { requests, createWorktree };
    }

    it("reports which agents can run in parallel", async () => {
      const { bridge } = fakeBridge();
      const withoutHost = parallelWith(bridge);
      const plain = await withoutHost.agents();
      expect(plain.find((agent) => agent.id === "gjc")).toMatchObject({ supported: true });
      expect(plain.find((agent) => agent.id === "omp")).toMatchObject({ supported: true });
      expect(plain.find((agent) => agent.id === "claude")).toMatchObject({
        supported: false,
        reason: "이 Mac에서 터미널 에이전트를 실행할 수 없습니다",
      });
      const { host } = terminalHost([installed("claude", true), installed("omp", false), installed("codex", true)]);
      const withHost = await parallelWith(bridge, { terminal: host }).agents();
      expect(withHost.find((agent) => agent.id === "claude")).toMatchObject({ supported: true });
      expect(withHost.find((agent) => agent.id === "omp")).toMatchObject({
        supported: false,
        reason: "설치되어 있지 않습니다",
      });
      expect(withHost.find((agent) => agent.id === "codex")?.supported).toBe(false);
    });

    it("starts a Claude attempt in a managed worktree and sends the first message", async () => {
      const { bridge, created } = fakeBridge();
      const { host, createdInputs, firstMessages } = terminalHost([installed("claude", true)]);
      const worktree = fakeWorktree();
      const parallel = parallelWith(bridge, {
        terminal: host,
        createWorktree: worktree.createWorktree,
        invokeNative: fakeNative().invokeNative,
      });
      await parallel.start({
        title: "Claude",
        workspace: "/tmp/workspace",
        prompt: "refactor",
        presets: ["default", "opus"],
        agentKind: "claude",
        launch: { effort: "high" },
      });
      await parallel.idle?.();
      expect(created).toEqual([]);
      expect(worktree.requests).toEqual([
        { workspace: "/tmp/workspace", branch: "peacock/best-of-11111111-1", suffix: "best-of-11111111-1" },
        { workspace: "/tmp/workspace", branch: "peacock/best-of-11111111-2", suffix: "best-of-11111111-2" },
      ]);
      expect(createdInputs).toEqual([
        expect.objectContaining({
          agentKind: "claude",
          isolation: "workspace",
          workspace: "/tmp/workspace.gajae-worktrees/best-of-11111111-1",
          launch: { effort: "high" },
          worktree: {
            sourceWorkspace: "/tmp/workspace",
            path: "/tmp/workspace.gajae-worktrees/best-of-11111111-1",
            branch: "peacock/best-of-11111111-1",
            managed: true,
          },
        }),
        expect.objectContaining({
          workspace: "/tmp/workspace.gajae-worktrees/best-of-11111111-2",
          launch: { effort: "high", model: "opus" },
          worktree: {
            sourceWorkspace: "/tmp/workspace",
            path: "/tmp/workspace.gajae-worktrees/best-of-11111111-2",
            branch: "peacock/best-of-11111111-2",
            managed: true,
          },
        }),
      ]);
      expect(firstMessages.map((entry) => entry.text)).toEqual(["refactor", "refactor"]);
      const [group] = await parallel.list();
      expect(group?.agentKind).toBe("claude");
      expect(group?.attempts.every((attempt) => attempt.state.kind === "started")).toBe(true);
    });

    it("removes the worktree it made when the terminal session cannot start", async () => {
      const { bridge } = fakeBridge();
      const { host } = terminalHost([installed("claude", true)], true);
      const worktree = fakeWorktree();
      const native = fakeNative({
        worktreeList: [
          "worktree /tmp/workspace.gajae-worktrees/best-of-11111111-1",
          "branch refs/heads/peacock/best-of-11111111-1",
          "",
          "worktree /tmp/workspace.gajae-worktrees/best-of-11111111-2",
          "branch refs/heads/peacock/best-of-11111111-2",
          "",
        ].join("\n"),
      });
      const parallel = parallelWith(bridge, {
        terminal: host,
        createWorktree: worktree.createWorktree,
        invokeNative: native.invokeNative,
      });
      await parallel.start({
        title: "Claude",
        workspace: "/tmp/workspace",
        prompt: "x",
        presets: ["default", "opus"],
        agentKind: "claude",
      });
      await parallel.idle?.();
      const argvs = native.calls.map((call) => call.argv);
      expect(argvs.filter((argv) => argv[0] === "worktree" && argv[1] === "remove")).toEqual([
        ["worktree", "remove", "--force", "/tmp/workspace.gajae-worktrees/best-of-11111111-1"],
        ["worktree", "remove", "--force", "/tmp/workspace.gajae-worktrees/best-of-11111111-2"],
      ]);
      const [group] = await parallel.list();
      expect(group?.attempts.map((attempt) => attempt.state)).toEqual([
        expect.objectContaining({ kind: "failed", reason: "pty failed" }),
        expect.objectContaining({ kind: "failed", reason: "pty failed" }),
      ]);
    });

    const attemptWorktrees = [
      "worktree /tmp/workspace.gajae-worktrees/best-of-11111111-1",
      "branch refs/heads/peacock/best-of-11111111-1",
      "",
      "worktree /tmp/workspace.gajae-worktrees/best-of-11111111-2",
      "branch refs/heads/peacock/best-of-11111111-2",
      "",
    ].join("\n");

    async function startedClaudeGroup(host: ParallelTerminalHost, bridge: TauriGjcBridge) {
      const native = fakeNative({ worktreeList: attemptWorktrees });
      const parallel = parallelWith(bridge, {
        terminal: host,
        createWorktree: fakeWorktree().createWorktree,
        invokeNative: native.invokeNative,
      });
      const group = await parallel.start({
        title: "Claude",
        workspace: "/tmp/workspace",
        prompt: "refactor",
        presets: ["default", "opus"],
        agentKind: "claude",
      });
      await parallel.idle?.();
      native.state.branchesExist = true;
      return { parallel, native, group };
    }

    it("settles a terminal run from the events the terminal host reports", async () => {
      const { bridge } = fakeBridge();
      const { host, emit } = terminalHost([installed("claude", true)]);
      const { parallel, group } = await startedClaudeGroup(host, bridge);
      expect((await parallel.list())[0]?.state.kind).toBe("running");
      emit("terminal-1", "running");
      emit("terminal-2", "running");
      emit("terminal-1", "idle");
      expect((await parallel.list())[0]?.state.kind).toBe("running");
      emit("terminal-2", "idle");
      expect((await parallel.list()).find((item) => item.id === group.id)?.state.kind).toBe("comparing");
    });

    it("removes terminal attempt sessions through the terminal host, not the GJC bridge", async () => {
      const { bridge, hidden } = fakeBridge();
      const { host, deleted, emit } = terminalHost([installed("claude", true)]);
      const { parallel, native, group } = await startedClaudeGroup(host, bridge);
      emit("terminal-1", "running");
      emit("terminal-2", "running");
      emit("terminal-1", "idle");
      emit("terminal-2", "idle");
      await parallel.adopt(group.id, "1");
      const cleaned = await parallel.cleanup(group.id);
      expect(deleted).toEqual(["terminal-2"]);
      expect(hidden).toEqual([]);
      expect(cleaned.attempts.map((attempt) => attempt.state.kind)).toEqual(["started", "removed"]);
      const argvs = native.calls.map((call) => call.argv);
      expect(argvs.filter((argv) => argv[0] === "worktree" && argv[1] === "remove")).toEqual([
        ["worktree", "remove", "/tmp/workspace.gajae-worktrees/best-of-11111111-2"],
      ]);
      expect(argvs.filter((argv) => argv[0] === "branch" && argv[1] === "-D")).toEqual([
        ["branch", "-D", "peacock/best-of-11111111-2"],
      ]);
    });

    it("refuses to clean up a terminal attempt that is still running", async () => {
      const { bridge } = fakeBridge();
      const { host, deleted, emit } = terminalHost([installed("claude", true)]);
      const { parallel, native, group } = await startedClaudeGroup(host, bridge);
      emit("terminal-1", "running");
      emit("terminal-2", "running");
      await parallel.discard(group.id);
      await expect(parallel.cleanup(group.id)).rejects.toThrow("아직 실행 중입니다");
      expect(deleted).toEqual([]);
      expect(native.calls.some((call) => call.argv[0] === "worktree" && call.argv[1] === "remove")).toBe(false);
    });

    it("keeps removing GJC attempt sessions through the GJC bridge", async () => {
      const { bridge, hidden } = fakeBridge();
      const { host, deleted } = terminalHost([installed("claude", true)]);
      const native = fakeNative({
        worktreeList: [
          "worktree /tmp/workspace.gajae-worktrees/parallel-session-2",
          "branch refs/heads/peacock/best-of-11111111-2",
          "",
        ].join("\n"),
      });
      const parallel = parallelWith(bridge, { terminal: host, invokeNative: native.invokeNative });
      const group = await parallel.start({
        title: "Chat",
        workspace: "/tmp/workspace",
        prompt: "x",
        presets: ["default", "fast"],
      });
      await parallel.idle?.();
      native.state.branchesExist = true;
      await parallel.adopt(group.id, "1");
      await parallel.cleanup(group.id);
      expect(hidden).toEqual(["parallel-session-2"]);
      expect(deleted).toEqual([]);
    });

    it("stops before deleting anything when a terminal attempt cannot be removed without a host", async () => {
      const { bridge, hidden } = fakeBridge();
      const { host } = terminalHost([installed("claude", true)]);
      const { parallel, native, group } = await startedClaudeGroup(host, bridge);
      await parallel.adopt(group.id, "1");
      const saved = JSON.stringify({ groups: await parallel.list() });
      const hostless = parallelWith(bridge, {
        invokeNative: native.invokeNative,
        readStore: async () => saved,
      });
      await expect(hostless.cleanup(group.id)).rejects.toThrow("이 Mac에서 터미널 에이전트를 실행할 수 없습니다");
      expect(hidden).toEqual([]);
      expect(native.calls.some((call) => call.argv[0] === "worktree" && call.argv[1] === "remove")).toBe(false);
      expect(native.calls.some((call) => call.argv[0] === "branch" && call.argv[1] === "-D")).toBe(false);
    });

    it("restores terminal attempt sessions listed by the terminal host", async () => {
      const { bridge } = fakeBridge();
      const { host, emit } = terminalHost([installed("claude", true)]);
      const { parallel, group } = await startedClaudeGroup(host, bridge);
      emit("terminal-1", "idle");
      emit("terminal-2", "idle");
      const saved = JSON.stringify({ groups: [(await parallel.list())[0]!] });
      const restored = parallelWith(bridge, {
        terminal: {
          ...host,
          listSessions: async () => [
            { id: "terminal-1", status: "running" } as AgentSession,
            { id: "terminal-2", status: "idle" } as AgentSession,
          ],
        },
        readStore: async () => saved,
        invokeNative: fakeNative({ worktreeList: attemptWorktrees }).invokeNative,
      });
      await restored.list();
      await restored.discard(group.id);
      await expect(restored.cleanup(group.id)).rejects.toThrow("아직 실행 중입니다");
    });

    it("settles restored terminal attempts that already finished", async () => {
      const { bridge } = fakeBridge();
      const { host, emit } = terminalHost([installed("claude", true)]);
      const { parallel, group } = await startedClaudeGroup(host, bridge);
      emit("terminal-1", "idle");
      emit("terminal-2", "idle");
      const saved = JSON.stringify({ groups: [(await parallel.list())[0]!] });
      const restored = parallelWith(bridge, {
        terminal: {
          ...host,
          listSessions: async () => [
            { id: "terminal-1", status: "idle" } as AgentSession,
            { id: "terminal-2", status: "failed" } as AgentSession,
          ],
        },
        readStore: async () => saved,
        invokeNative: fakeNative({ worktreeList: attemptWorktrees }).invokeNative,
      });
      const [restoredGroup] = await restored.list();
      expect(restoredGroup?.id).toBe(group.id);
      expect(restoredGroup?.state.kind).toBe("comparing");
    });

    it("leaves draft when sending fails synchronously so cleanup can proceed", async () => {
      const { bridge } = fakeBridge();
      const { host, deleted } = terminalHost([installed("claude", true)]);
      const failing: ParallelTerminalHost = {
        ...host,
        sendFirstMessage: () => {
          throw new Error("sync boom");
        },
      };
      const native = fakeNative({ worktreeList: attemptWorktrees });
      const parallel = parallelWith(bridge, {
        terminal: failing,
        createWorktree: fakeWorktree().createWorktree,
        invokeNative: native.invokeNative,
      });
      const group = await parallel.start({
        title: "Claude",
        workspace: "/tmp/workspace",
        prompt: "refactor",
        presets: ["default", "opus"],
        agentKind: "claude",
      });
      await parallel.idle?.();
      native.state.branchesExist = true;
      const [stored] = await parallel.list();
      expect(stored?.state.kind).toBe("comparing");
      expect(stored?.attempts.map((attempt) => attempt.state)).toEqual([
        expect.objectContaining({ kind: "failed", reason: "sync boom" }),
        expect.objectContaining({ kind: "failed", reason: "sync boom" }),
      ]);
      await parallel.discard(group.id);
      const cleaned = await parallel.cleanup(group.id);
      expect(cleaned.attempts.map((attempt) => attempt.state.kind)).toEqual(["removed", "removed"]);
      expect(deleted).toEqual(["terminal-1", "terminal-2"]);
      const argvs = native.calls.map((call) => call.argv);
      expect(argvs.filter((argv) => argv[0] === "branch" && argv[1] === "-D")).toEqual([
        ["branch", "-D", "peacock/best-of-11111111-1"],
        ["branch", "-D", "peacock/best-of-11111111-2"],
      ]);
    });

    it("removes leftover branches of failed attempts that recorded no worktree", async () => {
      const { bridge } = fakeBridge();
      const native = fakeNative({ worktreeList: "" });
      native.state.branchesExist = true;
      const saved = JSON.stringify({
        groups: [
          {
            id: GROUP_ID,
            title: "Failed",
            prompt: "x",
            workspace: "/tmp/workspace",
            createdAt: T0,
            attempts: [
              {
                id: "1",
                preset: "default",
                branch: "peacock/best-of-11111111-1",
                state: { kind: "failed", reason: "boom" },
              },
              {
                id: "2",
                preset: "fast",
                branch: "peacock/best-of-11111111-2",
                state: { kind: "failed", reason: "boom" },
              },
            ],
            state: { kind: "discarded" },
          },
        ],
      });
      const parallel = parallelWith(bridge, {
        invokeNative: native.invokeNative,
        readStore: async () => saved,
      });
      await parallel.cleanup(GROUP_ID);
      const argvs = native.calls.map((call) => call.argv);
      expect(argvs.filter((argv) => argv[0] === "branch" && argv[1] === "-D")).toEqual([
        ["branch", "-D", "peacock/best-of-11111111-1"],
        ["branch", "-D", "peacock/best-of-11111111-2"],
      ]);
    });

    it("refuses a terminal agent when no terminal host is wired or the agent is missing", async () => {
      const { bridge } = fakeBridge();
      const base = {
        title: "x",
        workspace: "/tmp/workspace",
        prompt: "go",
        presets: ["default", "fast"],
        agentKind: "claude" as const,
      };
      await expect(
        parallelWith(bridge, { invokeNative: fakeNative().invokeNative }).start(base),
      ).rejects.toThrow("이 Mac에서 터미널 에이전트를 실행할 수 없습니다");
      const missing = terminalHost([installed("claude", false)]);
      await expect(
        parallelWith(bridge, { terminal: missing.host, invokeNative: fakeNative().invokeNative }).start(base),
      ).rejects.toThrow("설치되어 있지 않습니다");
    });
  });
});
