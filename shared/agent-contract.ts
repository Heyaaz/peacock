import type { AppUpdateInstallResult, AppUpdateStatus } from "./app-update.js";
import type { SystemInfo, WorkspaceInspection } from "./settings-ipc.js";
import type { DesktopIntegrationPreferences } from "./desktop-integration.js";
import type { CommandRuleMatch, ProjectCommandRules } from "./command-rules.js";
import type { ProjectSettings, ProjectSettingsEntry } from "./project-settings.js";
import type { EnvironmentReport } from "./environment-check.js";
import type { GjcSetting, GjcSettingChange } from "./gjc-settings.js";
import type { QuickInputShortcutStatus } from "./quick-input.js";
import type { AgentLaunchOptions } from "./agent-launch.js";
import type { PullRequestInput, PullRequestQuery, PullRequestStatus } from "./pull-request.js";
import type { UsageReport, UsageReportQuery } from "./usage-report.js";
import type { DiffScope, TurnDiffState } from "./turn-diff.js";
import type { GithubPullSummary } from "./repo-ipc.js";
import type { HandoffResult, HandoffSessionInput } from "./provider-handoff.js";
import type { ModelSettingsChange, ModelSettingsScope, ModelSettingsSnapshot } from "./model-settings.js";
import type { DelegationRecord } from "./delegation.js";

export type RuntimeKind = "gjc" | "hermes" | "herdr" | "omp-rpc" | "antigravity-acp";

export function normalizeRuntimeKind(value: unknown): RuntimeKind | undefined {
  if (value === "terminal") return "herdr";
  return value === "gjc" ||
    value === "herdr" ||
    value === "hermes" ||
    value === "omp-rpc" ||
    value === "antigravity-acp"
    ? value
    : undefined;
}

export function runsInTerminal(session: Pick<AgentSession, "runtime" | "agentKind">): boolean {
  if (session.runtime === "omp-rpc" || session.runtime === "antigravity-acp") return false;
  return session.runtime === "herdr" || (session.runtime as string) === "terminal" || (session.agentKind !== undefined && session.agentKind !== "gjc");
}

export const AGENT_KIND_IDS = ["claude", "omp", "codex", "antigravity", "gjc", "shell"] as const;

export type AgentKindId = (typeof AGENT_KIND_IDS)[number];

export function isAgentKindId(value: unknown): value is AgentKindId {
  return (
    typeof value === "string" &&
    (AGENT_KIND_IDS as readonly string[]).includes(value)
  );
}

export type SessionSurface = "chat" | "terminal";

export interface SessionCapabilities {
  send: boolean;
  cancel: boolean;
  approvals: boolean;
  questions: boolean;
  goal: boolean;
  compact: boolean;
  sideQuestion: boolean;
  suggestion: boolean;
  modelConfig: boolean;
  thinking: boolean;
  fork: boolean;
  git: boolean;
  attachments: boolean;
  streaming: boolean;
  contextBreakdown: boolean;
  subagentControl: boolean;
  queueEdit: boolean;
  runtimeModes: boolean;
  exportHtml: boolean;
  sessionTree: boolean;
  userShell: boolean;
  retryNow?: boolean;
}

function uniformCapabilities(value: boolean): SessionCapabilities {
  return {
    send: value,
    cancel: value,
    approvals: value,
    questions: value,
    goal: value,
    compact: value,
    sideQuestion: value,
    suggestion: value,
    modelConfig: value,
    thinking: value,
    fork: value,
    git: value,
    attachments: value,
    streaming: value,
    contextBreakdown: value,
    subagentControl: value,
    queueEdit: value,
    runtimeModes: value,
    exportHtml: value,
    sessionTree: value,
    userShell: value,
  };
}

export const SESSION_CAPABILITY_KEYS: readonly (keyof SessionCapabilities)[] =
  Object.keys(uniformCapabilities(false)) as (keyof SessionCapabilities)[];

const LATER_CAPABILITIES = {
  contextBreakdown: false,
  subagentControl: false,
  queueEdit: false,
  runtimeModes: false,
  exportHtml: false,
  sessionTree: false,
  userShell: false,
} satisfies Partial<SessionCapabilities>;

function runtimeCapabilities(runtime: unknown): SessionCapabilities {
  switch (runtime) {
    case "gjc":
    case "hermes":
      return { ...uniformCapabilities(true), ...LATER_CAPABILITIES };
    default:
      return uniformCapabilities(false);
  }
}

export function capabilitiesOf(
  session: Pick<AgentSession, "runtime" | "capabilities">,
): SessionCapabilities {
  const capabilities = runtimeCapabilities(session.runtime);
  const reported: unknown = session.capabilities;
  if (!reported || typeof reported !== "object" || Array.isArray(reported))
    return capabilities;
  for (const key of SESSION_CAPABILITY_KEYS) {
    const value = (reported as Record<string, unknown>)[key];
    if (typeof value === "boolean") capabilities[key] = value;
  }
  const retryNow = (reported as Record<string, unknown>).retryNow;
  if (typeof retryNow === "boolean") capabilities.retryNow = retryNow;
  return capabilities;
}

