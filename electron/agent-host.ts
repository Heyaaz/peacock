import type {
  AgentSession,
  ArtifactContent,
  BackendConnection,
  ContextBreakdown,
  RuntimeModeId,
  SessionTreeEntry,
  SessionUsageStats,
  SubagentMessage,
  CreateSessionInput,
  DiffSnapshot,
  EffectiveRuntimeState,
  GeneratedFilePreview,
  GitStatusSnapshot,
  GoalOperation,
  GoalSnapshot,
  HistorySession,
  MessageDelivery,
  QueuedMessage,
  QuestionActivity,
  QuestionSubmission,
  SubagentSnapshot,
  ToolDecision,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
  WorkspaceFileIndex,
} from "../shared/agent-contract.js";
import type { ModelSettingsChange, ModelSettingsSnapshot } from "../shared/model-settings.js";
import type { GjcHostProcess } from "./gjc-host-process.js";
import type { ResolvedMessageInput, SendMessageOptions } from "./gjc-sdk-model.js";
import type { DeleteSessionOptions } from "./gjc-sdk-lifecycle.js";

export interface AgentHost {
  getConnection(): Promise<BackendConnection>;
  reconnect(): Promise<BackendConnection>;
  listSessions(): Promise<AgentSession[]>;
  createSession(input: CreateSessionInput): Promise<AgentSession>;
  renameSession(sessionId: string, title: string): Promise<void>;
  sessionTitle(sessionId: string): string | undefined;
  hideSession(sessionId: string): void;
  deleteSession(sessionId: string, options?: DeleteSessionOptions): Promise<void>;
  getTranscript(sessionId: string): Promise<TranscriptItem[]>;
  getTranscriptPage(
    sessionId: string,
    request?: TranscriptPageRequest,
  ): Promise<TranscriptPage>;
  getTranscriptChanges(sessionId: string): Promise<TranscriptChange>;
  getTranscriptRevision(sessionId: string): Promise<string | undefined>;
  watchTranscripts(sessionIds: readonly string[]): void;
  refreshSessionContext(sessionId: string): Promise<void>;
  sendMessage(
    sessionId: string,
    input: ResolvedMessageInput,
    options?: SendMessageOptions,
  ): Promise<MessageDelivery>;
  cancelRun(sessionId: string): Promise<void>;
  markSessionRead(sessionId: string): Promise<void>;
  dispose(): void;
}

export interface AgentQueueFacet {
  steerSession(
    sessionId: string,
    input: ResolvedMessageInput,
    options?: { echo?: boolean },
  ): Promise<MessageDelivery>;
  queueFollowUp(
    sessionId: string,
    input: ResolvedMessageInput,
  ): Promise<MessageDelivery>;
  listQueuedMessages(sessionId: string): Promise<QueuedMessage[]>;
  flushQueuedNow(sessionId: string): Promise<boolean>;
}

export interface AgentApprovalFacet {
  toolDecisionInfo(
    toolId: string,
    decision: ToolDecision,
  ): { name: string; requiresConfirmation: boolean };
  resolveToolCall(toolId: string, decision: ToolDecision): Promise<void>;
}

export interface AgentQuestionFacet {
  listPendingQuestions(sessionId: string): Promise<QuestionActivity[]>;
  answerQuestion(
    sessionId: string,
    gateId: string,
    submission: QuestionSubmission,
    idempotencyKey: string,
  ): Promise<void>;
}

export interface AgentGoalFacet {
  getGoal(sessionId: string): Promise<GoalSnapshot>;
  operateGoal(sessionId: string, operation: GoalOperation): Promise<GoalSnapshot>;
  endWorkflow(sessionId: string, skill: string): Promise<GoalSnapshot>;
}

