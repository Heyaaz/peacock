import { describe, expect, it, vi } from "vitest";
import { GjcAgentBackend } from "./gjc-agent-backend";
import type { TerminalDesktopBridge } from "../../shared/terminal-ipc";
import type {
  AgentEvent,
  AgentSession,
  BackendConnection,
  CreateSessionInput,
  GjcDesktopBridge,
  MessageInput,
  ToolDecision,
  TranscriptItem,
} from "./types";
import type {
  ForkSessionInput,
  GitStatusSnapshot,
  HistorySession,
  MessageDelivery,
} from "../../shared/agent-contract";

class FakeGjcBridge implements GjcDesktopBridge {
  handoffSession = vi.fn();
  previewFile = vi.fn().mockResolvedValue({
    path: "/tmp/file.md",
    name: "file.md",
    kind: "markdown",
    mimeType: "text/markdown",
    content: "# Preview",
    size: 9,
  });
  listWorkspaceFiles = vi
    .fn()
    .mockResolvedValue({ files: [], truncated: false, source: "git" });
  attachWorkspaceFiles = vi.fn().mockResolvedValue([]);
  getGoal = vi
    .fn()
    .mockResolvedValue({ enabled: false, completed: 0, total: 0 });
  operateGoal = vi
    .fn()
    .mockResolvedValue({ enabled: false, completed: 0, total: 0 });
  endWorkflow = vi
    .fn()
    .mockResolvedValue({ enabled: false, completed: 0, total: 0 });
  listSubagents = vi.fn().mockResolvedValue([]);
  getTranscriptRevision = vi.fn().mockResolvedValue("rev-1");
  getTranscriptChanges = vi.fn().mockResolvedValue({ kind: "full", items: [] });
  getTranscriptPage = vi.fn().mockResolvedValue({ items: [], requests: [], hasMoreBefore: false, hasMoreAfter: false });
  watchTranscripts = vi.fn();
  refreshSessionContext = vi.fn().mockResolvedValue(undefined);
  readonly created: AgentSession[] = [];
  readonly listeners = new Set<(event: AgentEvent) => void>();
  readonly renamed: Array<{ sessionId: string; title: string }> = [];
  readonly deleted: string[] = [];
  readonly hidden: string[] = [];
  createCalls = 0;

  async getConnection(): Promise<BackendConnection> {
    return {
      state: "connected",
      backend: "gjc",
      label: "Gajae Code",
      detail: "SDK session CLI · codex-medium",
      workspace: "/tmp/project",
      modelPreset: "codex-medium",
      version: "0.15.0",
    };
  }

  async listSessions(): Promise<AgentSession[]> {
    return this.created.map((session) => ({ ...session }));
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    this.createCalls += 1;
    await Promise.resolve();
    const session: AgentSession = {
      id: `gjc-${this.createCalls}`,
      title: input.title ?? "New Gajae session",
      subtitle: "project",
      workspace: input.workspace,
      runtime: "gjc",
      status: "idle",
      updatedAt: "now",
      pinned: false,
      unread: false,
      accent: "#ff8a34",
      ownership: "gajae",
      attachment: "attached",
    };
    this.created.push(session);
    return { ...session };
  }
  async forkSession(input: ForkSessionInput): Promise<AgentSession> {
    return this.createSession({
      runtime: "gjc",
      workspace: "/tmp/project",
      isolation: "workspace",
      title: input.title,
    });
  }

  opened: string[] = [];
  async listHistorySessions(): Promise<HistorySession[]> {
    return [
      {
        id: "past-session",
        title: "지난 생각 이어서",
        workspace: "/tmp/project",
        updatedAt: "2h",
        messageCount: 12,
        live: false,
      },
    ];
  }
  async openHistorySession(sessionId: string): Promise<AgentSession> {
    this.opened.push(sessionId);
    return this.createSession({
      runtime: "gjc",
      workspace: "/tmp/project",
      isolation: "workspace",
      title: "Opened",
    });
  }

  resumed: string[] = [];
  async resumeSession(sessionId: string): Promise<AgentSession> {
    this.resumed.push(sessionId);
    return this.createSession({
      runtime: "gjc",
      workspace: "/tmp/project",
      isolation: "workspace",
      title: "Resumed",
    });
  }