export type SessionStatus =
  "starting" | "idle" | "running" | "waiting" | "failed" | "unknown";

export type TerminalStartup = "starting" | "needs-answer" | "failed" | "cancelled";

export interface TrustPrompt {
  id: string;
  path: string;
  repository?: true;
  workspace?: string;
}

export type TrustDecision = "trust" | "cancel";

export type TrustAnswer = "trusted" | "cancelled" | "stale" | "answer-on-host";

export type ConnectionState =
  "connecting" | "connected" | "disconnected" | "error";

export type GjcPermissionHandling = "prompt" | "auto" | "always-allow";

export type NotificationCategory =
  | "completed"
  | "permission"
  | "failed"
  | "message";

export const NOTIFICATION_SOUNDS = [
  "default",
  "none",
  "Glass",
  "Ping",
  "Pop",
  "Submarine",
] as const;

export type NotificationSound = (typeof NOTIFICATION_SOUNDS)[number];

export interface NotificationEventPreference {
  enabled: boolean;
  sound: NotificationSound;
}

export type NotificationPreferences = Record<
  NotificationCategory,
  NotificationEventPreference
>;

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  completed: { enabled: true, sound: "default" },
  permission: { enabled: true, sound: "default" },
  failed: { enabled: true, sound: "default" },
  message: { enabled: true, sound: "none" },
};

const NOTIFICATION_KEYS: readonly NotificationCategory[] = [
  "completed",
  "permission",
  "failed",
  "message",
];

export function parseNotificationPreferences(
  value: unknown,
): NotificationPreferences {
  const candidate =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const parsed = {} as NotificationPreferences;
  for (const key of NOTIFICATION_KEYS) {
    const raw =
      candidate[key] && typeof candidate[key] === "object"
        ? (candidate[key] as Record<string, unknown>)
        : {};
    const sound = NOTIFICATION_SOUNDS.includes(raw.sound as NotificationSound)
      ? (raw.sound as NotificationSound)
      : DEFAULT_NOTIFICATION_PREFERENCES[key].sound;
    parsed[key] = {
      enabled:
        typeof raw.enabled === "boolean"
          ? raw.enabled
          : DEFAULT_NOTIFICATION_PREFERENCES[key].enabled,
      sound,
    };
  }
  return parsed;
}

export function notificationDelivery(
  preference: NotificationEventPreference,
): { silent: boolean; sound?: string } {
  if (preference.sound === "none") return { silent: true };
  if (preference.sound === "default") return { silent: false };
  return { silent: false, sound: preference.sound };
}

export type ToolViewMode = "reader" | "basic" | "reasoning" | "detailed";

export type UiLanguage = "ko" | "en";

export const DEFAULT_TOOL_VIEW_MODE: ToolViewMode = "reader";

export function isToolViewMode(value: unknown): value is ToolViewMode {
  return (
    value === "reader" ||
    value === "basic" ||
    value === "reasoning" ||
    value === "detailed"
  );
}

export interface NewSessionChoice {
  agentKind: AgentKindId;
  surface: SessionSurface;
}

export interface AgentPreferences {
  executable?: string;
  launch?: AgentLaunchOptions;
  promptSuggestions?: boolean;
  todoReminder?: boolean;
}

export type AgentPreferencesMap = Partial<Record<AgentKindId, AgentPreferences>>;

export function gjcExecutableOf(
  preferences: Pick<AgentControlPreferences, "agents">,
  environment: Record<string, string | undefined> = {},
): string {
  return environment.GJC_BIN || preferences.agents?.gjc?.executable || "";
}

export interface AgentControlPreferences {
  workspace: string;
  workspaceLabel: string;
  modelPreset: string;
  permissionHandling: GjcPermissionHandling;
  agents: AgentPreferencesMap;
  notificationPreferences: NotificationPreferences;
  desktopIntegration: DesktopIntegrationPreferences;
  language: UiLanguage;
  toolViewMode: ToolViewMode;
  runningSubmission: "queue" | "steer";
  newSession?: NewSessionChoice;
  thoughtsExpanded: boolean;
}

export const DEFAULT_MODEL_PRESET = "codex-medium";

export const BUILT_IN_MODEL_PRESETS = [
  "codex-eco",
  DEFAULT_MODEL_PRESET,
  "codex-pro",
] as const;

export interface BackendConnection {
  state: ConnectionState;
  backend: RuntimeKind | "mock";
  label: string;
  detail: string;
  workspace: string;
  modelPreset?: string;
  version?: string;
  generation?: number;
}

export type SessionOwnership = "gajae" | "external" | "available";
export type SessionAttachment =
  "attached" | "attachable" | "terminal-only" | "recovering";

export interface ManagedWorktree {
  sourceWorkspace: string;
  path: string;
  branch: string;
  managed: true;
  createdBranch?: boolean;
}