export interface AgentModelFacet {
  setSessionConfig(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void>;
  cycleThinking(sessionId: string): Promise<string | undefined>;
  refreshRuntimeState(sessionId: string): Promise<EffectiveRuntimeState>;
}

export interface AgentAssistFacet {
  askSideQuestion(sessionId: string, question: string): Promise<string>;
  suggestNextInput(sessionId: string): Promise<string | null>;
  compactSession(sessionId: string): Promise<void>;
  controlRetry(sessionId: string, action: "now" | "abort"): Promise<void>;
  listSubagents(sessionId: string): Promise<SubagentSnapshot[]>;
}

export interface AgentHistoryFacet {
  listHistorySessions(): Promise<HistorySession[]>;
  openHistorySession(sessionId: string): Promise<AgentSession>;
  resumeSession(sessionId: string): Promise<AgentSession>;
  forkSession(input: {
    sourceSessionId: string;
    title?: string;
    entryId?: string;
  }): Promise<AgentSession>;
  sessionHostElsewhere(
    sessionId: string,
    options?: { reuseUnchangedIndex?: boolean },
  ): Promise<GjcHostProcess | undefined>;
}

export interface AgentWorkspaceFacet {
  getDiff(sessionId: string): Promise<DiffSnapshot>;
  readArtifact(sessionId: string, artifactId: string): Promise<ArtifactContent>;
  previewFile(
    sessionId: string,
    requestedPath: string,
  ): Promise<GeneratedFilePreview>;
  listWorkspaceFiles(sessionId: string): Promise<WorkspaceFileIndex>;
  resolveWorkspaceFile(sessionId: string, relativePath: string): Promise<string>;
  getGitStatus(sessionId: string): Promise<GitStatusSnapshot>;
  stageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot>;
  unstageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot>;
  commitChanges(sessionId: string, message: string): Promise<GitStatusSnapshot>;
  pushChanges(sessionId: string): Promise<GitStatusSnapshot>;
  sessionWorktreePath(sessionId: string): Promise<string | undefined>;
}

export type AgentFacets = AgentQueueFacet &
  AgentApprovalFacet &
  AgentQuestionFacet &
  AgentGoalFacet &
  AgentModelFacet &
  AgentAssistFacet &
  AgentHistoryFacet &
  AgentWorkspaceFacet;

export type FullAgentHost = AgentHost & AgentFacets;

export interface AgentExtrasFacet {
  getContextBreakdown(sessionId: string): Promise<ContextBreakdown | null>;
  cancelSubagent(sessionId: string, subagentId: string): Promise<boolean>;
  steerSubagent(sessionId: string, subagentId: string, message: string): Promise<void>;
  getSubagentMessages(sessionId: string, subagentId: string): Promise<SubagentMessage[]>;
  promoteQueuedMessage(sessionId: string, text: string): Promise<boolean>;
  removeQueuedMessage(sessionId: string, text: string, mode: QueuedMessage["mode"]): Promise<boolean>;
  setRuntimeMode(sessionId: string, mode: RuntimeModeId, enabled: boolean): Promise<void>;
  getSessionStats(sessionId: string): Promise<SessionUsageStats>;
  getModelSettings(sessionId: string): Promise<ModelSettingsSnapshot>;
  updateModelSettings(sessionId: string, change: ModelSettingsChange): Promise<ModelSettingsSnapshot>;
  exportSessionHtml(sessionId: string, outputPath: string): Promise<string>;
  getSessionTree(sessionId: string): Promise<SessionTreeEntry[]>;
  navigateSessionTree(sessionId: string, entryId: string): Promise<string>;
  abortUserShell(sessionId: string): Promise<void>;
  sendFirstMessage(
    sessionId: string,
    input: ResolvedMessageInput,
    options?: { timeoutMs?: number },
  ): Promise<MessageDelivery>;
}

export type RoutingAgentHost = FullAgentHost & AgentExtrasFacet;

export type AgentRuntimeController = AgentHost &
  Partial<AgentFacets> &
  Partial<AgentExtrasFacet> & {
    hiddenFromRemote?(sessionId: string): boolean;
    sessionOfTool?(toolId: string): string | undefined;
    sendWhenReady?(
      sessionId: string,
      text: string,
      options?: { timeoutMs?: number },
    ): Promise<MessageDelivery>;
  };

export class AgentUnsupportedError extends Error {
  readonly code = "unsupported";

  constructor(
    readonly operation: string,
    readonly sessionId?: string,
  ) {
    super(
      sessionId
        ? `This session does not support ${operation}`
        : `This runtime does not support ${operation}`,
    );
    this.name = "AgentUnsupportedError";
  }
}
