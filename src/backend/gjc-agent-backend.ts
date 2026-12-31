import type { AgentBackend } from "./agent-backend";
import type {
  AgentEvent,
  AgentSession,
  BackendConnection,
  CreateSessionInput,
  MessageInput,
  GjcDesktopBridge,
  ToolDecision,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
} from "./types";
import type {
  ArtifactContent,
  DiffSnapshot,
  EffectiveRuntimeState,
  GeneratedFilePreview,
  GitStatusSnapshot,
  GoalOperation,
  GoalSnapshot,
  HistorySession,
  MessageDelivery,
  QueuedMessage,
  QuestionSubmission,
  SessionRemovalResult,
  SubagentSnapshot,
} from "../../shared/agent-contract";
import type {
  ContextBreakdown,
  DelegationBoard,
  ForkSessionInput,
  RuntimeModeId,
  SessionTreeEntry,
  SessionUsageStats,
  SubagentMessage,
} from "../../shared/agent-contract";
import {
  isTerminalSessionId,
  type TerminalDesktopBridge,
} from "../../shared/terminal-ipc";
import type {
  PullRequestInput,
  PullRequestQuery,
  PullRequestStatus,
} from "../../shared/pull-request";
import type { GithubPullSummary } from "../../shared/repo-ipc";
import type { DiffScope } from "../../shared/turn-diff";
import type { ModelSettingsChange, ModelSettingsScope, ModelSettingsSnapshot } from "../../shared/model-settings";
import type { HandoffResult, HandoffSessionInput } from "../../shared/provider-handoff";
import { StreamDeltaCoalescer } from "./stream-delta-coalescer";

export class GjcAgentBackend implements AgentBackend {
  private readonly bridge: GjcDesktopBridge;
  private readonly terminal: TerminalDesktopBridge | undefined;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly unsubscribeBridge: () => void;
  private readonly coalescer = new StreamDeltaCoalescer((event) => {
    this.emit(event);
  });
  private disposed = false;

  constructor(bridge: GjcDesktopBridge, terminal?: TerminalDesktopBridge) {
    this.bridge = bridge;
    this.terminal = terminal;
    this.unsubscribeBridge = bridge.onEvent((event) => {
      this.coalescer.receive(event);
    });
  }

  get terminalSessions(): boolean {
    return Boolean(this.terminal);
  }

  get handoffSessions(): boolean {
    return typeof this.bridge.handoffSession === "function";
  }

  get delegations(): DelegationBoard | undefined {
    return this.bridge.delegations;
  }