export function parseManagedWorktree(value: unknown): ManagedWorktree | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { sourceWorkspace, path, branch, managed, createdBranch } = value as Record<string, unknown>;
  const folder = (candidate: unknown): candidate is string =>
    typeof candidate === "string" && candidate.startsWith("/") && candidate.length <= 4096 && !candidate.includes("\0");
  if (
    managed !== true ||
    !folder(sourceWorkspace) ||
    !folder(path) ||
    typeof branch !== "string" ||
    branch.length === 0 ||
    branch.length > 256
  )
    return undefined;
  return {
    sourceWorkspace,
    path,
    branch,
    managed: true,
    ...(typeof createdBranch === "boolean" ? { createdBranch } : {}),
  };
}

export interface WorktreeSetupReport {
  copyProblems?: { path: string; reason: string }[];
  setup?: { status: "failed" | "timeout" | "error"; exitCode?: number; output: string };
}

export interface WorktreeRemovalOutcome {
  status: "removed" | "kept";
  reason?: "changed" | "shared" | "failed";
  detail?: string;
  branchKept?: string;
}

export interface SessionRemovalResult {
  worktree?: WorktreeRemovalOutcome;
}

export interface EffectiveRuntimeState {
  modelProfile?: string;
  model?: string;
  thinking?: string;
  mode?: string;
  permissionHandling: GjcPermissionHandling;
  mcpServers: string[];
  skills: string[];
  rules: string[];
  tools: string[];
  gjcVersion?: string;
  refreshedAt: string;
}

export type SessionWorkLink =
  | { kind: "issue"; number: number; url: string }
  | { kind: "pull"; number: number; url: string }
  | { kind: "ci"; branch: string; url: string };

const WORK_LINK_BRANCH = /^[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?$/u;

export function parseSessionWorkLink(value: unknown): SessionWorkLink | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const url = candidate.url;
  if (typeof url !== "string" || url.length > 2048) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.hostname !== "github.com") return undefined;
  } catch {
    return undefined;
  }
  if (candidate.kind === "issue" || candidate.kind === "pull") {
    const number = candidate.number;
    if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0)
      return undefined;
    return { kind: candidate.kind, number, url };
  }
  if (candidate.kind === "ci") {
    const branch = candidate.branch;
    if (typeof branch !== "string" || branch.length > 256 || !WORK_LINK_BRANCH.test(branch))
      return undefined;
    return { kind: "ci", branch, url };
  }
  return undefined;
}

export interface SessionDirectory {
  path: string;
  branch?: string;
}

export interface AgentSession {
  id: string;
  title: string;
  subtitle: string;
  workspace: string;
  runtime: RuntimeKind;
  status: SessionStatus;
  runRevision?: number;
  updatedAt: string;
  updatedAtMs?: number;
  parentId?: string;
  pinned: boolean;
  unread: boolean;
  accent: string;
  phase?: string;
  retry?: SessionRetry;
  approvalChannel?: boolean;
  sessionAllowances?: SessionAllowance[];
  mode?: string;
  model?: string;
  modelDisplay?: string;
  thinking?: string;
  serviceTier?: string;
  usagePercent?: number;
  usagePending?: boolean;
  ownership: SessionOwnership;
  attachment: SessionAttachment;
  worktree?: ManagedWorktree;
  currentDirectory?: SessionDirectory;
  machineId?: string;
  machineName?: string;
  terminalAddress?: string;
  worktreeSetup?: WorktreeSetupReport;
  workLink?: SessionWorkLink;
  runtimeState?: EffectiveRuntimeState;
  agentKind?: AgentKindId;
  surfaces?: SessionSurface[];
  capabilities?: Partial<SessionCapabilities>;
  liveStatus?: SessionLiveStatus;
  orchestrator?: boolean;
  terminalStartup?: TerminalStartup;
  trustPrompt?: TrustPrompt;
}

export interface BackgroundJobSnapshot {
  id: string;
  type: string;
  status: string;
  elapsed?: string;
  startedAtMs?: number;
  agentId?: string;
  detail?: string;
}

export interface SessionLiveStatus {
  turnStartedAtMs?: number;
  activity?: string;
  todo?: TodoSnapshotPhase[];
  contextPercent?: number;
  contextTokens?: number;
  contextWindow?: number;
  queued?: QueuedMessage[];
  modes?: RuntimeModeState[];
  subagents?: SubagentSnapshot[];
  jobs?: BackgroundJobSnapshot[];
}

export type RuntimeModeId = "fast" | "slow" | "autoCompaction" | "autoRetry";

export interface RuntimeModeState {
  id: RuntimeModeId;
  enabled: boolean;
  inactive?: boolean;
  assumed?: boolean;
}

export interface SubagentMessage {
  role: "user" | "assistant" | "tool";
  text: string;
  tool?: string;
  error?: boolean;
}

