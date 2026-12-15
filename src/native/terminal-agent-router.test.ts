import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, ToolDecision } from "../../shared/agent-contract";
import type { TerminalAgentController } from "./terminal-agent-controller";
import { routeTerminalAgents } from "./terminal-agent-router";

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
    getDiff: vi.fn(async (sessionId: string) => ({ sessionId })),
    getGitStatus: vi.fn(async () => ({})),
    refreshSessionContext: vi.fn(),
    watchTranscripts: vi.fn(),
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
