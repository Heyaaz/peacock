import type {
  AgentEvent,
  AgentSession,
  BackendConnection,
  CreateSessionInput,
  MessageInput,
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
  TrustAnswer,
  TrustDecision,
  WorkspaceFileIndex,
} from "../../shared/agent-contract";
import type { ModelUsageDesktopBridge } from "../../shared/model-usage";
import type { ModelSettingsChange, ModelSettingsScope, ModelSettingsSnapshot } from "../../shared/model-settings";
import type { BackendAction } from "./backend-actions";
import type { RemoteAccessBridge, RemoteTerminalBridge } from "../../shared/remote-protocol";
import type {
  PullRequestInput,
  PullRequestQuery,
  PullRequestStatus,
} from "../../shared/pull-request";
import type { GithubPullSummary } from "../../shared/repo-ipc";
import type { DiffScope } from "../../shared/turn-diff";
import type { HandoffResult, HandoffSessionInput } from "../../shared/provider-handoff";
import type {
  RemoteSessionRoot,
  SessionDirectoryListing,
  SessionFileContent,
} from "../../shared/remote-mobile";
import type { GlobalSearchResult } from "../../shared/productivity-ipc";
import type { SessionSearchHit } from "../../shared/session-search";
import type { RemoteStartableAgent } from "../../shared/remote-agents";

export interface AgentBackend {
  readonly remoteAccess?: RemoteAccessBridge;
  readonly usage?: ModelUsageDesktopBridge;
  readonly unsupportedActions?: ReadonlySet<BackendAction>;
  readonly terminalSessions?: boolean;
  readonly handoffSessions?: boolean;
  readonly delegations?: DelegationBoard;
  listSessionRoots?(): Promise<RemoteSessionRoot[]>;
  listStartableAgents?(): Promise<RemoteStartableAgent[] | null>;
  listSessionFiles?(sessionId: string, directory: string): Promise<SessionDirectoryListing>;
  readSessionFile?(sessionId: string, path: string): Promise<SessionFileContent>;
  listMentionFiles?(sessionId: string): Promise<WorkspaceFileIndex>;
  searchTranscripts?(query: string, limit?: number): Promise<GlobalSearchResult[]>;
  searchSessions?(query: string, limit?: number): Promise<SessionSearchHit[]>;
  readonly remoteTerminals?: RemoteTerminalBridge;
  getConnection(): Promise<BackendConnection>;
  listSessions(): Promise<AgentSession[]>;
  createSession(input: CreateSessionInput): Promise<AgentSession>;
  handoffSession(input: HandoffSessionInput): Promise<HandoffResult>;
  forkSession(input: ForkSessionInput): Promise<AgentSession>;
  resumeSession(sessionId: string): Promise<AgentSession>;
  listHistorySessions(): Promise<HistorySession[]>;
  openHistorySession(sessionId: string): Promise<AgentSession>;
  renameSession(sessionId: string, title: string): Promise<void>;
  confirmSessionRemoval(sessionId: string, action: "delete" | "hide"): Promise<boolean>;
  deleteSession(sessionId: string): Promise<SessionRemovalResult | void>;
  hideSession(sessionId: string): Promise<void>;
  getTranscript(sessionId: string): Promise<TranscriptItem[]>;
  getTranscriptPage(sessionId: string, request?: TranscriptPageRequest): Promise<TranscriptPage>;
  getTranscriptChanges?(sessionId: string): Promise<TranscriptChange>;
  getTranscriptRevision?(sessionId: string): Promise<string | undefined>;
  watchTranscripts?(sessionIds: readonly string[]): void;
  refreshSessionContext?(sessionId: string): Promise<void>;
  setSessionConfig(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void>;
  cycleThinking(sessionId: string): Promise<string | undefined>;
  askSideQuestion?(sessionId: string, question: string): Promise<string>;
  suggestNextInput?(sessionId: string): Promise<string | null>;
  controlRetry?(sessionId: string, action: "now" | "abort"): Promise<void>;
  compactSession(sessionId: string): Promise<void>;
  getContextBreakdown?(sessionId: string): Promise<ContextBreakdown | null>;
  cancelSubagent?(sessionId: string, subagentId: string): Promise<boolean>;
  steerSubagent?(sessionId: string, subagentId: string, message: string): Promise<void>;
  getSubagentMessages?(sessionId: string, subagentId: string): Promise<SubagentMessage[]>;
  promoteQueuedMessage?(sessionId: string, text: string): Promise<boolean>;
  removeQueuedMessage?(sessionId: string, text: string, mode: QueuedMessage["mode"]): Promise<boolean>;
  setRuntimeMode?(sessionId: string, mode: RuntimeModeId, enabled: boolean): Promise<void>;
  getSessionStats?(sessionId: string): Promise<SessionUsageStats>;
  getModelSettings?(sessionId: string, scope?: ModelSettingsScope): Promise<ModelSettingsSnapshot>;
  updateModelSettings?(sessionId: string, change: ModelSettingsChange, scope?: ModelSettingsScope): Promise<ModelSettingsSnapshot>;
  exportSessionHtml?(sessionId: string): Promise<string | null>;
  getSessionTree?(sessionId: string): Promise<SessionTreeEntry[]>;
  navigateSessionTree?(sessionId: string, entryId: string): Promise<string>;
  abortUserShell?(sessionId: string): Promise<void>;
  queueFollowUp(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  listQueuedMessages(sessionId: string): Promise<QueuedMessage[]>;
  flushQueuedNow(sessionId: string): Promise<boolean>;
  steerSession(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  sendMessage(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  cancelRun(sessionId: string): Promise<void>;
  resolveToolCall(toolId: string, decision: ToolDecision): Promise<void>;
  answerQuestion(
    sessionId: string,
    gateId: string,
    submission: QuestionSubmission,
    idempotencyKey: string,
  ): Promise<void>;
  answerTrust?(sessionId: string, promptId: string, decision: TrustDecision): Promise<TrustAnswer>;
  markSessionRead(sessionId: string): Promise<void>;
  getDiff(sessionId: string, options?: { scope: DiffScope }): Promise<DiffSnapshot>;
  readArtifact(sessionId: string, artifactId: string): Promise<ArtifactContent>;
  previewFile(
    sessionId: string,
    filePath: string,
  ): Promise<GeneratedFilePreview>;
  getGoal(sessionId: string): Promise<GoalSnapshot>;
  operateGoal(
    sessionId: string,
    operation: GoalOperation,
  ): Promise<GoalSnapshot>;
  endWorkflow(sessionId: string, skill: string): Promise<GoalSnapshot>;
  listSubagents(sessionId: string): Promise<SubagentSnapshot[]>;
  refreshRuntimeState(sessionId: string): Promise<EffectiveRuntimeState>;
  reconnect(): Promise<BackendConnection>;
  getGitStatus(sessionId: string): Promise<GitStatusSnapshot>;
  stageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot>;
  unstageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot>;
  commitChanges(sessionId: string, message: string): Promise<GitStatusSnapshot>;
  pushChanges(sessionId: string): Promise<GitStatusSnapshot>;
  findPullRequest?(sessionId: string): Promise<PullRequestQuery<PullRequestStatus>>;
  createPullRequest?(
    sessionId: string,
    input: PullRequestInput,
  ): Promise<PullRequestQuery<GithubPullSummary>>;
  subscribe(listener: (event: AgentEvent) => void): () => void;
  dispose(): void;
}