export interface SessionUsageStats {
  costUsd: number;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; total: number };
  requests: number;
  userMessages: number;
  toolCalls: number;
  premiumRequests: number;
}

export type ContextCategoryId =
  | "systemPrompt"
  | "systemTools"
  | "systemContext"
  | "instructionFiles"
  | "skills"
  | "messages"
  | "other";

export interface ContextBreakdown {
  model?: string;
  contextWindow: number;
  usedTokens: number;
  categories: { id: ContextCategoryId; label: string; tokens: number }[];
  autoCompactBufferTokens: number;
  freeTokens: number;
  autoCompactAtTokens?: number;
  notes: string[];
}

export interface SessionRetry {
  attempt: number;
  maxAttempts?: number;
  retryAt: number;
  error?: string;
}

export function projectPathOf(
  session: Pick<AgentSession, "workspace" | "worktree">,
): string {
  const worktree = session.worktree;
  return worktree?.managed === true
    ? worktree.sourceWorkspace
    : session.workspace;
}

export interface HistorySession {
  id: string;
  title: string;
  workspace: string;
  updatedAt: string;
  messageCount: number;
  live: boolean;
  parentId?: string;
}

export interface AgentCommand {
  name: string;
  description: string;
  hint?: string;
}

export interface AgentConfigOptionValue {
  value: string;
  name: string;
  description?: string;
  group?: string;
  kind?: "model";
  catalog?: ModelCatalogFacts;
}

export interface ModelCatalogFacts {
  provider: string;
  roles?: { role: string; label: string }[];
  recent?: boolean;
  intelligence?: number;
  tokensPerSecond?: number;
  contextWindow?: number;
  cost?: { input: number; output: number };
}

export interface AgentConfigOption {
  id: string;
  name: string;
  category?: string;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options?: AgentConfigOptionValue[];
  scopes?: { id: string; name: string; enabled: boolean; current?: string }[];
}

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  token?: string;
  data: string;
}

export interface FileAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  token: string;
  label?: string;
}

export interface WorkspaceFileIndex {
  files: string[];
  truncated: boolean;
  source: "git" | "scan";
}

export interface MessageInput {
  text: string;
  images: ImageAttachment[];
  files: FileAttachment[];
}

export interface ChatMessage {
  id: string;
  kind: "message";
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  images?: ImageAttachment[];
  imageCount?: number;
  createdAt: string;
  streaming?: boolean;
}

export interface MessageUsage {
  tokens: number;
  costUsd?: number;
}

export interface ToolActivity {
  id: string;
  kind: "tool";
  sessionId: string;
  name: string;
  description: string;
  command?: string;
  status:
    | "pending"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "approval-required"
    | "approved"
    | "denied";
  createdAt: string;
  output?: string;
  inputArtifactId?: string;
  outputArtifactId?: string;
  artifactRefs?: string[];
  permissionOptions?: PermissionOption[];
  autoDecision?: CommandRuleMatch;
  diff?: string;
  targetPath?: string;
  images?: ToolImage[];
  subagents?: SubagentSnapshot[];
  durationMs?: number;
  userShell?: { excludedFromContext?: boolean };
  stoppable?: boolean;
}

export interface ToolImage {
  mimeType: string;
  dataUrl: string;
  blobId?: string;
}

export type PermissionOptionKind =
  "allow_once" | "allow_session" | "allow_always" | "reject_once" | "reject_always";

export interface PermissionOption {
  optionId: string;
  kind: PermissionOptionKind;
  name: string;
  grant?: { scope: "folder" | "target"; target?: string; files?: boolean };
}

export interface SessionAllowance {
  id: string;
  scope: "tool" | "folder" | "target";
  tool: string;
  target?: string;
  files?: boolean;
}

export const TRANSCRIPT_BODY_ARTIFACT_PREFIX = "gajae-transcript-body-";

export interface ArtifactContent {
  artifactId: string;
  text: string;
  complete: boolean;
  totalBytes: number;
}

export interface GeneratedFilePreview {
  path: string;
  name: string;
  kind: "image" | "markdown" | "text" | "html" | "pdf" | "unsupported";
  mimeType: string;
  content?: string;
  dataUrl?: string;
  size: number;
}

export interface ChangedFile {
  id: string;
  path: string;
  patch: string;
}

export interface DiffSnapshot {
  sessionId: string;
  workspace: string;
  files: ChangedFile[];
  refreshedAt: string;
  error?: string;
  scope?: DiffScope;
  turn?: TurnDiffState;
}

export interface GitFileStatus {
  path: string;
  index: string;
  workingTree: string;
}

export interface GitStatusSnapshot {
  workspace: string;
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
}

export interface McpServerSummary {
  name: string;
  scope: "user" | "project";
  type: "stdio" | "http" | "sse";
  enabled: boolean;
  status?: string;
  command?: string;
  url?: string;
}

export interface McpServerInput {
  name: string;
  scope: "user" | "project";
  type: "stdio" | "http" | "sse";
  command?: string;
  url?: string;
  args: string[];
  cwd?: string;
}

