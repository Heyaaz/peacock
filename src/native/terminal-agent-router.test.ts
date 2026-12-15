import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentSession, CreateSessionInput, ToolDecision } from "../../shared/agent-contract";
import type { TerminalAgentController } from "./terminal-agent-controller";
import { routeTerminalAgents } from "./terminal-agent-router";

const chatSession = {
  id: "n1",
  title: "Chat",
  workspace: "/work",
  runtime: "omp-rpc",
  status: "idle",
  updatedAt: "now",
  updatedAtMs: 1,
  pinned: false,
  unread: false,
  accent: "#fff",
  ownership: "gajae",
  attachment: "attached",
} as AgentSession;

const terminalSession = {
  ...chatSession,
  id: "terminal-a",
  title: "Claude",
  runtime: "herdr",
  agentKind: "claude",
  updatedAtMs: 2,
} as AgentSession;

class FakeBridge {
  readonly listeners = new Set<(event: AgentEvent) => void>();
  readonly sent: string[] = [];
  readonly watched: string[][] = [];
  #secret = "bridge";

  async sendMessage(sessionId: string, _input?: unknown): Promise<string> {
    this.sent.push(sessionId);
    return this.#secret;
  }

  async getGoal(sessionId: string): Promise<string> {
    return `goal:${sessionId}`;
  }

  async listSessions(): Promise<AgentSession[]> {
    return [chatSession];
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    this.sent.push(`create:${input.runtime ?? ""}`);
    return chatSession;
  }

  async getDiff(_sessionId: string, _options?: unknown): Promise<unknown> {
    return undefined;
  }

  async readArtifact(_sessionId: string, _artifactId: string): Promise<unknown> {
    return undefined;
  }

  async previewFile(_sessionId: string, _filePath: string): Promise<unknown> {
    return undefined;
  }

  async listWorkspaceFiles(_sessionId: string): Promise<unknown> {
    return undefined;
  }

  async sessionWorktreePath(_sessionId: string): Promise<unknown> {
    return undefined;
  }

  async renameSession(_sessionId: string, _title: string): Promise<void> {}

  async deleteSession(_sessionId: string): Promise<unknown> {
    return undefined;
  }

  async confirmSessionRemoval(_sessionId: string, _action?: string): Promise<boolean> {
    return false;
  }

  hiddenFromRemote(sessionId: string): boolean {
    return sessionId === "hidden-chat";
  }

  sessionOfTool(toolId: string): string | undefined {
    return toolId.startsWith("n1:") ? "n1" : undefined;
  }

  watchTranscripts(sessionIds: readonly string[]): void {
    this.watched.push([...sessionIds]);
  }