  private emit(event: AgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  getConnection(): Promise<BackendConnection> {
    return this.bridge.getConnection();
  }

  async listSessions(): Promise<AgentSession[]> {
    const [sessions, terminals] = await Promise.all([
      this.bridge.listSessions(),
      this.terminal?.listSessions().catch(() => []) ?? [],
    ]);
    const terminalIds = new Set(terminals.map((session) => session.id));
    return [...sessions.filter((session) => !terminalIds.has(session.id)), ...terminals];
  }

  createSession(input: CreateSessionInput): Promise<AgentSession> {
    if (input.runtime === "herdr") {
      if (!this.terminal) return Promise.reject(new Error("Terminal sessions need the desktop app"));
      return this.terminal.createSession({
        title: input.title ?? "",
        workspace: input.workspace,
        ...(input.agentKind ? { agentKind: input.agentKind } : {}),
        ...(input.launch ? { launch: input.launch } : {}),
        ...(input.isolation === "worktree" ? { isolation: "worktree" as const } : {}),
        ...(input.worktreeBranch ? { worktreeBranch: input.worktreeBranch } : {}),
        ...(input.orchestrator ? { orchestrator: true } : {}),
      });
    }
    if (input.runtime !== "gjc" && input.runtime !== "omp-rpc" && input.runtime !== "antigravity-acp")
      return Promise.reject(new Error("Hermes is not connected yet"));
    return this.bridge.createSession(input);
  }
  handoffSession(input: HandoffSessionInput): Promise<HandoffResult> {
    return this.bridge.handoffSession(input);
  }
  forkSession(input: ForkSessionInput): Promise<AgentSession> {
    return this.bridge.forkSession(input);
  }

  renameSession(sessionId: string, title: string): Promise<void> {
    if (this.terminal && isTerminalSessionId(sessionId))
      return this.terminal.renameSession(sessionId, title);
    return this.bridge.renameSession(sessionId, title);
  }

  resumeSession(sessionId: string): Promise<AgentSession> {
    return this.bridge.resumeSession(sessionId);
  }

  listHistorySessions(): Promise<HistorySession[]> {
    return this.bridge.listHistorySessions();
  }

  openHistorySession(sessionId: string): Promise<AgentSession> {
    return this.bridge.openHistorySession(sessionId);
  }

  confirmSessionRemoval(sessionId: string, action: "delete" | "hide"): Promise<boolean> {
    if (this.terminal && isTerminalSessionId(sessionId))
      return this.terminal.confirmSessionRemoval(sessionId);
    return this.bridge.confirmSessionRemoval(sessionId, action);
  }

  deleteSession(sessionId: string): Promise<SessionRemovalResult | void> {
    if (this.terminal && isTerminalSessionId(sessionId))
      return this.terminal.deleteSession(sessionId);
    return this.bridge.deleteSession(sessionId);
  }

  hideSession(sessionId: string): Promise<void> {
    if (this.terminal && isTerminalSessionId(sessionId))
      return this.terminal.deleteSession(sessionId).then(() => undefined);
    return this.bridge.hideSession(sessionId);
  }

  getTranscript(sessionId: string): Promise<TranscriptItem[]> {
    return this.bridge.getTranscript(sessionId);
  }

  getTranscriptPage(sessionId: string, request?: TranscriptPageRequest): Promise<TranscriptPage> {
    return this.bridge.getTranscriptPage(sessionId, request);
  }

  getTranscriptChanges(sessionId: string): Promise<TranscriptChange> {
    return this.bridge.getTranscriptChanges(sessionId);
  }

  getTranscriptRevision(sessionId: string): Promise<string | undefined> {
    return this.bridge.getTranscriptRevision(sessionId);
  }

  watchTranscripts(sessionIds: readonly string[]): void {
    this.bridge.watchTranscripts(sessionIds);
  }

  refreshSessionContext(sessionId: string): Promise<void> {
    return this.bridge.refreshSessionContext(sessionId);
  }

  setSessionConfig(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void> {
    return this.bridge.setSessionConfig(sessionId, configId, value);
  }

  cycleThinking(sessionId: string): Promise<string | undefined> {
    return this.bridge.cycleThinking(sessionId);
  }

  askSideQuestion(sessionId: string, question: string): Promise<string> {
    return this.bridge.askSideQuestion(sessionId, question);
  }

  suggestNextInput(sessionId: string): Promise<string | null> {
    return this.bridge.suggestNextInput(sessionId);
  }

  controlRetry(sessionId: string, action: "now" | "abort"): Promise<void> {
    return this.bridge.controlRetry(sessionId, action);
  }

  compactSession(sessionId: string): Promise<void> {
    return this.bridge.compactSession(sessionId);
  }

  getContextBreakdown(sessionId: string): Promise<ContextBreakdown | null> {
    return this.bridge.getContextBreakdown(sessionId);
  }

  cancelSubagent(sessionId: string, subagentId: string): Promise<boolean> {
    return this.bridge.cancelSubagent(sessionId, subagentId);
  }

  steerSubagent(sessionId: string, subagentId: string, message: string): Promise<void> {
    return this.bridge.steerSubagent(sessionId, subagentId, message);
  }

  getSubagentMessages(sessionId: string, subagentId: string): Promise<SubagentMessage[]> {
    return this.bridge.getSubagentMessages(sessionId, subagentId);
  }

  promoteQueuedMessage(sessionId: string, text: string): Promise<boolean> {
    return this.bridge.promoteQueuedMessage(sessionId, text);
  }

  removeQueuedMessage(sessionId: string, text: string, mode: QueuedMessage["mode"]): Promise<boolean> {
    return this.bridge.removeQueuedMessage(sessionId, text, mode);
  }

  setRuntimeMode(sessionId: string, mode: RuntimeModeId, enabled: boolean): Promise<void> {
    return this.bridge.setRuntimeMode(sessionId, mode, enabled);
  }

  getSessionStats(sessionId: string): Promise<SessionUsageStats> {
    return this.bridge.getSessionStats(sessionId);
  }

  getModelSettings(sessionId: string, scope?: ModelSettingsScope): Promise<ModelSettingsSnapshot> {
    return this.bridge.getModelSettings(sessionId, scope);
  }

  updateModelSettings(sessionId: string, change: ModelSettingsChange, scope?: ModelSettingsScope): Promise<ModelSettingsSnapshot> {
    return this.bridge.updateModelSettings(sessionId, change, scope);
  }

  exportSessionHtml(sessionId: string): Promise<string | null> {
    return this.bridge.exportSessionHtml(sessionId);
  }

  getSessionTree(sessionId: string): Promise<SessionTreeEntry[]> {
    return this.bridge.getSessionTree(sessionId);
  }

  navigateSessionTree(sessionId: string, entryId: string): Promise<string> {
    return this.bridge.navigateSessionTree(sessionId, entryId);
  }

  abortUserShell(sessionId: string): Promise<void> {
    return this.bridge.abortUserShell(sessionId);
  }

  queueFollowUp(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    return this.bridge.queueFollowUp(sessionId, input);
  }

  listQueuedMessages(sessionId: string): Promise<QueuedMessage[]> {
    return this.bridge.listQueuedMessages(sessionId);
  }

  flushQueuedNow(sessionId: string): Promise<boolean> {
    return this.bridge.flushQueuedNow(sessionId);
  }

  steerSession(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    return this.bridge.steerSession(sessionId, input);
  }

  sendMessage(
    sessionId: string,
    input: MessageInput,
  ): Promise<MessageDelivery> {
    return this.bridge.sendMessage(sessionId, input);
  }

  cancelRun(sessionId: string): Promise<void> {
    return this.bridge.cancelRun(sessionId);
  }

  resolveToolCall(toolId: string, decision: ToolDecision): Promise<void> {
    return this.bridge.resolveToolCall(toolId, decision);
  }

  answerQuestion(
    sessionId: string,
    gateId: string,
    submission: QuestionSubmission,
    idempotencyKey: string,
  ): Promise<void> {
    return this.bridge.answerQuestion(sessionId, gateId, submission, idempotencyKey);
  }

  markSessionRead(sessionId: string): Promise<void> {
    return this.bridge.markSessionRead(sessionId);
  }
  getDiff(sessionId: string, options?: { scope: DiffScope }): Promise<DiffSnapshot> {
    return options ? this.bridge.getDiff(sessionId, options) : this.bridge.getDiff(sessionId);
  }
  readArtifact(
    sessionId: string,
    artifactId: string,
  ): Promise<ArtifactContent> {
    return this.bridge.readArtifact(sessionId, artifactId);
  }
  previewFile(
    sessionId: string,
    filePath: string,
  ): Promise<GeneratedFilePreview> {
    return this.bridge.previewFile(sessionId, filePath);
  }
  getGoal(sessionId: string): Promise<GoalSnapshot> {
    return this.bridge.getGoal(sessionId);
  }
  operateGoal(
    sessionId: string,
    operation: GoalOperation,
  ): Promise<GoalSnapshot> {
    return this.bridge.operateGoal(sessionId, operation);
  }
  endWorkflow(sessionId: string, skill: string): Promise<GoalSnapshot> {
    return this.bridge.endWorkflow(sessionId, skill);
  }
  listSubagents(sessionId: string): Promise<SubagentSnapshot[]> {
    return this.bridge.listSubagents(sessionId);
  }
  refreshRuntimeState(sessionId: string): Promise<EffectiveRuntimeState> {
    return this.bridge.refreshRuntimeState(sessionId);
  }
  reconnect(): Promise<BackendConnection> {
    return this.bridge.reconnect();
  }
  getGitStatus(sessionId: string): Promise<GitStatusSnapshot> {
    return this.bridge.getGitStatus(sessionId);
  }
  stageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    return this.bridge.stageFiles(sessionId, paths);
  }
  unstageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    return this.bridge.unstageFiles(sessionId, paths);
  }
  commitChanges(
    sessionId: string,
    message: string,
  ): Promise<GitStatusSnapshot> {
    return this.bridge.commitChanges(sessionId, message);
  }
  pushChanges(sessionId: string): Promise<GitStatusSnapshot> {
    return this.bridge.pushChanges(sessionId);
  }
  findPullRequest(sessionId: string): Promise<PullRequestQuery<PullRequestStatus>> {
    return this.bridge.findPullRequest(sessionId);
  }
  createPullRequest(
    sessionId: string,
    input: PullRequestInput,
  ): Promise<PullRequestQuery<GithubPullSummary>> {
    return this.bridge.createPullRequest(sessionId, input);
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    if (this.disposed) throw new Error("GJC backend is disposed");
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeBridge();
    this.coalescer.dispose();
    this.listeners.clear();
  }
}