export interface SkillSummary {
  name: string;
  description: string;
  source: string;
  path?: string;
}

export interface PluginSummary {
  name: string;
  version?: string;
  source: string;
  enabled: boolean;
  enabledFeatures: string[];
}

export interface UsageModelSummary {
  model: string;
  provider: string;
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheRate: number;
  cost: number;
}

export interface UsageStats {
  requests: number;
  inputTokens: number;
  outputTokens: number;
  cacheRate: number;
  cost: number;
  models: UsageModelSummary[];
}

export interface ManagementSnapshot {
  mcpServers: McpServerSummary[];
  skills: SkillSummary[];
  plugins: PluginSummary[];
  usage: UsageStats;
  refreshedAt: string;
}

export interface NoticeActivity {
  id: string;
  kind: "notice";
  sessionId: string;
  title: string;
  content: string;
  tone: "neutral" | "success" | "warning";
  createdAt: string;
  hideTitle?: boolean;
}

export interface ThoughtActivity {
  id: string;
  kind: "thought";
  sessionId: string;
  content: string;
  createdAt: string;
  streaming: boolean;
  durationMs?: number;
}

export interface PlanActivity {
  id: string;
  kind: "plan";
  sessionId: string;
  entries: Array<{
    content: string;
    status: "pending" | "in_progress" | "completed";
  }>;
  createdAt: string;
}

export interface CompactionActivity {
  id: string;
  kind: "compaction";
  sessionId: string;
  tokensBefore: number;
  summary: string;
  shortSummary?: string;
  createdAt: string;
}

export interface BranchSummaryActivity {
  id: string;
  kind: "branch_summary";
  sessionId: string;
  summary: string;
  createdAt: string;
}

export type QuestionStatus =
  | "pending"
  | "answered"
  | "cancelled"
  | "timeout"
  | "closed"
  | "rejected";

export type QuestionGateTag = "pending" | "quarantined" | "accepted";

export interface QuestionOption {
  label: string;
  recommended?: boolean;
}

export interface CliQuestionState {
  requestId: string;
  rejectionRevision?: number;
  interaction: "selector" | "custom_editor" | "clarification_editor";
  selectedOptions: string[];
  controls: { id: string; label: string; enabled: boolean }[];
  editor?: { title: string; prefill?: string };
}

export type CliQuestionAnswer =
  | { kind: "value"; value: string }
  | { kind: "control"; controlId: string };

export interface QuestionSubmission {
  selected: string[];
  custom?: string;
  clarify?: string;
  cli?: { requestId: string; answer: CliQuestionAnswer };
}

export interface QuestionActivity {
  id: string;
  kind: "question";
  sessionId: string;
  question: string;
  options: QuestionOption[];
  multi: boolean;
  status: QuestionStatus;
  createdAt: string;
  answerable: boolean;
  tag: QuestionGateTag;
  expectedSessionId: string;
  approval?: true;
  answerSummary?: string;
  error?: string;
  runtimeTurnId?: string;
  cli?: CliQuestionState;
}

export interface TodoSnapshotTask {
  content: string;
  status?: string;
  notes?: string[];
}

export interface TodoSnapshotPhase {
  name?: string;
  tasks: TodoSnapshotTask[];
}

export interface SystemNoticeActivity {
  id: string;
  kind: "system";
  sessionId: string;
  title: string;
  content: string;
  createdAt: string;
  sourceType?: string;
  runtimeHidden?: boolean;
  skillName?: string;
  todoPhases?: TodoSnapshotPhase[];
  observedAt?: string;
}

export type TranscriptItem = (
  | ChatMessage
  | ToolActivity
  | NoticeActivity
  | ThoughtActivity
  | PlanActivity
  | CompactionActivity
  | BranchSummaryActivity
  | SystemNoticeActivity
  | QuestionActivity
) & {
  usage?: MessageUsage;
};

export type TranscriptChange =
  | { kind: "full"; items: TranscriptItem[] }
  | { kind: "patch"; items: TranscriptItem[] };

export interface TranscriptPageRequest {
  beforeId?: string;
  aroundId?: string;
}

export interface TranscriptRequestSummary {
  id: string;
  text: string;
  createdAt: string;
}

export interface TranscriptPage {
  items: TranscriptItem[];
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  firstId?: string;
  lastId?: string;
  requests: TranscriptRequestSummary[];
}