  async getTranscript(_sessionId: string): Promise<TranscriptItem[]> {
    return [];
  }
  async setSessionConfig(
    _sessionId: string,
    _configId: string,
    _value: string,
  ): Promise<void> {}
  async cycleThinking(_sessionId: string): Promise<string | undefined> {
    return undefined;
  }
  async askSideQuestion(_sessionId: string, _question: string): Promise<string> {
    return "";
  }
  async suggestNextInput(_sessionId: string): Promise<string | null> {
    return null;
  }
  async controlRetry(_sessionId: string, _action: "now" | "abort"): Promise<void> {}
  async compactSession(_sessionId: string): Promise<void> {}

  async getContextBreakdown(_sessionId: string): Promise<null> {
    return null;
  }

  async cancelSubagent(_sessionId: string, _subagentId: string): Promise<boolean> {
    return false;
  }

  async steerSubagent(_sessionId: string, _subagentId: string, _message: string): Promise<void> {}

  async getSubagentMessages(_sessionId: string, _subagentId: string): Promise<[]> {
    return [];
  }

  async promoteQueuedMessage(_sessionId: string, _text: string): Promise<boolean> {
    return false;
  }

  async removeQueuedMessage(_sessionId: string, _text: string, _mode: "steer" | "followUp"): Promise<boolean> {
    return false;
  }

  async setRuntimeMode(_sessionId: string, _mode: string, _enabled: boolean): Promise<void> {}

  async getSessionStats(_sessionId: string): Promise<never> {
    throw new Error("not in this fake");
  }

  async getModelSettings(_sessionId: string): Promise<never> {
    throw new Error("not in this fake");
  }

  async updateModelSettings(_sessionId: string, _change: unknown): Promise<never> {
    throw new Error("not in this fake");
  }

  async exportSessionHtml(_sessionId: string): Promise<null> {
    return null;
  }

  async getSessionTree(_sessionId: string): Promise<[]> {
    return [];
  }

  async navigateSessionTree(_sessionId: string, _entryId: string): Promise<string> {
    return "";
  }

