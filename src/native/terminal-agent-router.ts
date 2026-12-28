import type {
  AgentEvent,
  AgentSession,
  CreateSessionInput,
  DiffSnapshot,
  MessageInput,
  ToolDecision,
  ToolDecisionOrigin,
} from "../../shared/agent-contract";
import type { DiffScope } from "../../shared/turn-diff";
import type { PullRequestInput } from "../../shared/pull-request";
import { isTerminalSessionId } from "../../shared/terminal-ipc";
import type { TerminalAgentController } from "./terminal-agent-controller";

type Method = (...args: never[]) => unknown;

export interface TerminalAgentRoutable {
  watchTranscripts(sessionIds: readonly string[]): void;
  resolveToolCall(toolId: string, decision: ToolDecision, origin?: ToolDecisionOrigin): Promise<void>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
}

function sessionRoutes(agents: TerminalAgentController): Record<string, Method> {
  return {
    getTranscript: (sessionId: string) => agents.getTranscript(sessionId),
    getTranscriptPage: (sessionId: string, request?: Parameters<TerminalAgentController["getTranscriptPage"]>[1]) =>
      agents.getTranscriptPage(sessionId, request),
    getTranscriptChanges: (sessionId: string) => agents.getTranscriptChanges(sessionId),
    getTranscriptRevision: (sessionId: string) => agents.getTranscriptRevision(sessionId),
    readArtifact: (sessionId: string, artifactId: string) => agents.readArtifact(sessionId, artifactId),
    previewFile: (sessionId: string, filePath: string) => agents.previewFile(sessionId, filePath),
    listWorkspaceFiles: (sessionId: string) => agents.listWorkspaceFiles(sessionId),
    refreshSessionContext: async () => undefined,
    sendMessage: (sessionId: string, input: MessageInput) => agents.sendMessage(sessionId, input),
    cancelRun: (sessionId: string) => agents.cancelRun(sessionId),
    markSessionRead: (sessionId: string) => agents.markSessionRead(sessionId),
    getDiff: (sessionId: string, options?: { scope?: DiffScope }): Promise<DiffSnapshot> =>
      agents.getDiff(sessionId, options),
    getGitStatus: (sessionId: string) => agents.getGitStatus(sessionId),
    stageFiles: (sessionId: string, paths: string[]) => agents.stageFiles(sessionId, paths),
    unstageFiles: (sessionId: string, paths: string[]) => agents.unstageFiles(sessionId, paths),
    commitChanges: (sessionId: string, message: string) => agents.commitChanges(sessionId, message),
    pushChanges: (sessionId: string) => agents.pushChanges(sessionId),
    sessionWorktreePath: (sessionId: string) => agents.sessionWorktreePath(sessionId),
    findPullRequest: (sessionId: string) => agents.findPullRequest(sessionId),
    createPullRequest: (sessionId: string, input: PullRequestInput) => agents.createPullRequest(sessionId, input),
    renameSession: (sessionId: string, title: string) => agents.renameSession(sessionId, title),
    deleteSession: (sessionId: string) => agents.deleteSession(sessionId),
    confirmSessionRemoval: (sessionId: string) => agents.confirmSessionRemoval(sessionId),
  };
}

export function routeTerminalAgents<T extends TerminalAgentRoutable>(bridge: T, agents: TerminalAgentController): T {
  const routes = sessionRoutes(agents);
  const callBridge = (property: string, args: unknown[]): unknown => {
    const value: unknown = Reflect.get(bridge, property);
    if (typeof value !== "function") throw new Error(`Unsupported bridge method: ${property}`);
    return (value as (...input: unknown[]) => unknown).apply(bridge, args);
  };
  const watchTranscripts = (sessionIds: readonly string[]): void => {
    const ids = Array.isArray(sessionIds) ? sessionIds : [];
    agents.watchTranscripts(ids.filter((sessionId) => isTerminalSessionId(sessionId)));
    bridge.watchTranscripts(ids.filter((sessionId) => !isTerminalSessionId(sessionId)));
  };
  const resolveToolCall = (toolId: string, decision: ToolDecision, origin?: ToolDecisionOrigin): Promise<void> => {
    const from: [ToolDecisionOrigin?] = origin ? [origin] : [];
    return agents.sessionOfTool(toolId) !== undefined
      ? agents.resolveToolCall(toolId, decision, ...from)
      : bridge.resolveToolCall(toolId, decision, ...from);
  };
  const sessionOfTool = (toolId: string): string | undefined => {
    const terminal = agents.sessionOfTool(toolId);
    if (terminal !== undefined) return terminal;
    const value: unknown = Reflect.get(bridge, "sessionOfTool");
    return typeof value === "function"
      ? (value as (input: string) => string | undefined).apply(bridge, [toolId])
      : undefined;
  };
  const hiddenFromRemote = (sessionId: string): boolean => {
    if (isTerminalSessionId(sessionId)) return agents.hiddenFromRemote(sessionId);
    const value: unknown = Reflect.get(bridge, "hiddenFromRemote");
    return typeof value === "function" ? Boolean((value as (input: string) => boolean).apply(bridge, [sessionId])) : false;
  };
  const listSessions = async (): Promise<AgentSession[]> => {
    const value: unknown = Reflect.get(bridge, "listSessions");
    const other =
      typeof value === "function"
        ? ((await (value as () => Promise<AgentSession[]>).apply(bridge, [])) ?? [])
        : [];
    const terminal = await agents.listSessions();
    const seen = new Set(other.map((session) => session.id));
    return [...other, ...terminal.filter((session) => !seen.has(session.id))].sort(
      (left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0),
    );
  };
  const createSession = (input: CreateSessionInput): Promise<AgentSession> => {
    if (input?.runtime === "herdr") {
      const normalized = {
        ...input,
        title: input.title?.trim() ? input.title : input.agentKind ?? "shell",
      };
      return agents.createSession(normalized);
    }
    return callBridge("createSession", [input]) as Promise<AgentSession>;
  };
  const onEvent = (listener: (event: AgentEvent) => void): (() => void) => {
    const fromBridge = bridge.onEvent(listener);
    const fromAgents = agents.onEvent(listener);
    return () => {
      fromBridge();
      fromAgents();
    };
  };
  const own: Record<string, unknown> = {
    watchTranscripts,
    resolveToolCall,
    sessionOfTool,
    hiddenFromRemote,
    listSessions,
    createSession,
    onEvent,
  };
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