export type AgentEvent =
  | { type: "connection.updated"; connection: BackendConnection }
  | { type: "session.created"; session: AgentSession }
  | { type: "session.updated"; session: AgentSession }
  | { type: "session.deleted"; sessionId: string }
  | { type: "transcript.appended"; item: TranscriptItem; revision?: string }
  | { type: "transcript.removed"; sessionId: string; itemId: string; revision?: string }
  | { type: "transcript.invalidated"; sessionId: string }
  | { type: "transcript.synced"; sessionId: string; items: TranscriptItem[]; revision?: string }
  | {
      type: "message.delta";
      sessionId: string;
      messageId: string;
      delta: string;
      streaming: boolean;
      revision?: string;
    }
  | { type: "message.updated"; message: ChatMessage; revision?: string }
  | {
      type: "thought.delta";
      sessionId: string;
      thoughtId: string;
      delta: string;
      streaming: boolean;
      revision?: string;
    }
  | { type: "plan.updated"; plan: PlanActivity; revision?: string }
  | { type: "session.commands"; sessionId: string; commands: AgentCommand[] }
  | { type: "session.config"; sessionId: string; options: AgentConfigOption[] }
  | { type: "tool.updated"; tool: ToolActivity; revision?: string }
  | { type: "question.updated"; question: QuestionActivity; revision?: string }
  | {
      type: "session.activity";
      sessionId: string;
      title: string;
      unread: boolean;
      category: "completed" | "failed" | "permission" | "message" | "recovered";
    }
  | {
      type: "runtime.updated";
      sessionId: string;
      runtimeState: EffectiveRuntimeState;
    };

export function withTranscriptRevision(
  event: AgentEvent,
  revision: string | undefined,
): AgentEvent {
  if (revision === undefined) return event;
  switch (event.type) {
    case "transcript.appended":
    case "transcript.removed":
    case "transcript.synced":
    case "message.delta":
    case "message.updated":
    case "thought.delta":
    case "plan.updated":
    case "tool.updated":
    case "question.updated":
      return { ...event, revision };
    default:
      return event;
  }
}

export function eventSessionId(event: AgentEvent): string | undefined {
  switch (event.type) {
    case "connection.updated":
      return undefined;
    case "session.created":
    case "session.updated":
      return event.session.id;
    case "transcript.appended":
      return event.item.sessionId;
    case "transcript.invalidated":
      return event.sessionId;
    case "message.updated":
      return event.message.sessionId;
    case "plan.updated":
      return event.plan.sessionId;
    case "tool.updated":
      return event.tool.sessionId;
    case "question.updated":
      return event.question.sessionId;
    default:
      return "sessionId" in event && typeof event.sessionId === "string"
        ? event.sessionId
        : undefined;
  }
}

export interface CreateSessionInput {
  title?: string;
  workspace: string;
  runtime: RuntimeKind;
  isolation: "workspace" | "worktree";
  worktreeBranch?: string;
  worktreeBranchExisting?: boolean;
  worktreePull?: WorktreePull;
  workLink?: SessionWorkLink;
  modelPreset?: string;
  agentKind?: AgentKindId;
  surface?: SessionSurface;
  launch?: AgentLaunchOptions;
  delegation?: SessionDelegation;
  orchestrator?: boolean;
}

export interface WorkerCleanupSummary {
  sessions: number;
  worktrees: number;
  kept: number;
}

export type WorkerCleanupProgress = (done: number, total: number) => void;

export interface DelegationBoard {
  reclaimWorkers?(conductorSessionId: string, onProgress?: WorkerCleanupProgress): Promise<WorkerCleanupSummary>;
  list(): DelegationRecord[];
  onChanged(listener: (records: DelegationRecord[]) => void): () => void;
  autoWake(conductorSessionId: string): boolean;
  setAutoWake(conductorSessionId: string, enabled: boolean): Promise<void>;
  cancelWorker?(delegationId: string): Promise<void>;
}

export interface SessionDelegation {
  access: "read" | "write";
  worktree?: ManagedWorktree;
}

export interface WorktreePull {
  remote: string;
  number: number;
}

export interface ForkSessionInput {
  sourceSessionId: string;
  title?: string;
  entryId?: string;
}

export interface SessionTreeEntry {
  id: string;
  role: "user" | "assistant" | "tool" | "compaction" | "branch_summary";
  text: string;
  depth: number;
  onPath: boolean;
  current: boolean;
  label?: string;
  rewritable?: boolean;
  leafId?: string;
}

export type ToolDecisionOrigin = "remote";

export interface ToolDecision {
  optionId: string;
  comment?: string;
  rule?: { prefix: string };
}

export interface QueuedMessage {
  id: string;
  text: string;
  mode: "steer" | "followUp";
  label: string;
}

export type MessageDelivery =
  | "prompt"
  | "steer"
  | { kind: "not_executed"; detail: string; uncertain?: true };

export interface GoalSnapshot {
  enabled: boolean;
  mode?: "active" | "paused" | "complete";
  objective?: string;
  completed: number;
  total: number;
  tasks?: TodoSnapshotTask[];
  progress?: SessionProgress;
  operations?: GoalOperation[];
}

export interface SessionProgress {
  ultragoal: UltragoalProgress | null;
  workflows: WorkflowStatus[];
  omittedWorkflows: number;
}

export interface UltragoalProgress {
  objective: string;
  counts: {
    total: number;
    complete: number;
    active: number;
    pending: number;
    blocked: number;
    superseded: number;
  };
  stories: UltragoalStory[];
  omittedStories: number;
  current: { id: string; title: string } | null;
}