  async resolveToolCall(toolId: string, _decision: ToolDecision): Promise<void> {
    this.sent.push(toolId);
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function agentsFake() {
  const listeners = new Set<(event: AgentEvent) => void>();
  const agents = {
    sendMessage: vi.fn(async () => "prompt"),
    cancelRun: vi.fn(async () => undefined),
    getDiff: vi.fn(async (sessionId: string, options?: { scope?: string }) => ({ sessionId, options })),
    getGitStatus: vi.fn(async () => ({})),
    refreshSessionContext: vi.fn(),
    watchTranscripts: vi.fn(),
    listSessions: vi.fn(async () => [terminalSession]),
    createSession: vi.fn(async () => terminalSession),
    hiddenFromRemote: vi.fn((sessionId: string) => sessionId === "terminal-shell"),
    readArtifact: vi.fn(async (_sessionId: string, artifactId: string) => ({ artifactId, text: "body", complete: true, totalBytes: 4 })),
    previewFile: vi.fn(async () => ({ kind: "text", path: "a.txt", text: "body", truncated: false })),
    listWorkspaceFiles: vi.fn(async () => ({ files: ["a.txt"], truncated: false, source: "scan" })),
    sessionWorktreePath: vi.fn(async () => "/work.gajae-worktrees/s1"),
    renameSession: vi.fn(async () => undefined),
    deleteSession: vi.fn(async () => undefined),
    confirmSessionRemoval: vi.fn(async () => true),
    sessionOfTool: vi.fn((toolId: string) => (toolId.startsWith("terminal-a:") ? "terminal-a" : undefined)),
    resolveToolCall: vi.fn(async () => undefined),
    onEvent: (listener: (event: AgentEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return { agents, listeners };
}

describe("routeTerminalAgents", () => {
  it("sends terminal session calls to the terminal agents and the rest to the bridge", async () => {
    const bridge = new FakeBridge();
    const { agents } = agentsFake();
    const routed = routeTerminalAgents(bridge, agents as unknown as TerminalAgentController);
    const input = { text: "hi", images: [], files: [] };
    await expect(routed.sendMessage("terminal-a", input)).resolves.toBe("prompt");
    expect(agents.sendMessage).toHaveBeenCalledWith("terminal-a", input);
    await expect(routed.sendMessage("n1")).resolves.toBe("bridge");
    expect(bridge.sent).toEqual(["n1"]);
    await expect(routed.getGoal("terminal-a")).resolves.toBe("goal:terminal-a");
  });

  it("routes terminal listing, creation, hidden state, files and session management", async () => {
    const bridge = new FakeBridge();
    const { agents } = agentsFake();
    const routed = routeTerminalAgents(bridge, agents as unknown as TerminalAgentController);
    await expect(routed.listSessions()).resolves.toEqual([terminalSession, chatSession]);
    await expect(routed.createSession({ title: " ", workspace: "/work", runtime: "herdr", isolation: "workspace", agentKind: "claude" })).resolves.toBe(terminalSession);
    expect(agents.createSession).toHaveBeenCalledWith(expect.objectContaining({ title: "claude", workspace: "/work", agentKind: "claude" }));
    await expect(routed.createSession({ title: "Chat", workspace: "/work", runtime: "gjc", isolation: "workspace" })).resolves.toBe(chatSession);
    expect(bridge.sent).toEqual(["create:gjc"]);
    expect(routed.hiddenFromRemote("terminal-shell")).toBe(true);
    expect(routed.hiddenFromRemote("terminal-a")).toBe(false);
    expect(routed.hiddenFromRemote("hidden-chat")).toBe(true);
    expect(routed.sessionOfTool("terminal-a:tool")).toBe("terminal-a");
    expect(routed.sessionOfTool("n1:tool")).toBe("n1");
    await expect(routed.getDiff("terminal-a", { scope: "turn" })).resolves.toMatchObject({ options: { scope: "turn" } });
    await expect(routed.readArtifact("terminal-a", "artifact-1")).resolves.toMatchObject({ text: "body" });
    await routed.previewFile("terminal-a", "a.txt");
    await routed.listWorkspaceFiles("terminal-a");
    await expect(routed.sessionWorktreePath("terminal-a")).resolves.toBe("/work.gajae-worktrees/s1");
    await routed.renameSession("terminal-a", "Renamed");
    await routed.deleteSession("terminal-a");
    await expect(routed.confirmSessionRemoval("terminal-a", "delete")).resolves.toBe(true);
    expect(agents.renameSession).toHaveBeenCalledWith("terminal-a", "Renamed");
    expect(agents.deleteSession).toHaveBeenCalledWith("terminal-a");
    expect(agents.confirmSessionRemoval).toHaveBeenCalledWith("terminal-a");
  });

  it("splits watched transcripts and tool decisions between the two", async () => {
    const bridge = new FakeBridge();
    const { agents } = agentsFake();
    const routed = routeTerminalAgents(bridge, agents as unknown as TerminalAgentController);
    routed.watchTranscripts(["n1", "terminal-a", "terminal-b"]);
    expect(agents.watchTranscripts).toHaveBeenCalledWith(["terminal-a", "terminal-b"]);
    expect(bridge.watched).toEqual([["n1"]]);
    await routed.resolveToolCall("terminal-a:toolu_1", { optionId: "allow_once" });
    await routed.resolveToolCall("n1:tool", { optionId: "allow_once" });
    expect(agents.resolveToolCall).toHaveBeenCalledWith("terminal-a:toolu_1", { optionId: "allow_once" });
    expect(bridge.sent).toEqual(["n1:tool"]);
  });

  it("delivers events from both and stops both when unsubscribed", () => {
    const bridge = new FakeBridge();
    const { agents, listeners } = agentsFake();
    const routed = routeTerminalAgents(bridge, agents as unknown as TerminalAgentController);
    const seen: AgentEvent[] = [];
    const stop = routed.onEvent((event) => seen.push(event));
    for (const listener of bridge.listeners) listener({ type: "session.deleted", sessionId: "n1" });
    for (const listener of listeners) listener({ type: "session.deleted", sessionId: "terminal-a" });
    expect(seen).toEqual([
      { type: "session.deleted", sessionId: "n1" },
      { type: "session.deleted", sessionId: "terminal-a" },
    ]);
    stop();
    expect(bridge.listeners.size).toBe(0);
    expect(listeners.size).toBe(0);
  });
});