  async abortUserShell(_sessionId: string): Promise<void> {}
  async queueFollowUp(
    _sessionId: string,
    _input: MessageInput,
  ): Promise<MessageDelivery> { return "prompt"; }
  async listQueuedMessages(_sessionId: string): Promise<[]> {
    return [];
  }
  async flushQueuedNow(_sessionId: string): Promise<boolean> {
    return false;
  }
  async steerSession(_sessionId: string, _input: MessageInput): Promise<MessageDelivery> { return "steer"; }
  async renameSession(sessionId: string, title: string): Promise<void> {
    this.renamed.push({ sessionId, title });
  }
  async confirmSessionRemoval(): Promise<boolean> {
    return true;
  }
  async deleteSession(sessionId: string): Promise<void> {
    this.deleted.push(sessionId);
  }
  async hideSession(sessionId: string): Promise<void> {
    this.hidden.push(sessionId);
  }
  async sendMessage(
    _sessionId: string,
    _input: MessageInput,
  ): Promise<"prompt"> {
    return "prompt";
  }
  async cancelRun(_sessionId: string): Promise<void> {}
  async resolveToolCall(
    _toolId: string,
    _decision: ToolDecision,
  ): Promise<void> {}
  async answerQuestion(): Promise<void> {}
  async listPendingQuestions() {
    return [];
  }
  async markSessionRead(_sessionId: string): Promise<void> {}
  async getDiff(sessionId: string, _options?: { scope: "all" | "turn" }) {
    return {
      sessionId,
      workspace: "/tmp/project",
      files: [],
      refreshedAt: "now",
    };
  }
  async readArtifact(_sessionId: string, artifactId: string) {
    return { artifactId, text: "", complete: true, totalBytes: 0 };
  }
  async refreshRuntimeState(_sessionId: string) {
    return {
      permissionHandling: "prompt" as const,
      mcpServers: [],
      skills: [],
      rules: [],
      tools: [],
      refreshedAt: "now",
    };
  }
  async reconnect() {
    return this.getConnection();
  }
  async getGitStatus(_sessionId: string): Promise<GitStatusSnapshot> {
    return {
      workspace: "/tmp/project",
      branch: "main",
      ahead: 0,
      behind: 0,
      files: [],
    };
  }
  async stageFiles(
    sessionId: string,
    _paths: string[],
  ): Promise<GitStatusSnapshot> {
    return this.getGitStatus(sessionId);
  }
  async unstageFiles(
    sessionId: string,
    _paths: string[],
  ): Promise<GitStatusSnapshot> {
    return this.getGitStatus(sessionId);
  }
  async commitChanges(
    sessionId: string,
    _message: string,
  ): Promise<GitStatusSnapshot> {
    return this.getGitStatus(sessionId);
  }
  async pushChanges(sessionId: string): Promise<GitStatusSnapshot> {
    return this.getGitStatus(sessionId);
  }
  findPullRequest = vi.fn().mockResolvedValue({ state: "no-remote" });
  createPullRequest = vi.fn().mockResolvedValue({ state: "no-remote" });

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: AgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

describe("GjcAgentBackend", () => {
  it("uses the real GJC bridge connection metadata", async () => {
    const bridge = new FakeGjcBridge();
    const backend = new GjcAgentBackend(bridge);

    await expect(backend.getConnection()).resolves.toMatchObject({
      state: "connected",
      backend: "gjc",
      version: "0.15.0",
    });
    backend.dispose();
  });

  it("does not create a session while listing an empty runtime", async () => {
    const bridge = new FakeGjcBridge();
    const backend = new GjcAgentBackend(bridge);

    const [first, second] = await Promise.all([
      backend.listSessions(),
      backend.listSessions(),
    ]);

    expect(bridge.createCalls).toBe(0);
    expect(first).toEqual([]);
    expect(second).toEqual([]);
    backend.dispose();
  });

  it("forwards live GJC events and detaches on dispose", () => {
    const bridge = new FakeGjcBridge();
    const backend = new GjcAgentBackend(bridge);
    const listener = vi.fn();
    backend.subscribe(listener);
    const event: AgentEvent = {
      type: "connection.updated",
      connection: {
        state: "connected",
        backend: "gjc",
        label: "GJC",
        detail: "SDK session CLI · codex-medium",
        workspace: "/tmp/project",
        modelPreset: "codex-medium",
      },
    };

    bridge.emit(event);
    expect(listener).toHaveBeenCalledWith(event);

    backend.dispose();
    bridge.emit(event);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("coalesces streaming deltas into one renderer update per frame", () => {
    vi.useFakeTimers();
    const bridge = new FakeGjcBridge();
    const backend = new GjcAgentBackend(bridge);
    const listener = vi.fn();
    backend.subscribe(listener);

    bridge.emit({
      type: "message.delta",
      sessionId: "s",
      messageId: "m",
      delta: "one ",
      streaming: true,
    });
    bridge.emit({
      type: "message.delta",
      sessionId: "s",
      messageId: "m",
      delta: "two",
      streaming: true,
    });

    expect(listener).not.toHaveBeenCalled();
    vi.advanceTimersByTime(16);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith({
      type: "message.delta",
      sessionId: "s",
      messageId: "m",
      delta: "one two",
      streaming: true,
    });

    backend.dispose();
    vi.useRealTimers();
  });

  it("flushes buffered text immediately when a stream finishes", () => {
    vi.useFakeTimers();
    const bridge = new FakeGjcBridge();
    const backend = new GjcAgentBackend(bridge);
    const listener = vi.fn();
    backend.subscribe(listener);

    bridge.emit({
      type: "thought.delta",
      sessionId: "s",
      thoughtId: "t",
      delta: "thinking",
      streaming: true,
    });
    bridge.emit({
      type: "thought.delta",
      sessionId: "s",
      thoughtId: "t",
      delta: "",
      streaming: false,
    });

    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith({
      type: "thought.delta",
      sessionId: "s",
      thoughtId: "t",
      delta: "thinking",
      streaming: false,
    });

    backend.dispose();
    vi.useRealTimers();
  });

  it("creates an omp chat through the main process's router, not the terminal bridge (design §10)", async () => {
    const bridge = new FakeGjcBridge();
    const terminal = { createSession: vi.fn() } as unknown as TerminalDesktopBridge;
    const backend = new GjcAgentBackend(bridge, terminal);
    await backend.createSession({ runtime: "omp-rpc", workspace: "/tmp/project", isolation: "workspace", agentKind: "omp" });
    expect(bridge.createCalls).toBe(1);
    expect(terminal.createSession).not.toHaveBeenCalled();
    backend.dispose();
  });

  it("rejects Hermes session creation on the GJC-only bridge", async () => {
    const backend = new GjcAgentBackend(new FakeGjcBridge());
    await expect(
      backend.createSession({
        runtime: "hermes",
        workspace: "/tmp/project",
        isolation: "workspace",
      }),
    ).rejects.toThrow("Hermes is not connected yet");
    backend.dispose();
  });

  it("delegates session rename and deletion to the desktop bridge", async () => {
    const bridge = new FakeGjcBridge();
    const backend = new GjcAgentBackend(bridge);

    await backend.renameSession("session-1", "Renamed");
    await backend.deleteSession("session-1");

    expect(bridge.renamed).toEqual([
      { sessionId: "session-1", title: "Renamed" },
    ]);
    expect(bridge.deleted).toEqual(["session-1"]);
    backend.dispose();
  });

  it("hands the Models dialog's read and writes to the desktop bridge as they are", async () => {
    const bridge = new FakeGjcBridge();
    const snapshot = { models: [], roles: [], providers: [], presets: [], activePreset: null, compaction: { modelThresholds: {} }, thinkingLevels: [] };
    const read = vi.spyOn(bridge, "getModelSettings").mockResolvedValue(snapshot as never);
    const write = vi.spyOn(bridge, "updateModelSettings").mockResolvedValue(snapshot as never);
    const backend = new GjcAgentBackend(bridge);
    await expect(backend.getModelSettings("omp-1", "global")).resolves.toBe(snapshot);
    await expect(backend.updateModelSettings("omp-1", { type: "save-preset", name: "mine" }, "global")).resolves.toBe(snapshot);
    expect(read).toHaveBeenCalledExactlyOnceWith("omp-1", "global");
    expect(write).toHaveBeenCalledExactlyOnceWith("omp-1", { type: "save-preset", name: "mine" }, "global");
    backend.dispose();
  });

  it("lists terminal sessions with GJC's and routes their changes to the terminal bridge", async () => {
    const bridge = new FakeGjcBridge();
    const terminalRow = {
      id: "terminal-1",
      title: "셸",
      runtime: "herdr",
    } as AgentSession;
    const terminal = {
      listSessions: vi.fn().mockResolvedValue([terminalRow]),
      createSession: vi.fn().mockResolvedValue(terminalRow),
      renameSession: vi.fn().mockResolvedValue(undefined),
      confirmSessionRemoval: vi.fn().mockResolvedValue(true),
      deleteSession: vi.fn().mockResolvedValue(undefined),
    } as unknown as TerminalDesktopBridge;
    const backend = new GjcAgentBackend(bridge, terminal);
    await bridge.createSession({ workspace: "/tmp/project", runtime: "gjc", isolation: "workspace" });

    expect(backend.terminalSessions).toBe(true);
    expect((await backend.listSessions()).map((session) => session.id)).toEqual([
      "gjc-1",
      "terminal-1",
    ]);
    await backend.createSession({
      runtime: "herdr",
      title: "셸",
      workspace: "/tmp/project",
      isolation: "workspace",
    });
    expect(terminal.createSession).toHaveBeenCalledWith({ title: "셸", workspace: "/tmp/project" });
    await backend.renameSession("terminal-1", "새 이름");
    expect(await backend.confirmSessionRemoval("terminal-1", "hide")).toBe(true);
    await backend.hideSession("terminal-1");
    await backend.deleteSession("terminal-1");

    expect(terminal.renameSession).toHaveBeenCalledWith("terminal-1", "새 이름");
    expect(terminal.deleteSession).toHaveBeenCalledTimes(2);
    expect(bridge.renamed).toEqual([]);
    expect(bridge.deleted).toEqual([]);
    expect(bridge.hidden).toEqual([]);
    expect(bridge.createCalls).toBe(1);
    backend.dispose();
  });

  it("delegates runtime, diff, artifact, and read operations", async () => {
    const bridge = new FakeGjcBridge();
    const backend = new GjcAgentBackend(bridge);
    await expect(backend.getDiff("s")).resolves.toMatchObject({
      sessionId: "s",
    });
    const getDiff = vi.spyOn(bridge, "getDiff");
    await backend.getDiff("s");
    expect(getDiff.mock.lastCall).toEqual(["s"]);
    await backend.getDiff("s", { scope: "turn" });
    expect(getDiff).toHaveBeenLastCalledWith("s", { scope: "turn" });
    await expect(backend.readArtifact("s", "a")).resolves.toMatchObject({
      artifactId: "a",
    });
    await expect(backend.refreshRuntimeState("s")).resolves.toMatchObject({
      permissionHandling: "prompt",
    });
    await expect(backend.markSessionRead("s")).resolves.toBeUndefined();
    await expect(backend.reconnect()).resolves.toMatchObject({
      backend: "gjc",
    });
    backend.dispose();
  });

  it("delegates fork and git operations", async () => {
    const bridge = new FakeGjcBridge();
    const backend = new GjcAgentBackend(bridge);
    await backend.resumeSession("s");
    expect(bridge.resumed).toEqual(["s"]);
    await expect(backend.listHistorySessions()).resolves.toMatchObject([
      { id: "past-session", messageCount: 12, live: false },
    ]);
    await backend.openHistorySession("past-session");
    expect(bridge.opened).toEqual(["past-session"]);
    await backend.forkSession({ sourceSessionId: "s", title: "Fork" });
    await expect(backend.getGitStatus("s")).resolves.toMatchObject({
      branch: "main",
    });
    await expect(backend.stageFiles("s", ["a"])).resolves.toMatchObject({
      files: [],
    });
    await expect(backend.unstageFiles("s", ["a"])).resolves.toMatchObject({
      files: [],
    });
    await expect(backend.commitChanges("s", "msg")).resolves.toMatchObject({
      files: [],
    });
    await expect(backend.pushChanges("s")).resolves.toMatchObject({
      files: [],
    });
    await expect(backend.findPullRequest("s")).resolves.toEqual({ state: "no-remote" });
    await expect(
      backend.createPullRequest("s", { title: "t", body: "b" }),
    ).resolves.toEqual({ state: "no-remote" });
    expect(bridge.createPullRequest).toHaveBeenCalledWith("s", { title: "t", body: "b" });
    backend.dispose();
  });
});

describe("desktop delegations", () => {
  it("offers the bridge's board once it has one", () => {
    const bridge = new FakeGjcBridge();
    const backend = new GjcAgentBackend(bridge);
    expect(backend.delegations).toBeUndefined();
    const board = { list: () => [], onChanged: () => () => undefined, autoWake: () => true, setAutoWake: async () => undefined };
    Object.assign(bridge, { delegations: board });
    expect(backend.delegations).toBe(board);
    backend.dispose();
  });
});

describe("desktop orchestrator sessions", () => {
  const terminalFake = () => {
    const createSession = vi.fn().mockResolvedValue({ id: "terminal-1" });
    return { createSession, terminal: { createSession } as unknown as TerminalDesktopBridge };
  };
  const conductor: CreateSessionInput = {
    runtime: "herdr",
    title: "지휘자",
    workspace: "/tmp/project",
    isolation: "workspace",
    agentKind: "claude",
  };

  it("asks the terminal for a conductor only when chosen, and never hands it a delegation", async () => {
    const { terminal, createSession } = terminalFake();
    const backend = new GjcAgentBackend(new FakeGjcBridge(), terminal);
    await backend.createSession({ ...conductor, orchestrator: true, delegation: { access: "write" } });
    expect(createSession).toHaveBeenLastCalledWith({
      title: "지휘자",
      workspace: "/tmp/project",
      agentKind: "claude",
      orchestrator: true,
    });
    await backend.createSession({ ...conductor, agentKind: "codex", orchestrator: false });
    expect(createSession.mock.lastCall![0]).not.toHaveProperty("orchestrator");
    backend.dispose();
  });

  it.each([
    ["gjc", "gjc"],
    ["antigravity-acp", "antigravity"],
    ["omp-rpc", "omp"],
  ] as const)("hands the %s chat runtime the choice as it was made", async (runtime, agentKind) => {
    const bridge = new FakeGjcBridge();
    const created = vi.spyOn(bridge, "createSession");
    const backend = new GjcAgentBackend(bridge, terminalFake().terminal);
    await backend.createSession({ runtime, agentKind, workspace: "/tmp/project", isolation: "workspace", orchestrator: true });
    expect(created).toHaveBeenLastCalledWith(expect.objectContaining({ runtime, orchestrator: true }));
    backend.dispose();
  });
});