export interface UltragoalStory {
  id: string;
  title: string;
  status: string;
  verificationReceipt: boolean;
}

export type WorkflowChipSeverity = "info" | "warning" | "blocked" | "error" | "success";

export interface WorkflowChip {
  label: string;
  value: string | null;
  severity: WorkflowChipSeverity | null;
}

export interface WorkflowStatus {
  skill: string;
  phase: string;
  summary: string | null;
  chips: WorkflowChip[];
  verdict: string | null;
}

export interface SubagentSnapshot {
  id: string;
  label: string;
  status: "running" | "completed" | "failed" | "waiting";
  role?: string;
  objective?: string;
  detail?: string;
  model?: string;
  costUsd?: number;
  contextTokens?: number;
  contextWindow?: number;
  toolCount?: number;
  elapsedMs?: number;
  startedAtMs?: number;
  recent?: string;
  sessionFile?: string;
  toolItemId?: string;
}

export type GoalOperation = "pause" | "resume" | "complete" | "drop";

export interface GjcDesktopBridge {
  readonly delegations?: DelegationBoard;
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
  getTranscriptPage(
    sessionId: string,
    request?: TranscriptPageRequest,
  ): Promise<TranscriptPage>;
  getTranscriptChanges(sessionId: string): Promise<TranscriptChange>;
  getTranscriptRevision(sessionId: string): Promise<string | undefined>;
  watchTranscripts(sessionIds: readonly string[]): void;
  refreshSessionContext(sessionId: string): Promise<void>;
  setSessionConfig(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void>;
  cycleThinking(sessionId: string): Promise<string | undefined>;
  askSideQuestion(sessionId: string, question: string): Promise<string>;
  suggestNextInput(sessionId: string): Promise<string | null>;
  controlRetry(sessionId: string, action: "now" | "abort"): Promise<void>;
  compactSession(sessionId: string): Promise<void>;
  getContextBreakdown(sessionId: string): Promise<ContextBreakdown | null>;
  cancelSubagent(sessionId: string, subagentId: string): Promise<boolean>;
  steerSubagent(sessionId: string, subagentId: string, message: string): Promise<void>;
  getSubagentMessages(sessionId: string, subagentId: string): Promise<SubagentMessage[]>;
  promoteQueuedMessage(sessionId: string, text: string): Promise<boolean>;
  removeQueuedMessage(sessionId: string, text: string, mode: QueuedMessage["mode"]): Promise<boolean>;
  setRuntimeMode(sessionId: string, mode: RuntimeModeId, enabled: boolean): Promise<void>;
  getSessionStats(sessionId: string): Promise<SessionUsageStats>;
  getModelSettings(sessionId: string, scope?: ModelSettingsScope): Promise<ModelSettingsSnapshot>;
  updateModelSettings(sessionId: string, change: ModelSettingsChange, scope?: ModelSettingsScope): Promise<ModelSettingsSnapshot>;
  exportSessionHtml(sessionId: string): Promise<string | null>;
  getSessionTree(sessionId: string): Promise<SessionTreeEntry[]>;
  navigateSessionTree(sessionId: string, entryId: string): Promise<string>;
  abortUserShell(sessionId: string): Promise<void>;
  queueFollowUp(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  listQueuedMessages(sessionId: string): Promise<QueuedMessage[]>;
  flushQueuedNow(sessionId: string): Promise<boolean>;
  steerSession(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  sendMessage(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  cancelRun(sessionId: string): Promise<void>;
  resolveToolCall(toolId: string, decision: ToolDecision, origin?: ToolDecisionOrigin): Promise<void>;
  answerQuestion(
    sessionId: string,
    gateId: string,
    submission: QuestionSubmission,
    idempotencyKey: string,
  ): Promise<void>;
  listPendingQuestions(sessionId: string): Promise<QuestionActivity[]>;
  markSessionRead(sessionId: string): Promise<void>;
  getDiff(sessionId: string, options?: { scope: DiffScope }): Promise<DiffSnapshot>;
  readArtifact(sessionId: string, artifactId: string): Promise<ArtifactContent>;
  previewFile(
    sessionId: string,
    filePath: string,
  ): Promise<GeneratedFilePreview>;
  listWorkspaceFiles(sessionId: string): Promise<WorkspaceFileIndex>;
  attachWorkspaceFiles(
    sessionId: string,
    paths: string[],
  ): Promise<FileAttachment[]>;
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
  findPullRequest(sessionId: string): Promise<PullRequestQuery<PullRequestStatus>>;
  createPullRequest(
    sessionId: string,
    input: PullRequestInput,
  ): Promise<PullRequestQuery<GithubPullSummary>>;
  onEvent(listener: (event: AgentEvent) => void): () => void;
}

export interface SettingsDesktopBridge {
  getPreferences(): Promise<AgentControlPreferences>;
  chooseWorkspace(currentPath: string): Promise<string | null>;
  inspectWorkspace(workspace: string): Promise<WorkspaceInspection>;
  isNativeFile(file: File): boolean;
  prepareImages(files: File[]): Promise<ImageAttachment[]>;
  prepareFiles(files: File[]): Promise<FileAttachment[]>;
  discardAttachments(tokens: string[]): Promise<void>;
  setWorkspaceLabel(label: string): Promise<string>;
  confirm(message: string, detail?: string): Promise<boolean>;
  setThoughtsExpanded(expanded: boolean): Promise<boolean>;
  setToolViewMode(mode: ToolViewMode): Promise<ToolViewMode>;
  setNotificationPreferences(
    preferences: NotificationPreferences,
  ): Promise<NotificationPreferences>;
  setDesktopIntegration(
    preferences: DesktopIntegrationPreferences,
  ): Promise<DesktopIntegrationPreferences>;
  setLanguage(language: UiLanguage): Promise<UiLanguage>;
  setRunningSubmission(value: "queue" | "steer"): Promise<"queue" | "steer">;
  setNewSession(value: NewSessionChoice | null): Promise<NewSessionChoice | null>;
  setAgentPreferences(agentKind: AgentKindId, value: AgentPreferences): Promise<AgentPreferencesMap>;
  setViewedSession(sessionId: string | null): Promise<void>;
  savePreferences(preferences: AgentControlPreferences): Promise<{
    preferences: AgentControlPreferences;
    runtimeReconnected: boolean;
  }>;
  checkGjcUpdate(): Promise<GjcUpdateStatus>;
  installGjcUpdate(): Promise<GjcUpdateStatus>;
  getAppUpdateStatus(): Promise<AppUpdateStatus>;
  checkAppUpdate(): Promise<AppUpdateStatus>;
  installAppUpdate(): Promise<AppUpdateInstallResult>;
  checkEnvironment(): Promise<EnvironmentReport>;
  listGjcSettings(): Promise<GjcSetting[]>;
  applyGjcSettings(changes: GjcSettingChange[]): Promise<GjcSetting[]>;
  listCommandRules(): Promise<ProjectCommandRules[]>;
  getSystemInfo(): Promise<SystemInfo>;
  revealDataFolder(): Promise<void>;
  removeCommandRule(root: string, prefix: string): Promise<ProjectCommandRules[]>;
  listProjectSettings(): Promise<ProjectSettingsEntry[]>;
  setProjectSettings(projectPath: string, settings: ProjectSettings): Promise<ProjectSettingsEntry[]>;
  environmentCheckDue(): Promise<boolean>;
  quickInputShortcutStatus(): Promise<QuickInputShortcutStatus>;
}

export interface GjcUpdateStatus {
  currentVersion: string;
  latestVersion: string;
  updateAvailable: boolean;
}

export interface ManagementDesktopBridge {
  getSnapshot(workspace: string): Promise<ManagementSnapshot>;
  addMcpServer(
    workspace: string,
    input: McpServerInput,
  ): Promise<ManagementSnapshot>;
  removeMcpServer(
    workspace: string,
    scope: "user" | "project",
    name: string,
  ): Promise<ManagementSnapshot>;
  setPluginEnabled(
    workspace: string,
    name: string,
    enabled: boolean,
  ): Promise<ManagementSnapshot>;
  installPlugin(
    workspace: string,
    target: string,
    scope: "user" | "project",
  ): Promise<ManagementSnapshot>;
  uninstallPlugin(workspace: string, name: string): Promise<ManagementSnapshot>;
  getUsageReport(workspace: string, query: UsageReportQuery): Promise<UsageReport>;
}

export function announcesSessionActivity(
  category: "completed" | "failed" | "permission" | "message" | "recovered",
  windowFocused: boolean,
  viewingSession = false,
): boolean {
  if (
    category === "completed" ||
    category === "failed" ||
    category === "permission"
  )
    return !viewingSession;
  return !windowFocused;
}

export function sessionActivityBody(event: {
  title: string;
  category: "completed" | "failed" | "permission" | "message" | "recovered";
}, language: UiLanguage = "ko"): string {
  const name = event.title.trim() || (language === "en" ? "Session" : "세션");
  if (language === "en") {
    switch (event.category) {
      case "permission":
        return `${name} needs your approval or an answer.`;
      case "failed":
        return `${name} stopped with an error.`;
      case "recovered":
        return `${name} is connected again.`;
      case "completed":
        return `${name} is done.`;
      default:
        return `${name} has a new reply.`;
    }
  }
  switch (event.category) {
    case "permission":
      return `${name}: 승인이나 답을 기다립니다.`;
    case "failed":
      return `${name}: 오류로 멈췄습니다.`;
    case "recovered":
      return `${name}: 다시 연결됐습니다.`;
    case "completed":
      return `${name}: 작업을 마쳤습니다.`;
    default:
      return `${name}: 새 응답이 왔습니다.`;
  }
}
