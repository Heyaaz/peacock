import type { AgentEvent, DiffSnapshot, MessageInput, ToolDecision } from "../../shared/agent-contract";
import type { PullRequestInput } from "../../shared/pull-request";
import { isTerminalSessionId } from "../../shared/terminal-ipc";
import type { TerminalAgentController } from "./terminal-agent-controller";

type Method = (...args: never[]) => unknown;

export interface TerminalAgentRoutable {
  watchTranscripts(sessionIds: readonly string[]): void;
  resolveToolCall(toolId: string, decision: ToolDecision): Promise<void>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
}

function sessionRoutes(agents: TerminalAgentController): Record<string, Method> {
  return {
    getTranscript: (sessionId: string) => agents.getTranscript(sessionId),
    getTranscriptPage: (sessionId: string, request?: Parameters<TerminalAgentController["getTranscriptPage"]>[1]) =>
      agents.getTranscriptPage(sessionId, request),
    getTranscriptChanges: (sessionId: string) => agents.getTranscriptChanges(sessionId),
    getTranscriptRevision: (sessionId: string) => agents.getTranscriptRevision(sessionId),
    refreshSessionContext: async () => undefined,
    sendMessage: (sessionId: string, input: MessageInput) => agents.sendMessage(sessionId, input),
    cancelRun: (sessionId: string) => agents.cancelRun(sessionId),
    markSessionRead: (sessionId: string) => agents.markSessionRead(sessionId),
    getDiff: (sessionId: string): Promise<DiffSnapshot> => agents.getDiff(sessionId),
    getGitStatus: (sessionId: string) => agents.getGitStatus(sessionId),
    stageFiles: (sessionId: string, paths: string[]) => agents.stageFiles(sessionId, paths),
    unstageFiles: (sessionId: string, paths: string[]) => agents.unstageFiles(sessionId, paths),
    commitChanges: (sessionId: string, message: string) => agents.commitChanges(sessionId, message),
    pushChanges: (sessionId: string) => agents.pushChanges(sessionId),
    findPullRequest: (sessionId: string) => agents.findPullRequest(sessionId),
    createPullRequest: (sessionId: string, input: PullRequestInput) => agents.createPullRequest(sessionId, input),
  };
}

export function routeTerminalAgents<T extends TerminalAgentRoutable>(bridge: T, agents: TerminalAgentController): T {
  const routes = sessionRoutes(agents);
  const watchTranscripts = (sessionIds: readonly string[]): void => {
    const ids = Array.isArray(sessionIds) ? sessionIds : [];
    agents.watchTranscripts(ids.filter((sessionId) => isTerminalSessionId(sessionId)));
    bridge.watchTranscripts(ids.filter((sessionId) => !isTerminalSessionId(sessionId)));
  };
  const resolveToolCall = (toolId: string, decision: ToolDecision): Promise<void> =>
    agents.sessionOfTool(toolId) !== undefined
      ? agents.resolveToolCall(toolId, decision)
      : bridge.resolveToolCall(toolId, decision);
  const onEvent = (listener: (event: AgentEvent) => void): (() => void) => {
    const fromBridge = bridge.onEvent(listener);
    const fromAgents = agents.onEvent(listener);
    return () => {
      fromBridge();
      fromAgents();
    };
  };
  const own: Record<string, unknown> = { watchTranscripts, resolveToolCall, onEvent };
  return new Proxy(bridge, {
    get(target, property) {
      if (typeof property === "string" && Object.prototype.hasOwnProperty.call(own, property)) return own[property];
      const value: unknown = Reflect.get(target, property);
      if (typeof value !== "function") return value;
      const route = typeof property === "string" ? routes[property] : undefined;
      return (...args: unknown[]) => {
        if (route && typeof args[0] === "string" && isTerminalSessionId(args[0]))
          return (route as (...input: unknown[]) => unknown)(...args);
        return (value as (...input: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}
