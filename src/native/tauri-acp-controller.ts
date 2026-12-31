import type {
  AgentCommand,
  AgentConfigOption,
  AgentEvent,
  AgentSession,
  ArtifactContent,
  BackendConnection,
  ChatMessage,
  CompactionActivity,
  CreateSessionInput,
  DiffSnapshot,
  FileAttachment,
  ForkSessionInput,
  GitStatusSnapshot,
  GoalSnapshot,
  ImageAttachment,
  MessageDelivery,
  NoticeActivity,
  PlanActivity,
  QueuedMessage,
  QuestionActivity,
  QuestionSubmission,
  SessionCapabilities,
  SessionDelegation,
  SessionStatus,
  ThoughtActivity,
  ToolActivity,
  ToolDecision,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
  SessionLiveStatus,
  TodoSnapshotPhase,
  WorkspaceFileIndex,
} from "../../shared/agent-contract";
import { DEFAULT_MODEL_PRESET, parseManagedWorktree, parseSessionWorkLink, withTranscriptRevision } from "../../shared/agent-contract";
import { agentCatalogEntry } from "../../shared/agent-catalog";
import { launchOptions } from "../../shared/agent-launch";
import { localFilesBlock } from "../../shared/attachment-text";
import { withoutInventedSystemMessages } from "../../shared/invented-system-message";
import { safeModelPreset } from "../../shared/parallel-run";
import {
  isGjcAgentRole,
  type ModelSettingsChange,
  type ModelSettingsScope,
  type ModelSettingsSnapshot,
} from "../../shared/model-settings";
import type { GjcRoleModels } from "./gjc-role-models";
import { isDefaultSessionTitle } from "../../shared/session-title";
import { matchCommandRule, normalizeRulePrefix } from "../../shared/command-rules";
import { delegationPermission, turnAnswer, type DelegationPermission } from "../../shared/delegation";
import { selectTranscriptPage } from "../../shared/transcript-page";
import { resolveTranscriptBodyArtifact } from "../../shared/transcript-body-preview";
import { clockLabel } from "../../shared/omp-rpc/transcript-records";
import {
  nativeGitCommit,
  nativeGitDiff,
  nativeGitPush,
  nativeGitStage,
  nativeGitStatus,
  nativeGitUnstage,
  nativeResolveWorkspaceFile,
  nativeWorkspaceFiles,
  parseNativeError,
} from "./native-bridge";
import {
  registeredAcpDelegationPort,
  type AcpDelegationPort,
  type AcpMcpServer,
  type AcpTurnReport,
} from "./acp-delegation";
import { confirmed, nativeConfirm, type NativeConfirm } from "./native-confirm";
import { allowsOnce } from "./native-guards";
import {
  checkedAbsoluteWorkspace,
  checkedWorktreeBranch,
  checkedWorktreePull,
  createNativeWorktree,
  excludeGjcState,
} from "./native-worktree";
import { discardNativeSessionWorktree, resolvePosixPath } from "./native-session-worktree";
import type { NativeCommandRulesStore } from "./command-rules-store";
import { AcpClient, AcpError, type AcpProcess } from "./tauri-acp-client";
import type { AcpAvailability } from "./tauri-acp-process";
import {
  ACP_PROTOCOL_VERSION,
  type AcpAvailableCommand,
  type AcpConfigOption,
  type AcpContentBlock,
  type AcpElicitationField,
  type AcpElicitationResult,
  type AcpElicitationSchema,
  type AcpInitializeResult,
  type AcpLoadSessionResult,
  type AcpNewSessionResult,
  type AcpPermissionOption,
  type AcpPermissionOutcome,
  type AcpPromptResponse,
  type AcpRequestElicitation,
  type AcpRequestPermissionRequest,
  type AcpSessionNotification,
  type AcpSessionUpdate,
  type AcpToolCallContent,
} from "./tauri-acp-types";
import {
  ANTIGRAVITY_ACP_SESSION_PREFIX,
  GJC_ACP_SESSION_PREFIX,
  type AntigravityAcpSessionRecord,
  type NativeAcpSessionStore,
} from "./tauri-acp-store";

export interface ResolvedMessageInput {
  text: string;
  images: Array<Omit<ImageAttachment, "token"> & { nativePath?: string }>;
  files: Array<Omit<FileAttachment, "token"> & { nativePath?: string; originalPath?: string }>;
}

export interface AcpFsProvider {
  readTextFile(path: string): Promise<string>;
  writeTextFile(path: string, content: string): Promise<void>;
}

export interface AcpTerminalCreateRequest {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  outputByteLimit: number;
}

export interface AcpTerminalOutput {
  output: string;
  truncated: boolean;
  exitStatus?: { exitCode: number | null; signal: string | null };
}

export interface AcpTerminalConnection {
  output(): AcpTerminalOutput | Promise<AcpTerminalOutput>;
  waitForExit(): Promise<{ exitCode: number | null; signal: string | null }>;
  kill(): Promise<void> | void;
  release(): Promise<void> | void;
}

export interface AcpTerminalProvider {
  create(request: AcpTerminalCreateRequest): Promise<AcpTerminalConnection> | AcpTerminalConnection;
}

export interface AcpAgentProfile {
  agentKind: "antigravity" | "gjc";
  runtime: "antigravity-acp" | "gjc";
  label: string;
  binaryLabel: string;
  accent: string;
  sessionPrefix: string;
  worktreeSuffixPrefix: string;
  supportsFullWorktree?: boolean;
  deleteRemoteSession?: boolean;
  capabilitiesOverride?: Partial<SessionCapabilities>;
  defaultModelPreset?: () => Promise<string | undefined>;
  roleModels?: Pick<GjcRoleModels, "snapshot" | "setSessionRole" | "changeDefaults" | "warm">;
}

export const ANTIGRAVITY_ACP_PROFILE: AcpAgentProfile = {
  agentKind: "antigravity",
  runtime: "antigravity-acp",
  label: "Antigravity",
  binaryLabel: "agy",
  accent: "#3186FF",
  sessionPrefix: ANTIGRAVITY_ACP_SESSION_PREFIX,
  worktreeSuffixPrefix: "agy",
};

export const GJC_ACP_PROFILE: AcpAgentProfile = {
  agentKind: "gjc",
  runtime: "gjc",
  label: "GJC",
  binaryLabel: "gjc",
  accent: "#ff8a34",
  sessionPrefix: GJC_ACP_SESSION_PREFIX,
  worktreeSuffixPrefix: "gjc",
  supportsFullWorktree: true,
  deleteRemoteSession: true,
  capabilitiesOverride: {
    goal: false,
    sideQuestion: false,
    suggestion: false,
  },
};

export interface AntigravityAcpControllerOptions {
  store: NativeAcpSessionStore;
  detect(): Promise<AcpAvailability>;
  spawn(sessionId: string, cwd: string, readOnly?: string, preset?: string): Promise<AcpProcess>;
  emit(event: AgentEvent): void;
  profile?: AcpAgentProfile;
  log?(message: string, error?: unknown): void;
  commandRules?: NativeCommandRulesStore;
  startStepTimeoutMs?: number;
  presetRetryDelayMs?: number;
  fs?: AcpFsProvider;
  terminal?: AcpTerminalProvider;
  workspaceExists?(workspace: string): Promise<boolean>;
  confirm?: NativeConfirm;
  delegationPort?: AcpDelegationPort;
  readerIdleMs?: number;
  readerStopMs?: number;
}

const START_STEP_TIMEOUT_MS = 20_000;
const PRESET_RETRIES = 3;
const PRESET_RETRY_DELAY_MS = 700;
const PRESET_RETRY_WINDOW_MS = 10_000;
const READER_IDLE_MS = 10 * 60_000;
const READER_STOP_MS = 8_000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const DEFAULT_TERMINAL_OUTPUT_LIMIT = 1024 * 1024;
const SINGLE_USE_NAMES: ReadonlySet<string> = new Set(["allow", "allow once", "yes", "yes, allow once", "approve", "approve once"]);
export const MAX_IDLE_ACP_TRANSCRIPTS = 6;
const ACP_MAX_TOOL_TEXT = 256 * 1024;

function capAcpToolText(value: string | undefined): string | undefined {
  if (value === undefined || value.length <= ACP_MAX_TOOL_TEXT) return value;
  return `${value.slice(0, ACP_MAX_TOOL_TEXT)}…`;
}

function withinStep<T>(work: Promise<T>, label: string, timeoutMs: number, onLate?: (value: T) => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      reject(new Error(`${label}이(가) ${Math.round(timeoutMs / 1000)}초 안에 끝나지 않았습니다.`));
    }, timeoutMs);
    work.then(
      (value) => {
        if (settled) {
          onLate?.(value);
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function unsupported(label: string, what: string, sessionId: string): Error {
  return new Error(`${label} does not support ${what} (${sessionId})`);
}

function baseName(value: string): string {
  const trimmed = value.replace(/\/+$/u, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}

function fileUrl(path: string): string {
  return `file://${path.split("/").map((segment) => encodeURIComponent(segment)).join("/")}`;
}

function recentLabel(timestamp: string | null | undefined): string {
  if (!timestamp) return "now";
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return "now";
  const elapsed = Math.max(0, Date.now() - parsed);
  if (elapsed < 60_000) return "now";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
  return `${Math.floor(elapsed / 86_400_000)}d`;
}

function timestampMs(timestamp: string | null | undefined): number | undefined {
  if (!timestamp) return undefined;
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : undefined;
}

interface PendingApproval {
  toolId: string;
  sessionId: string;
  toolName: string;
  command?: string;
  options: AcpPermissionOption[];
  resolve(response: { outcome: AcpPermissionOutcome }): void;
}

interface PendingAskField {
  cardId: string;
  field: AcpElicitationField;
  value?: unknown;
}

interface PendingAsk {
  key: string;
  fields: Map<string, PendingAskField>;
  resolve(result: AcpElicitationResult): void;
}

interface AcpReader {
  client?: AcpClient;
  starting?: Promise<AcpClient>;
  idle?: ReturnType<typeof setTimeout>;
}

interface AcpChat {
  record: AntigravityAcpSessionRecord;
  openedClient?: AcpClient;
  opening?: Promise<void>;
  acpSessionId?: string;
  items: TranscriptItem[];
  itemIndex: Map<string, number>;
  messages: Map<string, ChatMessage>;
  receivedText: Map<string, string>;
  thoughts: Map<string, ThoughtActivity>;
  tools: Map<string, ToolActivity>;
  configs: AcpConfigOption[];
  mode?: string;
  usage?: { used: number; size: number };
  commands: AgentCommand[];
  revision: number;
  transcriptRevision: number;
  replaying: boolean;
  working: boolean;
  activePrompts: number;
  turnOutcome?: TurnOutcome;
  unreadSteers: ResolvedMessageInput[];
  cancelRequested: boolean;
  turnStartedAt?: number;
  activity?: string;
  turnSeq: number;
  currentAssistant?: string;
  currentThought?: string;
  streamingMessages: Set<string>;
  streamingThoughts: Set<string>;
  pending: Map<string, PendingApproval>;
  queued: ResolvedMessageInput[];
  elicit: Map<string, PendingAsk>;
  askSeq: number;
  interrupted?: boolean;
  turnSpoke: boolean;
  plan?: PlanActivity;
  toolKinds: Map<string, string>;
  turnStartIndex: number;
  turnEnd?: TurnEnd;
  reportedTurn?: number;
  compacting: boolean;
  compactionTokensBefore?: number;
  usageUpdatedInTurn: boolean;
}

type TurnEnd = Pick<AcpTurnReport, "outcome" | "detail">;

function turnEndOf(reason: string): TurnEnd {
  switch (reason) {
    case "end_turn":
      return { outcome: "completed" };
    case "cancelled":
    case "max_tokens":
    case "max_turn_requests":
    case "refusal":
      return { outcome: reason };
    default:
      return { outcome: "failed", detail: reason || "no stop reason" };
  }
}

function checkedDelegation(
  agentKind: AcpAgentProfile["agentKind"],
  label: string,
  delegation: SessionDelegation,
  workspace: string,
): SessionDelegation {
  if (!delegationPermission(agentKind, delegation.access))
    throw new Error(`${label} cannot run a delegated worker`);
  if (delegation.worktree === undefined) return { access: delegation.access };
  const worktree = parseManagedWorktree(delegation.worktree);
  if (!worktree || resolvePosixPath(worktree.path) !== resolvePosixPath(workspace))
    throw new Error("A delegated worktree must be the session workspace");
  return { access: delegation.access, worktree };
}

const EMPTY_PAGE: TranscriptPage = { items: [], hasMoreBefore: false, hasMoreAfter: false, requests: [] };
const SUBMISSION_COMMAND = /^\/(steer|queue)(?:\s+|$)/u;
const COMPACT_COMMAND = /^\/compact(?:\s|$)/u;

function isCompactInput(input: ResolvedMessageInput): boolean {
  return input.images.length === 0 && input.files.length === 0 && COMPACT_COMMAND.test(input.text.trim());
}

function submissionOf(input: ResolvedMessageInput): {
  input: ResolvedMessageInput;
  mode?: "steer" | "queue";
} {
  const text = input.text.trim();
  const match = SUBMISSION_COMMAND.exec(text);
  if (!match) return { input };
  return {
    input: { ...input, text: text.slice(match[0].length).trim() },
    mode: match[1] === "steer" ? "steer" : "queue",
  };
}

function queuedRows(queue: readonly ResolvedMessageInput[]): QueuedMessage[] {
  return queue.map((input, index) => {
    const text =
      input.text.trim() ||
      (input.images.length > 0 ? `[${input.images.length} images]` : `[${input.files.length} files]`);
    return { id: `followUp-${index}`, text, mode: "followUp", label: text };
  });
}

function elicitationChoices(field: AcpElicitationField): { label: string; value: string }[] {
  if (field.type === "boolean")
    return [
      { label: "Yes", value: "true" },
      { label: "No", value: "false" },
    ];
  const source = field.type === "array" ? field.items : field;
  if (!source) return [];
  if (Array.isArray(source.oneOf))
    return source.oneOf.flatMap((option) =>
      typeof option?.const === "string"
        ? [{ label: option.title?.trim() || option.const, value: option.const }]
        : [],
    );
  if (Array.isArray(source.enum))
    return source.enum.flatMap((value) => (typeof value === "string" ? [{ label: value, value }] : []));
  return [];
}

function elicitationQuestion(message: string, name: string, field: AcpElicitationField): string {
  const title = field.title?.trim() || name;
  const description = field.description?.trim();
  return [message, ...(description ? [description] : []), ...(title === message ? [] : [title])].join("\n");
}

function elicitationAnswer(
  field: AcpElicitationField,
  submission: QuestionSubmission,
): { value: unknown; summary: string } | { error: string } {
  const custom = submission.custom?.trim();
  const selected = submission.selected ?? [];
  const choices = elicitationChoices(field);
  const valueOf = (label: string): string => choices.find((choice) => choice.label === label)?.value ?? label;
  const summary = custom || selected.join(", ");
  if (field.type === "array") {
    const values = custom ? [custom] : selected.map(valueOf);
    return values.length > 0 ? { value: values, summary } : { error: "하나를 골라 주세요" };
  }
  const raw = custom ?? (selected.length > 0 ? valueOf(selected[0]!) : undefined);
  if (raw === undefined || raw === "") return { error: "답을 입력해 주세요" };
  if (field.type === "boolean") {
    if (raw === "true" || /^(yes|y|예)$/iu.test(raw)) return { value: true, summary };
    if (raw === "false" || /^(no|n|아니요)$/iu.test(raw)) return { value: false, summary };
    return { error: "예 또는 아니오를 골라 주세요" };
  }
  if (field.type === "number" || field.type === "integer") {
    const number = Number(raw);
    if (!Number.isFinite(number) || (field.type === "integer" && !Number.isInteger(number)))
      return { error: "답을 숫자로 입력해 주세요" };
    return { value: number, summary };
  }
  return { value: raw, summary };
}

interface TurnOutcome {
  failed: boolean;
  activity?: "completed" | "failed" | "message";
  notice?: string;
  tone?: NoticeActivity["tone"];
}

const TURN_ENDED: TurnOutcome = { failed: false, activity: "completed" };

function turnOutcome(reason: string): TurnOutcome {
  switch (reason) {
    case "end_turn":
      return TURN_ENDED;
    case "cancelled":
      return { failed: false };
    case "max_tokens":
      return {
        failed: false,
        activity: "message",
        notice: "응답이 토큰 한도에서 끊겼습니다. 이어서 진행하려면 메시지를 보내세요.",
        tone: "warning",
      };
    case "max_turn_requests":
      return {
        failed: false,
        activity: "message",
        notice: "한 턴에 허용된 요청 수를 다 써서 작업이 중간에 멈췄습니다. 이어서 진행하려면 메시지를 보내세요.",
        tone: "warning",
      };
    case "refusal":
      return {
        failed: true,
        activity: "failed",
        notice: "모델이 이 턴을 거부했습니다. 요청을 바꿔 다시 보내 주세요.",
        tone: "warning",
      };
    default:
      return {
        failed: false,
        activity: "message",
        notice: `에이전트가 턴을 마쳤습니다: ${reason || "사유 없음"}`,
        tone: "neutral",
      };
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function toolStatus(value: string | null | undefined): ToolActivity["status"] {
  switch (value) {
    case "in_progress":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    default:
      return "pending";
  }
}

function commandOf(rawInput: unknown): string | undefined {
  const input = record(rawInput);
  const command =
    text(input.command) ?? text(input.cmd) ?? text(input.commandLine) ?? text(input.CommandLine) ?? text(input.command_line);
  return command?.trim() || undefined;
}

function outputOf(content: AcpToolCallContent[] | null | undefined): { output?: string; diff?: string; path?: string } {
  if (!Array.isArray(content)) return {};
  const outputs: string[] = [];
  let diff: string | undefined;
  let file: string | undefined;
  for (const entry of content) {
    if (entry.type === "content" && entry.content.type === "text") outputs.push(entry.content.text);
    else if (entry.type === "diff") {
      file ??= entry.path;
      diff ??= unifiedDiff(entry.path, entry.oldText ?? "", entry.newText);
    }
  }
  return {
    ...(outputs.length > 0 ? { output: outputs.join("\n") } : {}),
    ...(diff ? { diff } : {}),
    ...(file ? { path: file } : {}),
  };
}

function unifiedDiff(file: string, before: string, after: string): string {
  const oldLines = before.split("\n");
  const newLines = after.split("\n");
  const body = [
    ...oldLines.map((line) => `-${line}`),
    ...newLines.map((line) => `+${line}`),
  ];
  return [`--- a/${file}`, `+++ b/${file}`, "@@", ...body].join("\n");
}

function planPhases(entries: readonly { content: string; status: "pending" | "in_progress" | "completed" }[] | undefined): TodoSnapshotPhase[] {
  if (!entries || entries.length === 0) return [];
  return [{ tasks: entries.map((entry) => ({ content: entry.content, status: entry.status })) }];
}

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];

function configOptionValues(option: AcpConfigOption): string[] {
  return (option.options ?? []).flatMap((value) =>
    "group" in value ? value.options.map((entry) => entry.value) : [value.value],
  );
}

function nearestEffort(requested: string, offered: readonly string[]): string | undefined {
  if (offered.includes(requested)) return requested;
  const rank = EFFORT_ORDER.indexOf(requested);
  if (rank < 0) return offered[0];
  const lower = offered.filter((value) => {
    const at = EFFORT_ORDER.indexOf(value);
    return at >= 0 && at < rank;
  });
  return lower.at(-1) ?? offered[0];
}

function configValue(options: AcpConfigOption[], category: string): string | undefined {
  const option = options.find((entry) => entry.category === category || entry.id === category);
  return option && typeof option.currentValue === "string" ? option.currentValue : undefined;
}

function configName(options: AcpConfigOption[], category: string): string | undefined {
  const option = options.find((entry) => entry.category === category || entry.id === category);
  if (!option || typeof option.currentValue !== "string") return undefined;
  const values = option.options ?? [];
  for (const value of values) {
    if ("group" in value) {
      const found = value.options.find((entry) => entry.value === option.currentValue);
      if (found) return found.name;
    } else if (value.value === option.currentValue) return value.name;
  }
  return option.currentValue;
}

function toAgentConfigOption(option: AcpConfigOption): AgentConfigOption {
  const values = option.options ?? [];
  return {
    id: option.id,
    name: option.name,
    ...(option.category ? { category: option.category } : {}),
    type: option.type,
    currentValue: option.currentValue,
    ...(option.type === "select"
      ? {
          options: values.flatMap((value) =>
            "group" in value
              ? value.options.map((entry) => ({ value: entry.value, name: entry.name, group: value.name }))
              : [{ value: value.value, name: value.name }],
          ),
        }
      : {}),
  };
}

const AUTH_REQUIRED = -32000;
const CUSTOM_MODEL = "__custom__";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export class AntigravityAcpController {
  private readonly statuses = new Map<string, SessionStatus>();
  private readonly unread = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private readonly chats = new Map<string, AcpChat>();
  private readonly idleTranscriptOrder = new Set<string>();
  private readonly sessionByAcpId = new Map<string, string>();
  private readonly terminals = new Map<string, { connection: AcpTerminalConnection; sessionId?: string }>();
  private client?: AcpClient;
  private clientStarting?: Promise<AcpClient>;
  private readonly clientPresets = new WeakMap<AcpClient, string>();
  private readonly retiredClients = new WeakSet<AcpClient>();
  private modelSettingsWrites: Promise<void> = Promise.resolve();
  private readonly rejectedPresets = new Map<string, string>();
  private readonly presetRefusals = new WeakMap<AcpClient, { count: number; since: number }>();
  private warming?: Promise<void>;
  private disposed = false;
  private readonly readers = new Map<string, AcpReader>();
  private readonly readerClients = new WeakSet<AcpClient>();
  private readonly readerExits = new Map<string, Set<Promise<void>>>();
  private readonly log: (message: string, error?: unknown) => void;
  private readonly options: AntigravityAcpControllerOptions;
  private readonly profile: AcpAgentProfile;
  private readonly toolIdPattern: RegExp;

  constructor(options: AntigravityAcpControllerOptions) {
    this.options = options;
    this.profile = options.profile ?? ANTIGRAVITY_ACP_PROFILE;
    this.toolIdPattern = new RegExp(
      `^(${this.profile.sessionPrefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}[0-9a-f-]{36}):`,
      "u",
    );
    this.log =
      options.log ??
      ((message, error) => console.error(`${this.profile.agentKind} acp: ${message}`, error ?? ""));
  }


  async getConnection(): Promise<BackendConnection> {
    return { state: "connected", backend: this.profile.runtime, label: this.profile.label, detail: "ACP", workspace: "" };
  }

  reconnect(): Promise<BackendConnection> {
    return this.getConnection();
  }

  listSessions(): Promise<AgentSession[]> {
    return Promise.resolve(this.rows());
  }

  rows(): AgentSession[] {
    return this.options.store.list().map((record) => this.row(record));
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    if ((input.agentKind ?? this.profile.agentKind) !== this.profile.agentKind)
      throw new Error(`A ${this.profile.label} chat runs ${this.profile.label}`);
    const workspace = checkedAbsoluteWorkspace(input.workspace);
    if (workspace.split("/").some((segment) => segment.toLowerCase().endsWith(".asar")))
      throw new Error("Workspace must be an existing folder");
    const exists = await (
      this.options.workspaceExists ??
      ((path: string) => nativeWorkspaceFiles(path, 1).then(() => true, () => false))
    )(workspace);
    if (!exists) throw new Error("Workspace must be an existing folder");
    const isolation = input.isolation ?? "workspace";
    if (isolation !== "workspace" && isolation !== "worktree")
      throw new Error("Session isolation must be workspace or worktree");
    const branch = input.worktreeBranch === undefined ? undefined : checkedWorktreeBranch(input.worktreeBranch);
    if (branch !== undefined && isolation !== "worktree")
      throw new Error("Session worktree branch requires worktree isolation");
    let pull: ReturnType<typeof checkedWorktreePull>;
    if (this.profile.supportsFullWorktree) {
      if (input.worktreeBranchExisting !== undefined && input.worktreeBranchExisting !== true)
        throw new Error("Only a named worktree branch can be required to exist");
      if (input.worktreeBranchExisting === true && (isolation !== "worktree" || branch === undefined))
        throw new Error("Only a named worktree branch can be required to exist");
      pull = input.worktreePull === undefined ? undefined : checkedWorktreePull(input.worktreePull);
      if (
        input.worktreePull !== undefined &&
        (!pull || isolation !== "worktree" || branch === undefined || input.worktreeBranchExisting !== undefined)
      )
        throw new Error("Only a named new worktree branch can be fetched from a pull request head");
    } else if (input.worktreePull !== undefined || input.worktreeBranchExisting !== undefined) {
      throw new Error(`${this.profile.label} chats start new worktree branches only`);
    }
    const workLink = input.workLink === undefined ? undefined : parseSessionWorkLink(input.workLink);
    if (input.workLink !== undefined && !workLink) throw new Error("Session work link is invalid");
    let modelPreset: string | undefined;
    if (input.modelPreset !== undefined) {
      if (!safeModelPreset(input.modelPreset)) throw new Error("Session model preset is invalid");
      modelPreset = input.modelPreset.trim();
    }
    const launch = launchOptions(this.profile.agentKind, input.launch);
    const delegation = input.delegation
      ? checkedDelegation(this.profile.agentKind, this.profile.label, input.delegation, workspace)
      : undefined;
    if (delegation && isolation !== "workspace") throw new Error("A delegated worker takes a prepared workspace");
    const agent = await this.options.detect();
    if (!agent.installed) throw new Error(`${this.profile.label}: ${agent.reason ?? "not installed"}`);
    const made =
      isolation === "worktree"
        ? await createNativeWorktree({
            workspace,
            ...(branch !== undefined ? { branch } : {}),
            ...(input.worktreeBranchExisting ? { branchExisting: true } : {}),
            ...(pull ? { pull } : {}),
            suffix: `${this.profile.worktreeSuffixPrefix}-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 6)}`,
          })
        : undefined;
    if (isolation !== "worktree" && this.profile.agentKind === "gjc") {
      void excludeGjcState(workspace);
    }
    let created: AntigravityAcpSessionRecord;
    try {
      created = this.options.store.create({
        title: input.title?.trim() || baseName(workspace) || this.profile.label,
        workspace: made?.worktree.path ?? workspace,
        ...(launch ? { launch } : {}),
        ...(made ? { worktree: made.worktree } : {}),
        ...(delegation?.worktree ? { worktree: delegation.worktree } : {}),
        ...(workLink ? { workLink } : {}),
        ...(modelPreset ? { modelPreset } : {}),
        ...(delegation ? { delegationAccess: delegation.access } : {}),
        ...(input.orchestrator === true ? { orchestrator: true } : {}),
      });
    } catch (error) {
      if (made) await discardNativeSessionWorktree(made);
      throw error;
    }
    const session = this.row(created);
    this.options.emit({ type: "session.created", session });
    return made?.setup ? { ...session, worktreeSetup: made.setup } : session;
  }

  async forkSession(input: ForkSessionInput): Promise<AgentSession> {
    const client = await this.ensureProcess(input.sourceSessionId);
    const source = this.chatFor(input.sourceSessionId);
    if (!source.acpSessionId) throw new Error("This chat has nothing to fork yet");
    const forked = await client.request<AcpNewSessionResult>(
      "session/fork",
      { sessionId: source.acpSessionId, cwd: source.record.workspace },
      120_000,
    );
    if (typeof forked?.sessionId !== "string" || !forked.sessionId)
      throw new Error(`${this.profile.label} did not fork the chat`);
    const created = this.options.store.create({
      title: input.title?.trim() || `${source.record.title} (포크)`,
      workspace: source.record.workspace,
      acpSessionId: forked.sessionId,
      parentId: source.record.id,
      ...(source.record.launch ? { launch: source.record.launch } : {}),
      ...(source.record.worktree ? { worktree: source.record.worktree } : {}),
      ...(source.record.workLink ? { workLink: source.record.workLink } : {}),
      ...(source.record.modelPreset ? { modelPreset: source.record.modelPreset } : {}),
      ...(source.record.roleModels ? { roleModels: source.record.roleModels } : {}),
      ...(source.record.delegationAccess ? { delegationAccess: source.record.delegationAccess } : {}),
      ...(source.record.orchestrator ? { orchestrator: true } : {}),
    });
    const chat = this.chatFor(created.id);
    this.applySessionState(chat, forked);
    const session = this.row(created);
    this.options.emit({ type: "session.created", session });
    await (this.isReader(created.id) ? this.ensureProcess(created.id) : this.openChat(created.id, chat, client)).catch(
      () => undefined,
    );
    return this.row(this.options.store.get(created.id) ?? created);
  }

  renameSession(sessionId: string, title: string): Promise<void> {
    this.options.store.rename(sessionId, title);
    this.emitUpdated(sessionId);
    return Promise.resolve();
  }

  sessionTitle(sessionId: string): string | undefined {
    return this.options.store.get(sessionId)?.title;
  }

  hideSession(sessionId: string): void {
    void this.deleteSession(sessionId).catch((error: unknown) => this.log(`could not hide ${sessionId}`, error));
  }

  async deleteSession(sessionId: string): Promise<void> {
    const record = this.options.store.get(sessionId);
    if (!record) return;
    const chat = this.chats.get(sessionId);
    const acpId = chat?.acpSessionId ?? record.acpSessionId;
    const remote = this.readers.get(sessionId)?.client ?? chat?.openedClient ?? this.client;
    if (this.profile.deleteRemoteSession && acpId && remote && !remote.exited) {
      await remote.request("session/delete", { sessionId: acpId }, 2_000).catch(() => undefined);
    }
    this.stopProcess(sessionId);
    this.options.store.delete(sessionId);
    this.forget(sessionId);
    this.options.emit({ type: "session.deleted", sessionId });
  }

  transcriptItems(sessionId: string): TranscriptItem[] {
    return this.chatItems(sessionId);
  }

  async getTranscript(sessionId: string): Promise<TranscriptItem[]> {
    this.touchIdleTranscript(sessionId);
    return this.chatItems(sessionId);
  }

  async getTranscriptPage(sessionId: string, request?: TranscriptPageRequest): Promise<TranscriptPage> {
    if (!this.options.store.get(sessionId)) return EMPTY_PAGE;
    this.touchIdleTranscript(sessionId);
    return selectTranscriptPage(this.chats.get(sessionId)?.items ?? [], request);
  }

  async getTranscriptChanges(sessionId: string): Promise<TranscriptChange> {
    this.touchIdleTranscript(sessionId);
    return { kind: "full", items: this.chatItems(sessionId) };
  }

  async getTranscriptRevision(sessionId: string): Promise<string | undefined> {
    return this.transcriptRevisionOf(this.chats.get(sessionId));
  }

  async readArtifact(sessionId: string, artifactId: string): Promise<ArtifactContent> {
    if (!/^[A-Za-z0-9._-]+$/u.test(artifactId)) throw new Error("Invalid artifact id");
    if (!this.options.store.get(sessionId)) throw new Error(`Unknown session: ${sessionId}`);
    const items = this.chats.get(sessionId)?.items ?? [];
    const synthetic = resolveTranscriptBodyArtifact(sessionId, artifactId, items);
    if (synthetic) return synthetic;
    const item = items.find(
      (candidate): candidate is ToolActivity =>
        candidate.kind === "tool" &&
        (candidate.inputArtifactId === artifactId || candidate.outputArtifactId === artifactId),
    );
    if (!item) throw new Error(`Artifact not found: ${artifactId}`);
    const body =
      item.outputArtifactId === artifactId
        ? item.output ?? ""
        : item.inputArtifactId === artifactId
          ? item.command ?? ""
          : item.output ?? item.command ?? "";
    return {
      artifactId,
      text: body,
      complete: true,
      totalBytes: new TextEncoder().encode(body).length,
    };
  }

  watchTranscripts(): void {}

  async refreshSessionContext(sessionId: string): Promise<void> {
    if (!this.options.store.get(sessionId)) return;
    try {
      await this.ensureProcess(sessionId);
    } catch (error) {
      this.reportStartFailure(sessionId, error);
      throw error;
    }
    this.emitConfig(sessionId);
    this.emitCommands(sessionId);
  }

  async sendMessage(sessionId: string, input: ResolvedMessageInput): Promise<MessageDelivery> {
    const submission = submissionOf(input);
    return this.deliver(sessionId, submission.input, submission.mode);
  }

  async steerSession(sessionId: string, input: ResolvedMessageInput): Promise<MessageDelivery> {
    return this.deliver(sessionId, submissionOf(input).input, "steer");
  }

  async queueFollowUp(sessionId: string, input: ResolvedMessageInput): Promise<MessageDelivery> {
    return this.deliver(sessionId, submissionOf(input).input, "queue");
  }

  async listQueuedMessages(sessionId: string): Promise<QueuedMessage[]> {
    const chat = this.chats.get(sessionId);
    if (!chat) return [];
    return queuedRows(chat.queued);
  }

  async flushQueuedNow(sessionId: string): Promise<boolean> {
    const chat = this.chats.get(sessionId);
    if (!chat || !chat.working) return false;
    if (chat.unreadSteers.length > 0) chat.queued.unshift(...chat.unreadSteers.splice(0));
    if (chat.queued.length === 0) return false;
    chat.cancelRequested = false;
    this.stopCurrentTurn(chat);
    return true;
  }

  private async deliver(
    sessionId: string,
    input: ResolvedMessageInput,
    mode?: "steer" | "queue",
  ): Promise<MessageDelivery> {
    const chat = this.chatFor(sessionId);
    const body = input.text.trim();
    if (!body && input.images.length === 0 && input.files.length === 0) throw new Error("The message is empty");
    const message: ResolvedMessageInput = { ...input, text: body };
    const compact = isCompactInput(message);
    if (compact && chat.compacting) return mode === "steer" && chat.working ? "steer" : "prompt";
    const client = await this.ensureProcess(sessionId);
    if (chat.working && mode === "steer") {
      const prompt = await this.promptBlocks(chat, message);
      if (chat.working) {
        chat.unreadSteers.push(message);
        void this.steerPrompt(chat, client, prompt, compact);
        return "steer";
      }
      this.appendUser(chat, message);
      void this.runPrompt(sessionId, client, prompt, compact);
      return "prompt";
    }
    if (chat.working) {
      chat.queued.push(message);
      return "prompt";
    }
    const prompt = await this.promptBlocks(chat, message);
    this.appendUser(chat, message);
    void this.runPrompt(sessionId, client, prompt, compact);
    return "prompt";
  }

  private async steerPrompt(
    chat: AcpChat,
    client: AcpClient,
    prompt: AcpContentBlock[],
    compact = false,
  ): Promise<void> {
    if (!chat.acpSessionId) return;
    if (compact) {
      chat.compacting = true;
      chat.compactionTokensBefore = chat.usage?.used ?? 0;
      chat.usageUpdatedInTurn = false;
      chat.activity = "세션 context 압축 중";
      this.emitUpdated(chat.record.id);
    }
    chat.activePrompts += 1;
    try {
      await client.request("session/prompt", { sessionId: chat.acpSessionId, prompt }, 0);
    } catch (error) {
      if (!chat.cancelRequested && !chat.interrupted)
        this.addNotice(chat, this.profile.label, error instanceof Error ? error.message : String(error), "warning");
    } finally {
      chat.activePrompts = Math.max(0, chat.activePrompts - 1);
      if (chat.activePrompts === 0) await this.finishTurn(chat.record.id, chat, client);
    }
  }

  async cancelRun(sessionId: string): Promise<void> {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    chat.queued = [];
    chat.cancelRequested = true;
    this.stopCurrentTurn(chat);
    if (!chat.openedClient || chat.openedClient.exited || !chat.acpSessionId) return;
    this.setStatus(sessionId, "idle");
  }

  private stopCurrentTurn(chat: AcpChat): void {
    chat.interrupted = true;
    this.settleTurnDependents(chat);
    const client = chat.openedClient;
    if (!client || client.exited || !chat.acpSessionId) return;
    client.notify("session/cancel", { sessionId: chat.acpSessionId });
  }

  private settleTurnDependents(chat: AcpChat): void {
    for (const pending of chat.pending.values()) {
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.updateTool(chat, pending.toolId, (tool) => ({ ...tool, status: "cancelled" }));
    }
    chat.pending.clear();
    this.cancelQuestions(chat);
  }

  private cancelQuestions(chat: AcpChat): void {
    if (chat.elicit.size === 0) return;
    for (const ask of [...chat.elicit.values()]) {
      ask.resolve({ action: "cancel" });
      for (const field of ask.fields.values())
        this.updateQuestion(chat, field.cardId, (row) => ({
          ...row,
          status: "cancelled",
          answerable: false,
        }));
    }
    chat.elicit.clear();
  }

  private async readTextFile(request: unknown): Promise<{ content: string }> {
    const value = record(request);
    const file = text(value.path);
    if (!file || !file.startsWith("/")) throw new AcpError("File path must be absolute", -32602);
    if (!this.options.fs) throw new AcpError("File access is unavailable", -32603);
    const body = await this.options.fs.readTextFile(file);
    if (new TextEncoder().encode(body).length > MAX_FILE_BYTES) throw new AcpError("File is too large", -32602);
    const line = typeof value.line === "number" && Number.isFinite(value.line) ? value.line : undefined;
    const limit = typeof value.limit === "number" && Number.isFinite(value.limit) ? value.limit : undefined;
    if (line === undefined && limit === undefined) return { content: body };
    const lines = body.split("\n");
    const from = Math.max(0, (line ?? 1) - 1);
    const to = limit === undefined ? lines.length : from + Math.max(0, limit);
    return { content: lines.slice(from, to).join("\n") };
  }

  private async writeTextFile(client: AcpClient, request: unknown): Promise<Record<string, never>> {
    const value = record(request);
    const file = text(value.path);
    const content = text(value.content);
    if (!file || !file.startsWith("/") || content === undefined)
      throw new AcpError("File path and content are required", -32602);
    const acpSessionId = text(value.sessionId);
    const sessionId = acpSessionId ? this.sessionByAcpId.get(acpSessionId) : this.soleOpenedSession(client);
    const chat = sessionId ? this.chats.get(sessionId) : undefined;
    if (chat && this.workerPermission(chat)?.rejectToolKinds.includes("edit"))
      throw new AcpError("This session may only read files", -32602);
    if (!this.options.fs) throw new AcpError("File access is unavailable", -32603);
    await this.options.fs.writeTextFile(file, content);
    return {};
  }

  private async createTerminal(request: unknown): Promise<{ terminalId: string }> {
    const value = record(request);
    const command = text(value.command);
    if (!command) throw new AcpError("Terminal command is required", -32602);
    const args = Array.isArray(value.args) ? value.args.filter((arg): arg is string => typeof arg === "string") : [];
    const cwd = text(value.cwd);
    if (cwd !== undefined && !cwd.startsWith("/")) throw new AcpError("Terminal cwd must be absolute", -32602);
    const env: Record<string, string> = {};
    if (Array.isArray(value.env)) {
      for (const entry of value.env) {
        const variable = record(entry);
        if (typeof variable.name === "string" && typeof variable.value === "string") env[variable.name] = variable.value;
      }
    }
    const outputByteLimit =
      typeof value.outputByteLimit === "number" && value.outputByteLimit > 0
        ? Math.floor(value.outputByteLimit)
        : DEFAULT_TERMINAL_OUTPUT_LIMIT;
    if (!this.options.terminal) throw new AcpError("Terminal access is unavailable", -32603);
    const sessionId = this.terminalSession(value);
    const chat = sessionId ? this.chats.get(sessionId) : undefined;
    const fallbackChat = this.chats.size === 1 ? [...this.chats.values()][0] : undefined;
    const resolvedCwd = cwd ?? chat?.record.workspace ?? fallbackChat?.record.workspace;
    if (!resolvedCwd) throw new AcpError("Terminal working directory is unavailable", -32602);
    const connection = await this.options.terminal.create({
      command,
      args,
      cwd: resolvedCwd,
      env,
      outputByteLimit,
    });
    const terminalId = crypto.randomUUID();
    const owner = sessionId ?? fallbackChat?.record.id;
    this.terminals.set(terminalId, { connection, ...(owner ? { sessionId: owner } : {}) });
    return { terminalId };
  }

  private terminalSession(request: unknown): string | undefined {
    const acpSessionId = text(record(request).sessionId);
    return acpSessionId ? this.sessionByAcpId.get(acpSessionId) : undefined;
  }

  private connectionForTerminal(request: unknown): AcpTerminalConnection | undefined {
    const terminalId = text(record(request).terminalId) ?? "";
    return this.terminals.get(terminalId)?.connection;
  }

  private async terminalOutput(request: unknown): Promise<AcpTerminalOutput> {
    const connection = this.connectionForTerminal(request);
    if (!connection) throw new AcpError("Terminal not found", -32002);
    return connection.output();
  }

  private waitForTerminalExit(
    request: unknown,
  ): Promise<{ exitCode: number | null; signal: string | null }> {
    const connection = this.connectionForTerminal(request);
    if (!connection) return Promise.reject(new AcpError("Terminal not found", -32002));
    return connection.waitForExit();
  }

  private async killTerminal(request: unknown): Promise<Record<string, never>> {
    const connection = this.connectionForTerminal(request);
    if (!connection) throw new AcpError("Terminal not found", -32002);
    await connection.kill();
    return {};
  }

  private async releaseTerminal(request: unknown): Promise<Record<string, never>> {
    const terminalId = text(record(request).terminalId) ?? "";
    const connection = this.terminals.get(terminalId)?.connection;
    if (!connection) return {};
    this.terminals.delete(terminalId);
    await connection.release();
    return {};
  }

  async stopSessionTerminals(sessionId: string): Promise<void> {
    const owned = [...this.terminals].filter(([, entry]) => entry.sessionId === sessionId);
    for (const [terminalId, entry] of owned) {
      await entry.connection.kill();
      this.terminals.delete(terminalId);
    }
  }

  private stopTerminals(sessionId?: string): void {
    for (const [terminalId, entry] of [...this.terminals]) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
      this.terminals.delete(terminalId);
      void Promise.resolve(entry.connection.kill()).catch((error: unknown) =>
        this.log(`${entry.sessionId ?? this.profile.agentKind}: terminal kill failed`, error),
      );
    }
  }

  async markSessionRead(sessionId: string): Promise<void> {
    if (!this.unread.delete(sessionId)) return;
    this.emitUpdated(sessionId);
  }


  async listPendingQuestions(sessionId: string): Promise<QuestionActivity[]> {
    const chat = this.chats.get(sessionId);
    if (!chat) return [];
    return chat.items.filter(
      (item): item is QuestionActivity =>
        item.kind === "question" && item.answerable && (item.status === "pending" || item.status === "rejected"),
    );
  }

  async answerQuestion(sessionId: string, gateId: string, submission: QuestionSubmission): Promise<void> {
    const chat = this.chatFor(sessionId);
    const ask = [...chat.elicit.values()].find((entry) =>
      [...entry.fields.values()].some((field) => field.cardId === gateId),
    );
    const field = ask && [...ask.fields.values()].find((entry) => entry.cardId === gateId);
    if (!ask || !field) throw new Error("This question is no longer waiting for an answer");
    const answer = elicitationAnswer(field.field, submission);
    if ("error" in answer) {
      this.updateQuestion(chat, gateId, (row) => ({ ...row, status: "rejected", error: answer.error }));
      return;
    }
    field.value = answer.value;
    this.updateQuestion(chat, gateId, (row) => ({ ...row, status: "answered", answerSummary: answer.summary }));
    if ([...ask.fields.values()].some((entry) => entry.value === undefined)) return;
    chat.elicit.delete(ask.key);
    const content = Object.fromEntries(
      [...ask.fields].filter(([, entry]) => entry.value !== undefined).map(([name, entry]) => [name, entry.value]),
    );
    ask.resolve({ action: "accept", content });
    this.setStatus(sessionId, chat.working ? "running" : "idle");
  }

  getGoal(_sessionId: string): Promise<GoalSnapshot> {
    return Promise.resolve({ enabled: false, completed: 0, total: 0 });
  }

  async prewarm(): Promise<void> {
    if (this.disposed) return;
    if (this.warming) return this.warming;
    this.warming = (async () => {
      const records = this.options.store.list().filter((record) => record.delegationAccess !== "read");
      if (records.length === 0) return;
      const recency = (record: AntigravityAcpSessionRecord): number =>
        timestampMs(record.updatedAt ?? record.createdAt) ?? 0;
      const newest = [...records].sort((left, right) => recency(right) - recency(left))[0];
      if (!newest) return;
      const client = await this.ensureClient(newest.id);
      if (client.exited || this.disposed) return;
      try {
        await client.request("session/list", {}, 120_000);
      } catch (error) {
        this.log(`could not warm ${this.profile.label} with session/list`, error);
      }
    })()
      .catch((error: unknown) => this.log(`could not prewarm ${this.profile.binaryLabel} acp`, error))
      .finally(() => {
        this.warming = undefined;
      });
    return this.warming;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.idleTranscriptOrder.clear();
    for (const sessionId of [...this.chats.keys()]) this.stopProcess(sessionId);
    this.stopTerminals();
    this.client?.close();
    this.client = undefined;
    this.sessionByAcpId.clear();
  }


  sessionOfTool(toolId: string): string | undefined {
    const match = this.toolIdPattern.exec(toolId);
    return match?.[1] !== undefined && this.options.store.get(match[1]) !== undefined ? match[1] : undefined;
  }

  toolDecisionInfo(
    toolId: string,
    decision: ToolDecision,
  ): { name: string; requiresConfirmation: boolean; once: boolean } {
    const pending = this.findApproval(toolId);
    const option = pending?.options.find((entry) => entry.optionId === decision.optionId);
    const singleUse =
      option !== undefined &&
      SINGLE_USE_NAMES.has(option.name.trim().toLowerCase()) &&
      pending!.options.filter((entry) => entry.kind === "allow_once").length === 1;
    return {
      name: option?.name ?? toolId,
      requiresConfirmation: option ? option.kind.startsWith("allow") : false,
      once: singleUse && allowsOnce(option, decision),
    };
  }

  async resolveToolCall(toolId: string, decision: ToolDecision): Promise<void> {
    const pending = this.findApproval(toolId);
    if (!pending) throw new Error(`No pending permission for tool call ${toolId}`);
    const option = pending.options.find((entry) => entry.optionId === decision.optionId);
    if (!option) throw new Error(`Unknown permission option ${decision.optionId}`);
    const chat = this.chatFor(pending.sessionId);
    if (chat.pending.get(toolId) !== pending) throw new Error(`No pending permission for tool call ${toolId}`);
    let ruleFailure: unknown;
    if (decision.rule) {
      try {
        const prefix = normalizeRulePrefix(decision.rule.prefix);
        if (!this.options.commandRules || !prefix) throw new Error("Command rules are unavailable for this session");
        await this.options.commandRules.add(chat.record.workspace, prefix, option.kind.startsWith("allow") ? "allow" : "reject");
      } catch (error) {
        ruleFailure = error;
      }
    }
    chat.pending.delete(toolId);
    pending.resolve({ outcome: { outcome: "selected", optionId: option.optionId } });
    this.updateTool(chat, toolId, (tool) => ({
      ...withoutOptions(tool),
      status: option.kind.startsWith("allow") ? "approved" : "denied",
    }));
    this.setStatus(pending.sessionId, chat.pending.size > 0 ? "waiting" : "running");
    if (ruleFailure) throw ruleFailure;
  }

  async getDiff(sessionId: string): Promise<DiffSnapshot> {
    const chat = this.chatFor(sessionId);
    try {
      return await nativeGitDiff(sessionId, chat.record.workspace);
    } catch (error) {
      return {
        sessionId,
        workspace: chat.record.workspace,
        files: [],
        refreshedAt: new Date().toISOString(),
        error: parseNativeError(error).message,
      };
    }
  }

  workspaceOf(sessionId: string): string {
    return this.chatFor(sessionId).record.workspace;
  }

  worktreeOf(sessionId: string): AntigravityAcpSessionRecord["worktree"] {
    return this.chatFor(sessionId).record.worktree;
  }

  async getGitStatus(sessionId: string): Promise<GitStatusSnapshot> {
    return nativeGitStatus(this.workspaceOf(sessionId)).catch((error: unknown) => {
      throw parseNativeError(error);
    });
  }

  async stageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    return nativeGitStage(this.workspaceOf(sessionId), paths).catch((error: unknown) => {
      throw parseNativeError(error);
    });
  }

  async unstageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    return nativeGitUnstage(this.workspaceOf(sessionId), paths).catch((error: unknown) => {
      throw parseNativeError(error);
    });
  }

  async commitChanges(sessionId: string, message: string): Promise<GitStatusSnapshot> {
    return nativeGitCommit(this.workspaceOf(sessionId), message).catch((error: unknown) => {
      throw parseNativeError(error);
    });
  }

  async pushChanges(sessionId: string): Promise<GitStatusSnapshot> {
    const workspace = this.workspaceOf(sessionId);
    if (!(await confirmed(this.options.confirm ?? nativeConfirm, "커밋을 push할까요?", workspace)))
      throw new Error("Operation cancelled");
    return nativeGitPush(workspace).catch((error: unknown) => {
      throw parseNativeError(error);
    });
  }

  async sessionWorktreePath(sessionId: string): Promise<string | undefined> {
    const worktree = this.worktreeOf(sessionId);
    return worktree?.managed ? worktree.path : undefined;
  }

  async listWorkspaceFiles(sessionId: string): Promise<WorkspaceFileIndex> {
    return nativeWorkspaceFiles(this.workspaceOf(sessionId)).catch((error: unknown) => {
      throw parseNativeError(error);
    });
  }

  async resolveWorkspaceFile(sessionId: string, relativePath: string): Promise<string> {
    return nativeResolveWorkspaceFile(this.workspaceOf(sessionId), relativePath).catch((error: unknown) => {
      throw parseNativeError(error);
    });
  }


  async setSessionConfig(sessionId: string, configId: string, value: string): Promise<void> {
    const client = await this.ensureProcess(sessionId);
    const chat = this.chatFor(sessionId);
    if (!chat.acpSessionId) throw new Error(`${this.profile.label} has not opened this chat yet`);
    const result = await client.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", {
      sessionId: chat.acpSessionId,
      configId,
      value,
    });
    if (Array.isArray(result?.configOptions)) chat.configs = result.configOptions;
    if (chat.record.roleModels && this.activePreset(chat) === value) this.saveRoleModels(chat, {});
    this.emitConfig(sessionId);
    this.bump(sessionId);
    this.emitUpdated(sessionId);
  }

  async getModelSettings(sessionId: string, scope: ModelSettingsScope): Promise<ModelSettingsSnapshot> {
    const { chat, session, roleModels } = await this.openRoleModels(sessionId);
    return roleModels.snapshot(session, scope, this.activePreset(chat));
  }

  updateModelSettings(
    sessionId: string,
    change: ModelSettingsChange,
    scope: ModelSettingsScope,
  ): Promise<ModelSettingsSnapshot> {
    const turn = this.modelSettingsWrites.then(async () => {
      const { chat, session, roleModels } = await this.openRoleModels(sessionId);
      if (scope === "global") await roleModels.changeDefaults(session, change);
      else {
        if (change.type !== "role" || !isGjcAgentRole(change.role)) throw new Error("이 채팅에서는 하위 에이전트의 모델만 바꿀 수 있습니다");
        await roleModels.setSessionRole(session, change.role, change.model);
        const { [change.role]: _replaced, ...others } = chat.record.roleModels ?? {};
        this.saveRoleModels(chat, change.model === null ? others : { ...others, [change.role]: change.model });
      }
      return roleModels.snapshot(session, scope, this.activePreset(chat));
    });
    this.modelSettingsWrites = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  private async openRoleModels(sessionId: string) {
    const roleModels = this.profile.roleModels;
    if (!roleModels) throw new Error(`${this.profile.label} has no role models`);
    await this.ensureProcess(sessionId);
    const chat = this.chatFor(sessionId);
    if (!chat.acpSessionId) throw new Error(`${this.profile.label} has not opened this chat yet`);
    return { chat, roleModels, session: { acpSessionId: chat.acpSessionId, workspace: chat.record.workspace } };
  }

  private activePreset(chat: AcpChat): string | undefined {
    const current = chat.configs.find((option) => option.category === "model" || option.id === "model")?.currentValue;
    return typeof current === "string" && current !== CUSTOM_MODEL && !current.includes("/") ? current : undefined;
  }

  private saveRoleModels(chat: AcpChat, roleModels: Record<string, string>): void {
    if (Object.keys(roleModels).length > 0) chat.record.roleModels = roleModels;
    else delete chat.record.roleModels;
    this.options.store.setRoleModels(chat.record.id, roleModels);
  }

  private async restoreRoleModels(chat: AcpChat, client: AcpClient): Promise<void> {
    const roleModels = this.profile.roleModels;
    const acpSessionId = chat.acpSessionId;
    if (!roleModels || !acpSessionId) return;
    const set = async (configId: string, value: string): Promise<void> => {
      const result = await client.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", {
        sessionId: acpSessionId,
        configId,
        value,
      });
      if (Array.isArray(result?.configOptions)) chat.configs = result.configOptions;
    };
    const thinking = () => chat.configs.find((option) => option.category === "thought_level" || option.id === "thinking");
    try {
      const preset = this.activePreset(chat);
      const model = chat.configs.find((option) => option.category === "model" || option.id === "model");
      const chosen = thinking()?.currentValue;
      if (preset && model) await set(model.id, preset);
      const now = thinking();
      if (now && typeof chosen === "string" && now.currentValue !== chosen) await set(now.id, chosen);
      for (const [role, value] of Object.entries(chat.record.roleModels ?? {}))
        if (isGjcAgentRole(role)) await roleModels.setSessionRole({ acpSessionId, workspace: chat.record.workspace }, role, value);
    } catch (error) {
      this.log(`${chat.record.id}: could not restore the role models`, error);
      this.addNotice(
        chat,
        this.profile.label,
        `이 채팅의 역할별 모델을 되돌리지 못했습니다. /model에서 확인하세요: ${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
    }
  }

  async cycleThinking(sessionId: string): Promise<string | undefined> {
    const chat = this.chatFor(sessionId);
    const option = chat.configs.find((entry) => entry.category === "thought_level" || entry.id === "thinking");
    if (!option || option.type !== "select") return undefined;
    const values = (option.options ?? []).flatMap((value) => ("group" in value ? value.options : [value]));
    const current = typeof option.currentValue === "string" ? option.currentValue : undefined;
    const at = values.findIndex((value) => value.value === current);
    const next = values[(at + 1) % Math.max(values.length, 1)]?.value;
    if (!next) return current;
    await this.setSessionConfig(sessionId, option.id, next);
    return next;
  }

  async compactSession(sessionId: string): Promise<void> {
    if (this.chats.get(sessionId)?.compacting) return;
    await this.deliver(sessionId, { text: "/compact", images: [], files: [] }, "steer");
  }


  async stopReader(sessionId: string): Promise<boolean> {
    if (!this.isReader(sessionId)) return false;
    const starting = this.readers.get(sessionId)?.starting;
    const chat = this.chats.get(sessionId);
    if (chat) {
      chat.cancelRequested = true;
      chat.interrupted = true;
    }
    this.closeReader(sessionId);
    const gone = async (): Promise<void> => {
      await starting?.catch(() => undefined);
      await Promise.all(this.readerExits.get(sessionId) ?? []);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        gone(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${this.profile.binaryLabel} 워커 프로세스의 종료를 확인하지 못했습니다`)),
            this.options.readerStopMs ?? READER_STOP_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return true;
  }

  private isReader(sessionId: string): boolean {
    return this.options.store.get(sessionId)?.delegationAccess === "read";
  }

  private ensureReader(sessionId: string): Promise<AcpClient> {
    const known = this.readers.get(sessionId);
    if (known?.client && !known.client.exited) {
      this.restReader(sessionId);
      return Promise.resolve(known.client);
    }
    if (known?.starting) return known.starting;
    clearTimeout(known?.idle);
    const reader: AcpReader = {};
    this.readers.set(sessionId, reader);
    const starting = this.startProcess(sessionId, this.chatFor(sessionId).record.workspace, true)
      .then((client) => {
        if (this.readers.get(sessionId) !== reader) {
          client.close();
          throw new Error(`${this.profile.label} 워커가 중단되었습니다`);
        }
        reader.client = client;
        this.restReader(sessionId);
        return client;
      })
      .finally(() => {
        reader.starting = undefined;
      });
    reader.starting = starting;
    return starting;
  }

  private closeReader(sessionId: string): void {
    const reader = this.readers.get(sessionId);
    if (!reader) return;
    this.readers.delete(sessionId);
    clearTimeout(reader.idle);
    reader.client?.close();
  }

  private restReader(sessionId: string): void {
    const reader = this.readers.get(sessionId);
    if (!reader) return;
    clearTimeout(reader.idle);
    reader.idle = setTimeout(() => this.releaseIdleReader(sessionId), this.options.readerIdleMs ?? READER_IDLE_MS);
  }

  private releaseIdleReader(sessionId: string): void {
    const chat = this.chats.get(sessionId);
    if (
      chat &&
      (chat.working ||
        chat.activePrompts > 0 ||
        chat.replaying ||
        chat.opening ||
        chat.pending.size > 0 ||
        chat.elicit.size > 0 ||
        chat.queued.length > 0)
    )
      return;
    if (chat) this.detach(sessionId, chat);
    this.closeReader(sessionId);
  }

  private detach(sessionId: string, chat: AcpChat): void {
    chat.openedClient = undefined;
    if (!chat.acpSessionId) return;
    if (this.sessionByAcpId.get(chat.acpSessionId) === sessionId) this.sessionByAcpId.delete(chat.acpSessionId);
    chat.acpSessionId = undefined;
  }

  private ensureClient(sessionId: string): Promise<AcpClient> {
    if (this.isReader(sessionId)) return this.ensureReader(sessionId);
    if (this.profile.defaultModelPreset) return this.ensurePresetClient(sessionId);
    if (this.client && !this.client.exited) return Promise.resolve(this.client);
    return this.clientStarting ?? this.startSharedClient(sessionId);
  }

  private startSharedClient(sessionId: string, preset?: string): Promise<AcpClient> {
    const chat = this.chatFor(sessionId);
    const starting = this.startProcess(sessionId, chat.record.workspace, false, preset).finally(() => {
      if (this.clientStarting === starting) this.clientStarting = undefined;
    });
    this.clientStarting = starting;
    return starting;
  }

  private async ensurePresetClient(sessionId: string): Promise<AcpClient> {
    const chat = this.chatFor(sessionId);
    if (chat.openedClient && !chat.openedClient.exited) return chat.openedClient;
    const fresh = !chat.record.acpSessionId;
    const wanted = (fresh && chat.record.modelPreset) || (await this.configuredPreset());
    while (this.clientStarting) await this.clientStarting;
    const preset = safeModelPreset(wanted) && !this.rejectedPresets.has(wanted) ? wanted : undefined;
    const client = this.client;
    if (client && !client.exited) {
      if (!fresh || !preset || this.clientPresets.has(client)) return client;
      this.retireClient(client);
    }
    return this.startSharedClient(sessionId, preset);
  }

  private async configuredPreset(): Promise<string | undefined> {
    return (await this.profile.defaultModelPreset?.().catch(() => undefined))?.trim() || undefined;
  }

  private async retriesAfterPreset(client: AcpClient, error: unknown): Promise<boolean> {
    const preset = this.clientPresets.get(client);
    if (!preset || !(error instanceof AcpError) || !/model (?:profile|preset)/iu.test(error.message)) return false;
    if (this.retiredClients.has(client)) return true;
    const refusals = this.presetRefusals.get(client) ?? { count: 0, since: Date.now() };
    refusals.count += 1;
    this.presetRefusals.set(client, refusals);
    const worthAsking = refusals.count === 1 || (refusals.count <= PRESET_RETRIES && Date.now() - refusals.since < PRESET_RETRY_WINDOW_MS);
    if (error.code === AUTH_REQUIRED && !client.exited && worthAsking) {
      await new Promise<void>((resolve) => setTimeout(resolve, this.options.presetRetryDelayMs ?? PRESET_RETRY_DELAY_MS));
      return true;
    }
    this.rejectedPresets.set(preset, error.message);
    this.retireClient(client);
    return true;
  }

  private retireClient(client: AcpClient): void {
    this.retiredClients.add(client);
    if (this.client === client) this.client = undefined;
    this.closeUnusedClient(client);
  }

  private closeUnusedClient(client: AcpClient): boolean {
    if (client.exited || [...this.chats.values()].some((entry) => entry.openedClient === client)) return false;
    if (this.client === client) this.client = undefined;
    client.close();
    return true;
  }

  private async ensureProcess(sessionId: string): Promise<AcpClient> {
    const chat = this.chatFor(sessionId);
    for (;;) {
      const client = await this.ensureClient(sessionId);
      try {
        await this.openChat(sessionId, chat, client);
        return client;
      } catch (error) {
        if (!(await this.retriesAfterPreset(client, error))) throw error;
      }
    }
  }

  private async openChat(sessionId: string, chat: AcpChat, client: AcpClient): Promise<void> {
    if (chat.openedClient === client && !(chat.record.delegationAccess && chat.opening)) return;
    if (chat.opening) return chat.opening;
    chat.openedClient = client;
    const opening = this.loadChat(sessionId, chat, client)
      .catch((error: unknown) => {
        if (chat.openedClient === client) chat.openedClient = undefined;
        throw error;
      })
      .finally(() => {
        if (chat.opening === opening) chat.opening = undefined;
      });
    chat.opening = opening;
    return opening;
  }

  private async startProcess(sessionId: string, workspace: string, reader = false, preset?: string): Promise<AcpClient> {
    const stepTimeout = this.options.startStepTimeoutMs ?? START_STEP_TIMEOUT_MS;
    const agent = await withinStep(this.options.detect(), `${this.profile.binaryLabel} 설치 확인`, stepTimeout);
    if (!agent.installed) throw new Error(`${this.profile.label}: ${agent.reason ?? "not installed"}`);
    const spawning = this.options.spawn(sessionId, workspace, reader ? workspace : undefined, ...(preset ? [preset] : []));
    const child = await withinStep(spawning, `${this.profile.binaryLabel} 실행`, stepTimeout, (late) => {
      late.kill();
    });
    if (reader) {
      const gone = new Promise<void>((resolve) => child.on("exit", () => resolve()));
      const exits = this.readerExits.get(sessionId) ?? new Set<Promise<void>>();
      this.readerExits.set(sessionId, exits.add(gone));
      void gone.then(() => exits.delete(gone));
    }
    const client = new AcpClient(child, {
      label: `${this.profile.binaryLabel} acp`,
      log: (message, error) => this.log(`${sessionId}: ${message}`, error),
      onExit: (info) => this.onProcessExit(client, info),
    });
    if (reader) this.readerClients.add(client);
    if (preset) this.clientPresets.set(client, preset);
    client.onNotification((method, params) => {
      if (method === "session/update") this.onNotification(client, params as AcpSessionNotification);
    });
    client.onRequest(async (method, params, id) => {
      if (reader && method === "fs/read_text_file")
        throw new AcpError("This session reads files with its own tools", -32602);
      if (reader && (method.startsWith("fs/") || method.startsWith("terminal/")))
        throw new AcpError("This session may only read files", -32602);
      if (method === "session/request_permission") return this.onPermissionRequest(client, params as AcpRequestPermissionRequest);
      if (method === "elicitation/create") return this.onElicitation(client, params as AcpRequestElicitation, id);
      if (method === "fs/read_text_file") return this.readTextFile(params);
      if (method === "fs/write_text_file") return this.writeTextFile(client, params);
      if (method === "terminal/create") return this.createTerminal(params);
      if (method === "terminal/output") return this.terminalOutput(params);
      if (method === "terminal/wait_for_exit") return this.waitForTerminalExit(params);
      if (method === "terminal/kill") return this.killTerminal(params);
      if (method === "terminal/release") return this.releaseTerminal(params);
      throw new AcpError(`Unsupported client method: ${method}`, -32601);
    });
    try {
      const fsAvailable = Boolean(this.options.fs);
      const init = await client.request<AcpInitializeResult>("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: fsAvailable && !reader, writeTextFile: fsAvailable && !reader },
          terminal: Boolean(this.options.terminal) && !reader,
          elicitation: { form: {} },
        },
        clientInfo: { name: "Themis" },
      });
      if (init.protocolVersion !== ACP_PROTOCOL_VERSION)
        throw new Error(`${this.profile.label} speaks ACP ${init.protocolVersion}; Themis speaks ${ACP_PROTOCOL_VERSION}`);
      if (this.disposed) throw new Error(`${this.profile.label} controller is disposed`);
      if (!reader) this.client = client;
      return client;
    } catch (error) {
      client.close();
      if (this.client === client) this.client = undefined;
      throw error;
    }
  }

  private delegationPort(): AcpDelegationPort | undefined {
    return this.options.delegationPort ?? registeredAcpDelegationPort();
  }

  private workerPermission(chat: AcpChat): DelegationPermission | undefined {
    const access = chat.record.delegationAccess;
    return access ? delegationPermission(this.profile.agentKind, access) : undefined;
  }

  private async delegationServers(chat: AcpChat): Promise<AcpMcpServer[]> {
    const port = this.delegationPort();
    if (!port) return [];
    try {
      return await withinStep(
        port.mcpServers(chat.record.id),
        "위임 도구 준비",
        this.options.startStepTimeoutMs ?? START_STEP_TIMEOUT_MS,
      );
    } catch (error) {
      this.log(`could not offer delegation to ${chat.record.id}`, error);
      return [];
    }
  }

  private async applyWorkerMode(chat: AcpChat, client: AcpClient): Promise<void> {
    const modeId = chat.record.delegationAccess && chat.record.launch?.permissionMode;
    if (!modeId) return;
    await client.request("session/set_mode", { sessionId: chat.acpSessionId, modeId });
    chat.mode = modeId;
  }

  private async loadChat(sessionId: string, chat: AcpChat, client: AcpClient): Promise<void> {
    this.setStatus(sessionId, "idle");
    const offered = chat.record.orchestrator === true && !chat.record.delegationAccess;
    const mcpServers = offered && this.delegationPort() ? await this.delegationServers(chat) : [];
    if (this.chats.get(sessionId) !== chat || chat.openedClient !== client) return;
    let historyShown = false;
    let loadedAgain = false;
    if (chat.record.acpSessionId) {
      const loadingId = chat.record.acpSessionId;
      const previousAcpSessionId = chat.acpSessionId;
      chat.acpSessionId = loadingId;
      this.sessionByAcpId.set(loadingId, sessionId);
      const previous = chat.items;
      chat.items = [];
      chat.itemIndex.clear();
      chat.messages.clear();
      chat.receivedText.clear();
      chat.thoughts.clear();
      chat.tools.clear();
      chat.plan = undefined;
      chat.replaying = true;
      try {
        const loaded = await client.request<AcpLoadSessionResult>(
          "session/load",
          { sessionId: loadingId, cwd: chat.record.workspace, mcpServers },
          120_000,
        );
        if (this.chats.get(sessionId) !== chat || chat.openedClient !== client) return;
        this.applySessionState(chat, loaded);
        loadedAgain = true;
      } catch (error) {
        if (this.chats.get(sessionId) !== chat || chat.openedClient !== client) return;
        chat.items = previous;
        chat.itemIndex.clear();
        chat.messages.clear();
        chat.receivedText.clear();
        chat.thoughts.clear();
        chat.tools.clear();
        for (const [index, item] of previous.entries()) {
          chat.itemIndex.set(item.id, index);
          this.indexItem(chat, item);
        }
        if (!(error instanceof AcpError && error.code === -32002)) {
          if (this.sessionByAcpId.get(loadingId) === sessionId) this.sessionByAcpId.delete(loadingId);
          chat.acpSessionId = previousAcpSessionId;
          if (previousAcpSessionId) this.sessionByAcpId.set(previousAcpSessionId, sessionId);
          this.log(`could not load ${sessionId}`, error);
          throw error;
        }
        if (this.sessionByAcpId.get(loadingId) === sessionId) this.sessionByAcpId.delete(loadingId);
        chat.acpSessionId = undefined;
        chat.record.acpSessionId = undefined;
        this.log(`could not load ${sessionId}; opening a new agent conversation`, error);
        this.addNotice(chat, this.profile.label, "이전 대화를 불러오지 못해 새 대화로 이어갑니다.", "warning");
      } finally {
        chat.replaying = false;
      }
      historyShown = true;
    }
    if (!chat.acpSessionId) {
      const created = await client.request<AcpNewSessionResult>(
        "session/new",
        { cwd: chat.record.workspace, mcpServers },
        120_000,
      );
      if (this.chats.get(sessionId) !== chat || chat.openedClient !== client) return;
      chat.acpSessionId = created.sessionId;
      this.sessionByAcpId.set(created.sessionId, sessionId);
      chat.record.acpSessionId = created.sessionId;
      this.options.store.reportSession(sessionId, created.sessionId);
      this.applySessionState(chat, created);
      await this.applyLaunch(sessionId, client, chat.record.launch, chat.record.modelPreset);
    }
    if (this.chats.get(sessionId) !== chat || chat.openedClient !== client) return;
    if (loadedAgain) await this.restoreRoleModels(chat, client);
    if (!chat.record.delegationAccess) this.profile.roleModels?.warm();
    if (this.chats.get(sessionId) !== chat || chat.openedClient !== client) return;
    await this.applyWorkerMode(chat, client);
    if (this.chats.get(sessionId) !== chat || chat.openedClient !== client) return;
    if (historyShown) {
      this.bump(sessionId);
      this.bumpTranscript(chat);
      this.options.emit({ type: "transcript.invalidated", sessionId });
    }
    this.emitConfig(sessionId);
    this.emitCommands(sessionId);
    this.bump(sessionId);
    this.setStatus(sessionId, "idle");
    this.emitUpdated(sessionId);
    this.touchIdleTranscript(sessionId);
    this.restReader(sessionId);
  }

  private onNotification(client: AcpClient, notification: AcpSessionNotification): void {
    const acpSessionId = typeof notification?.sessionId === "string" ? notification.sessionId : undefined;
    const sessionId = acpSessionId ? this.sessionByAcpId.get(acpSessionId) : this.soleOpenedSession(client);
    if (!sessionId) return;
    this.onSessionUpdate(sessionId, client, notification);
  }

  private soleOpenedSession(client: AcpClient): string | undefined {
    const opened = [...this.chats].filter(([, chat]) => chat.openedClient === client);
    return opened.length === 1 ? opened[0]?.[0] : undefined;
  }

  private onProcessExit(client: AcpClient, info: { code: number | null; signal: string | null; stderr: string }): void {
    if (this.client === client) this.client = undefined;
    const affected = [...this.chats.entries()].filter(([, chat]) => chat.openedClient === client);
    if (!this.readerClients.has(client) && !this.retiredClients.has(client)) this.stopTerminals();
    for (const [sessionId, chat] of affected) {
      chat.openedClient = undefined;
      const wasWorking = chat.working || chat.activePrompts > 0;
      this.haltChat(chat);
      if (wasWorking)
        this.reportTurn(sessionId, chat, this.answerSoFar(chat), { outcome: "exited", exitCode: info.code });
      if (info.code !== null && info.code !== 0 && wasWorking)
        this.addNotice(chat, this.profile.label, info.stderr.trim() || `${this.profile.binaryLabel} acp exited with ${info.code}`, "warning");
      this.setStatus(sessionId, "idle");
      this.emitUpdated(sessionId);
      if (!this.disposed && !client.closing)
        this.log(`${sessionId}: ${this.profile.binaryLabel} acp exited${info.code === null ? "" : ` (${info.code})`}`);
    }
    if (affected.length === 0 && !this.disposed && !client.closing)
      this.log(`${this.profile.binaryLabel} acp exited${info.code === null ? "" : ` (${info.code})`}`);
  }

  private haltChat(chat: AcpChat): void {
    for (const pending of chat.pending.values()) {
      pending.resolve({ outcome: { outcome: "cancelled" } });
      this.updateTool(chat, pending.toolId, (tool) => ({ ...tool, status: "cancelled" }));
    }
    chat.pending.clear();
    chat.queued = [];
    this.cancelQuestions(chat);
    for (const id of chat.streamingMessages) {
      const message = chat.messages.get(id);
      if (message) this.setItem(chat, { ...message, streaming: false });
    }
    for (const id of chat.streamingThoughts) {
      const thought = chat.thoughts.get(id);
      if (thought) this.setItem(chat, { ...thought, streaming: false });
    }
    chat.streamingMessages.clear();
    chat.streamingThoughts.clear();
    chat.working = false;
    chat.compacting = false;
    chat.compactionTokensBefore = undefined;
    chat.usageUpdatedInTurn = false;
    chat.turnStartedAt = undefined;
  }

  private onSessionUpdate(sessionId: string, client: AcpClient, notification: AcpSessionNotification): void {
    const chat = this.chats.get(sessionId);
    if (!chat || chat.openedClient !== client) return;
    const update = notification.update;
    if (!update || typeof update.sessionUpdate !== "string") return;
    switch (update.sessionUpdate) {
      case "user_message_chunk":
        if (chat.replaying) this.chunkMessage(chat, "user", update);
        return;
      case "agent_message_chunk":
        this.chunkMessage(chat, "assistant", update);
        return;
      case "agent_thought_chunk":
        this.chunkThought(chat, update);
        return;
      case "tool_call":
        this.applyTool(chat, update);
        return;
      case "tool_call_update":
        this.applyTool(chat, update);
        return;
      case "plan":
        this.applyPlan(chat, update);
        return;
      case "available_commands_update":
        if (Array.isArray(update.availableCommands)) {
          chat.commands = update.availableCommands.map((command) => availableCommand(command));
          if (!chat.replaying) this.emitCommands(sessionId);
        }
        return;
      case "session_info_update": {
        const title = typeof update.title === "string" ? update.title.trim() : "";
        const record = this.options.store.get(sessionId);
        if (title && record && isDefaultSessionTitle(record.title)) {
          this.options.store.rename(sessionId, title);
          chat.record.title = title;
          if (!chat.replaying) this.emitUpdated(sessionId);
        }
        return;
      }
      case "current_mode_update":
        if (typeof update.currentModeId === "string") {
          chat.mode = update.currentModeId;
          const mode = chat.configs.find((entry) => entry.category === "mode" || entry.id === "mode");
          if (mode) mode.currentValue = update.currentModeId;
          if (!chat.replaying) {
            this.emitConfig(sessionId);
            this.emitUpdated(sessionId);
          }
        }
        return;
      case "config_option_update":
        if (Array.isArray(update.configOptions)) {
          chat.configs = update.configOptions;
          if (!chat.replaying) {
            this.emitConfig(sessionId);
            this.emitUpdated(sessionId);
          }
        }
        return;
      case "usage_update":
        if (typeof update.used === "number" && typeof update.size === "number" && update.size > 0) {
          chat.usage = { used: update.used, size: update.size };
          if (chat.working) chat.usageUpdatedInTurn = true;
          if (!chat.replaying) {
            this.bump(sessionId);
            this.emitUpdated(sessionId);
          }
        }
        return;
      case "notice":
        if (typeof update.title === "string")
          this.addNotice(
            chat,
            update.title,
            typeof update.description === "string" ? update.description : "",
            update.severity === "error" ? "warning" : update.severity === "success" ? "success" : "neutral",
          );
        return;
      default:
        return;
    }
  }

  private chunkMessage(chat: AcpChat, role: "user" | "assistant", update: AcpSessionUpdate): void {
    const block = update.content;
    if (!block || Array.isArray(block) || block.type !== "text" || !block.text) return;
    if (role === "assistant") chat.turnSpoke = true;
    const live = role === "assistant" && chat.working;
    const key = update.messageId ?? `${chat.turnSeq}:${role}`;
    const id = `${chat.record.id}:msg:${key}`;
    const existing = chat.messages.get(id);
    const received = (chat.receivedText.get(id) ?? existing?.content ?? "") + block.text;
    chat.receivedText.set(id, received);
    const content = role === "assistant" ? this.shownText(received, live) : received;
    if (existing) {
      const next: ChatMessage = { ...existing, content, streaming: live };
      this.setItem(chat, next);
      if (role === "assistant" && !chat.replaying)
        this.options.emit(
          withTranscriptRevision(
            content.startsWith(existing.content)
              ? {
                  type: "message.delta",
                  sessionId: chat.record.id,
                  messageId: id,
                  delta: content.slice(existing.content.length),
                  streaming: live,
                }
              : { type: "message.updated", message: next },
            this.transcriptRevisionOf(chat),
          ),
        );
      return;
    }
    if (role === "assistant" && chat.currentAssistant && chat.currentAssistant !== id) this.settleMessage(chat, chat.currentAssistant);
    if (live) this.landSteers(chat);
    const row: ChatMessage = {
      id,
      kind: "message",
      sessionId: chat.record.id,
      role,
      content,
      createdAt: clockLabel(Date.now()),
      streaming: live,
    };
    this.appendItem(chat, row);
    if (role === "assistant") {
      chat.currentAssistant = id;
      if (live) chat.streamingMessages.add(id);
      else if (!chat.replaying) this.announceBackground(chat);
    }
  }

  private shownText(received: string, streaming: boolean): string {
    return this.profile.agentKind === "antigravity" ? withoutInventedSystemMessages(received, streaming) : received;
  }

  private chunkThought(chat: AcpChat, update: AcpSessionUpdate): void {
    const block = update.content;
    if (!block || Array.isArray(block) || block.type !== "text" || !block.text) return;
    const live = chat.working;
    const key = update.messageId ?? `${chat.turnSeq}:thought`;
    const id = `${chat.record.id}:thought:${key}`;
    const existing = chat.thoughts.get(id);
    if (existing) {
      const next: ThoughtActivity = { ...existing, content: existing.content + block.text, streaming: live };
      this.setItem(chat, next);
      if (!chat.replaying)
        this.options.emit(
          withTranscriptRevision(
            { type: "thought.delta", sessionId: chat.record.id, thoughtId: id, delta: block.text, streaming: live },
            this.transcriptRevisionOf(chat),
          ),
        );
      return;
    }
    if (chat.currentThought && chat.currentThought !== id) this.settleThought(chat, chat.currentThought);
    if (live) this.landSteers(chat);
    const row: ThoughtActivity = {
      id,
      kind: "thought",
      sessionId: chat.record.id,
      content: block.text,
      createdAt: clockLabel(Date.now()),
      streaming: live,
    };
    this.appendItem(chat, row);
    chat.currentThought = id;
    if (live) chat.streamingThoughts.add(id);
  }

  private announceBackground(chat: AcpChat): void {
    if (this.unread.has(chat.record.id)) return;
    this.setStatus(chat.record.id, this.statuses.get(chat.record.id) ?? "idle", "message");
  }

  private applyTool(chat: AcpChat, update: AcpSessionUpdate): void {
    if (typeof update.toolCallId !== "string") return;
    const rowId = `${chat.record.id}:${update.toolCallId}`;
    if (typeof update.kind === "string") chat.toolKinds.set(rowId, update.kind);
    const known = chat.tools.get(rowId);
    const content = outputOf(Array.isArray(update.content) ? update.content : undefined);
    const rawInput = update.rawInput;
    const rawOutput = update.rawOutput;
    const command = commandOf(rawInput);
    const status = update.status ? toolStatus(update.status) : (known?.status ?? "pending");
    const name = update.name ?? known?.name ?? update.kind ?? "tool";
    const description = update.title ?? known?.description ?? name;
    const target = update.locations?.[0]?.path ?? content.path ?? known?.targetPath;
    const rawOut = content.output ?? known?.output ?? (typeof rawOutput === "string" ? rawOutput : undefined);
    const output = capAcpToolText(rawOut);
    const diff = capAcpToolText(content.diff ?? known?.diff);
    const row: ToolActivity = {
      id: rowId,
      kind: "tool",
      sessionId: chat.record.id,
      name,
      description,
      ...(command ?? known?.command ? { command: command ?? known?.command } : {}),
      status,
      createdAt: known?.createdAt ?? clockLabel(Date.now()),
      ...(output ? { output } : {}),
      ...(diff ? { diff } : {}),
      ...(target ? { targetPath: target } : {}),
      ...(known?.permissionOptions ? { permissionOptions: known.permissionOptions } : {}),
    };
    chat.tools.set(rowId, row);
    const index = chat.itemIndex.get(rowId);
    if (index !== undefined) {
      chat.items[index] = row;
      if (!chat.replaying) {
        this.bump(chat.record.id);
        this.options.emit(withTranscriptRevision({ type: "tool.updated", tool: row }, this.bumpTranscript(chat)));
      }
    } else {
      if (chat.working) this.landSteers(chat);
      this.appendItem(chat, row);
    }
  }

  private applyPlan(chat: AcpChat, update: AcpSessionUpdate): void {
    if (!Array.isArray(update.entries)) return;
    const id = `${chat.record.id}:plan`;
    const plan: PlanActivity = {
      id,
      kind: "plan",
      sessionId: chat.record.id,
      entries: update.entries.map((entry) => ({ content: entry.content, status: entry.status })),
      createdAt: chat.plan?.createdAt ?? clockLabel(Date.now()),
    };
    this.setItem(chat, plan);
    chat.plan = plan;
    if (!chat.replaying)
      this.options.emit(withTranscriptRevision({ type: "plan.updated", plan }, this.transcriptRevisionOf(chat)));
  }

  private settleMessage(chat: AcpChat, id: string): void {
    const message = chat.messages.get(id);
    if (!message) return;
    const received = chat.receivedText.get(id);
    const content = received === undefined ? message.content : this.shownText(received, false);
    const settled: ChatMessage = { ...message, content, streaming: false };
    this.setItem(chat, settled);
    chat.streamingMessages.delete(id);
    if (!chat.replaying)
      this.options.emit(
        withTranscriptRevision({ type: "message.updated", message: settled }, this.transcriptRevisionOf(chat)),
      );
  }

  private settleThought(chat: AcpChat, id: string): void {
    const thought = chat.thoughts.get(id);
    if (!thought) return;
    const settled: ThoughtActivity = { ...thought, streaming: false };
    this.setItem(chat, settled);
    chat.streamingThoughts.delete(id);
    if (!chat.replaying) {
      this.options.emit(
        withTranscriptRevision(
          { type: "thought.delta", sessionId: chat.record.id, thoughtId: id, delta: "", streaming: false },
          this.transcriptRevisionOf(chat),
        ),
      );
    }
  }


  private async runPrompt(
    sessionId: string,
    client: AcpClient,
    prompt: AcpContentBlock[],
    compact = false,
  ): Promise<void> {
    const chat = this.chatFor(sessionId);
    if (!chat.acpSessionId) return;
    chat.working = true;
    chat.compacting = compact;
    chat.compactionTokensBefore = compact ? (chat.usage?.used ?? 0) : undefined;
    chat.usageUpdatedInTurn = false;
    chat.cancelRequested = false;
    chat.interrupted = false;
    chat.turnSpoke = false;
    chat.turnStartedAt = Date.now();
    chat.turnSeq += 1;
    chat.turnOutcome = undefined;
    chat.turnEnd = undefined;
    chat.turnStartIndex = chat.items.length;
    chat.activity = compact ? "세션 context 압축 중" : "응답을 기다리는 중";
    chat.activePrompts += 1;
    this.announceTurn(sessionId);
    this.setStatus(sessionId, "running");
    this.emitUpdated(sessionId);
    let outcome: TurnOutcome = TURN_ENDED;
    try {
      const result = await client.request<AcpPromptResponse>(
        "session/prompt",
        { sessionId: chat.acpSessionId, prompt },
        0,
      );
      const reason = typeof result?.stopReason === "string" ? result.stopReason : "";
      outcome = turnOutcome(reason);
      chat.turnEnd = turnEndOf(reason);
    } catch (error) {
      if (!chat.cancelRequested && !chat.interrupted) {
        outcome = { failed: true, activity: "failed" };
        const message = error instanceof Error ? error.message : String(error);
        chat.turnEnd = { outcome: "failed", detail: message };
        this.addNotice(chat, this.profile.label, message, "warning");
      } else chat.turnEnd = { outcome: "cancelled" };
    } finally {
      chat.activePrompts = Math.max(0, chat.activePrompts - 1);
      chat.turnOutcome = outcome;
      if (chat.activePrompts === 0) await this.finishTurn(sessionId, chat, client);
    }
  }

  private async finishTurn(sessionId: string, chat: AcpChat, client: AcpClient): Promise<void> {
    if (chat.cancelRequested) chat.unreadSteers = [];
    else this.landSteers(chat);
    for (const id of [...chat.streamingMessages]) this.settleMessage(chat, id);
    for (const id of [...chat.streamingThoughts]) this.settleThought(chat, id);
    this.settleTurnDependents(chat);
    const outcome = chat.turnOutcome ?? TURN_ENDED;
    const end: TurnEnd = chat.cancelRequested ? { outcome: "cancelled" } : (chat.turnEnd ?? { outcome: "completed" });
    const answer = this.answerSoFar(chat);
    const next = chat.cancelRequested ? undefined : chat.queued.shift();
    const wasCompacting = chat.compacting;
    const compactionTokensBefore = chat.compactionTokensBefore ?? 0;
    const usageUpdated = chat.usageUpdatedInTurn;
    chat.compacting = false;
    chat.compactionTokensBefore = undefined;
    chat.usageUpdatedInTurn = false;
    if (!chat.cancelRequested) {
      if (outcome.notice) this.addNotice(chat, this.profile.label, outcome.notice, outcome.tone ?? "neutral");
      else if (wasCompacting && !outcome.failed) {
        if (!usageUpdated) chat.usage = undefined;
        if (!chat.turnSpoke) {
          const item: CompactionActivity = {
            id: `${chat.record.id}:compaction:${chat.turnSeq}:${Date.now()}`,
            kind: "compaction",
            sessionId: chat.record.id,
            tokensBefore: compactionTokensBefore,
            summary: "",
            createdAt: clockLabel(Date.now()),
          };
          this.appendItem(chat, item);
        }
      } else if (!next && outcome.activity === "completed" && !chat.turnSpoke)
        this.addNotice(chat, this.profile.label, "에이전트가 마무리 메시지 없이 턴을 끝냈습니다.", "neutral");
    }
    chat.interrupted = false;
    chat.turnStartedAt = undefined;
    chat.activity = undefined;
    chat.turnOutcome = undefined;
    this.options.store.touch(sessionId);
    if (next) {
      try {
        const body = await this.promptBlocks(chat, next);
        this.appendUser(chat, next);
        void this.runPrompt(
          sessionId,
          this.chatFor(sessionId).openedClient ?? client,
          body,
          isCompactInput(next),
        );
      } catch (error) {
        chat.working = false;
        const message = error instanceof Error ? error.message : String(error);
        this.addNotice(chat, this.profile.label, message, "warning");
        this.setStatus(sessionId, "failed", "failed");
        this.emitUpdated(sessionId);
        this.reportTurn(sessionId, chat, answer, { outcome: "failed", detail: message });
      }
      return;
    }
    chat.working = false;
    this.setStatus(sessionId, outcome.failed ? "failed" : "idle", outcome.activity);
    this.emitUpdated(sessionId);
    this.reportTurn(sessionId, chat, answer, end);
    this.restReader(sessionId);
  }

  private announceTurn(sessionId: string): void {
    try {
      this.delegationPort()?.turnStarted?.(sessionId);
    } catch (error) {
      this.log(`could not announce the turn of ${sessionId}`, error);
    }
  }

  private answerSoFar(chat: AcpChat): string {
    return turnAnswer(chat.items.slice(chat.turnStartIndex), { earlierTurns: true }).text;
  }

  private reportTurn(
    sessionId: string,
    chat: AcpChat,
    answer: string,
    end: Pick<AcpTurnReport, "outcome" | "detail" | "exitCode">,
  ): void {
    if (this.disposed || chat.reportedTurn === chat.turnSeq || this.chats.get(sessionId) !== chat) return;
    chat.reportedTurn = chat.turnSeq;
    try {
      this.delegationPort()?.turnEnded({ sessionId, answer, ...end });
    } catch (error) {
      this.log(`could not report the turn of ${sessionId}`, error);
    }
  }

  private async promptBlocks(_chat: AcpChat, input: ResolvedMessageInput): Promise<AcpContentBlock[]> {
    const blocks: AcpContentBlock[] = [];
    const body = input.text.trim();
    if (body) blocks.push({ type: "text", text: body });
    for (const image of input.images) {
      if (image.data) blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
    }
    for (const file of input.files) {
      if (!file.nativePath) throw new Error(`${file.name}: 첨부 파일 경로를 찾지 못했습니다`);
      blocks.push({
        type: "resource_link",
        uri: fileUrl(file.nativePath),
        name: file.name,
        mimeType: file.mimeType,
        size: file.size,
      });
    }
    const originals = input.files.flatMap(({ nativePath, originalPath }) =>
      nativePath && originalPath && originalPath !== nativePath ? [{ path: nativePath, originalPath }] : [],
    );
    if (originals.length > 0) blocks.push({ type: "text", text: `\n\n${localFilesBlock(originals)}` });
    if (blocks.length === 0) blocks.push({ type: "text", text: "" });
    return blocks;
  }

  private landSteers(chat: AcpChat): void {
    if (chat.replaying) return;
    for (const steer of chat.unreadSteers.splice(0)) this.appendUser(chat, steer);
  }

  private appendUser(chat: AcpChat, input: ResolvedMessageInput): void {
    const id = `${chat.record.id}:user:${chat.turnSeq}:${Date.now()}`;
    const row: ChatMessage = {
      id,
      kind: "message",
      sessionId: chat.record.id,
      role: "user",
      content:
        [input.text.trim(), input.files.length > 0 ? localFilesBlock(input.files.map((file) => ({ path: file.name }))) : ""]
          .filter(Boolean)
          .join("\n\n") || `[${input.images.length} images]`,
      ...(input.images.length > 0
        ? {
            images: input.images.map((image) => ({
              id: image.id,
              name: image.name,
              mimeType: image.mimeType,
              data: image.data,
            })),
          }
        : {}),
      createdAt: clockLabel(Date.now()),
      streaming: false,
    };
    this.appendItem(chat, row);
  }


  private async onPermissionRequest(client: AcpClient, params: AcpRequestPermissionRequest): Promise<{ outcome: AcpPermissionOutcome }> {
    const acpSessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
    const sessionId = acpSessionId ? this.sessionByAcpId.get(acpSessionId) : this.soleOpenedSession(client);
    const chat = sessionId ? this.chats.get(sessionId) : undefined;
    if (!sessionId || !chat || chat.openedClient !== client || typeof params?.toolCall?.toolCallId !== "string")
      return { outcome: { outcome: "cancelled" } };
    const toolId = `${chat.record.id}:${params.toolCall.toolCallId}`;
    const tool = params.toolCall;
    const command = commandOf(tool.rawInput);
    const options = Array.isArray(params.options) ? params.options : [];
    if (options.length === 0) return { outcome: { outcome: "cancelled" } };
    this.applyTool(
      chat,
      {
        sessionUpdate: "tool_call_update",
        toolCallId: tool.toolCallId,
        ...(tool.title ? { title: tool.title } : {}),
        ...(tool.name ? { name: tool.name } : {}),
        ...(tool.kind ? { kind: tool.kind } : {}),
        ...(tool.status ? { status: tool.status } : {}),
        ...(tool.rawInput !== undefined ? { rawInput: tool.rawInput } : {}),
      },
    );
    const permission = this.workerPermission(chat);
    const kind = chat.toolKinds.get(toolId);
    if (kind && permission?.rejectToolKinds.includes(kind)) {
      this.updateTool(chat, toolId, (row) => ({ ...row, status: "denied" }));
      const once = options.find((option) => option.kind === "reject_once");
      return { outcome: once ? { outcome: "selected", optionId: once.optionId } : { outcome: "cancelled" } };
    }
    const match =
      command && this.options.commandRules
        ? matchCommandRule(await this.options.commandRules.rulesForWorkspace(chat.record.workspace).catch(() => []), "bash", command)
        : undefined;
    if (match) {
      const choice = options.find((option) => (match.decision === "allow" ? option.kind.startsWith("allow") : option.kind.startsWith("reject")));
      if (choice) {
        this.updateTool(chat, toolId, (row) => ({ ...row, autoDecision: match, status: match.decision === "allow" ? "approved" : "denied" }));
        return { outcome: { outcome: "selected", optionId: choice.optionId } };
      }
    }
    const permissionOptions = options.map((option) => ({
      optionId: option.optionId,
      kind: option.kind,
      name: option.name,
    }));
    const { promise, resolve } = deferred<{ outcome: AcpPermissionOutcome }>();
    const pending: PendingApproval = {
      toolId,
      sessionId,
      toolName: tool.name ?? tool.title ?? "tool",
      ...(command ? { command } : {}),
      options,
      resolve,
    };
    chat.pending.set(toolId, pending);
    this.updateTool(chat, toolId, (row) => ({ ...row, status: "approval-required", permissionOptions }));
    this.setStatus(sessionId, "waiting", "permission");
    return promise;
  }

  private findApproval(toolId: string): PendingApproval | undefined {
    for (const chat of this.chats.values()) {
      const pending = chat.pending.get(toolId);
      if (pending) return pending;
    }
    return undefined;
  }

  private onElicitation(
    client: AcpClient,
    params: AcpRequestElicitation,
    requestId: string | number,
  ): Promise<AcpElicitationResult> {
    const acpSessionId = typeof params?.sessionId === "string" ? params.sessionId : undefined;
    const sessionId = acpSessionId ? this.sessionByAcpId.get(acpSessionId) : this.soleOpenedSession(client);
    const chat = sessionId ? this.chats.get(sessionId) : undefined;
    if (!sessionId || !chat || chat.openedClient !== client)
      return Promise.reject(new AcpError("This session's agent is not running", -32002));
    const mode = typeof params?.mode === "string" ? params.mode : undefined;
    if (mode !== "form") return Promise.reject(new AcpError(`Unsupported elicitation mode: ${mode ?? "none"}`, -32602));
    const message = typeof params.message === "string" && params.message.trim() ? params.message.trim() : `${this.profile.label} asks a question`;
    const schema: AcpElicitationSchema =
      params.requestedSchema && typeof params.requestedSchema === "object" ? params.requestedSchema : {};
    const properties = schema.properties && typeof schema.properties === "object" ? schema.properties : {};
    const fields = Object.entries(properties);
    if (fields.length === 0) return Promise.resolve({ action: "accept", content: {} });
    const key = String(requestId);
    const { promise, resolve } = deferred<AcpElicitationResult>();
    const ask: PendingAsk = { key, fields: new Map(), resolve };
    const askId = chat.askSeq++;
    const createdAt = clockLabel(Date.now());
    for (const [index, [name, field]] of fields.entries()) {
      const cardId = `${chat.record.id}:ask:${askId}:${index}`;
      ask.fields.set(name, { cardId, field });
      const choices = elicitationChoices(field);
      const row: QuestionActivity = {
        id: cardId,
        kind: "question",
        sessionId: chat.record.id,
        question: elicitationQuestion(message, name, field),
        options: choices.map((choice) => ({
          label: choice.label,
          ...(field.default === choice.value ? { recommended: true } : {}),
        })),
        multi: field.type === "array",
        status: "pending",
        createdAt,
        answerable: true,
        tag: "pending",
        expectedSessionId: chat.record.id,
      };
      this.appendItem(chat, row);
      this.options.emit(
        withTranscriptRevision({ type: "question.updated", question: row }, this.transcriptRevisionOf(chat)),
      );
    }
    chat.elicit.set(key, ask);
    this.setStatus(sessionId, "waiting", "permission");
    return promise;
  }

  private updateQuestion(chat: AcpChat, id: string, change: (row: QuestionActivity) => QuestionActivity): void {
    const current = chat.items.find((item) => item.id === id);
    if (current?.kind !== "question") return;
    const next = change(current);
    this.setItem(chat, next);
    this.options.emit(
      withTranscriptRevision({ type: "question.updated", question: next }, this.transcriptRevisionOf(chat)),
    );
  }

  private applySessionState(chat: AcpChat, result: AcpNewSessionResult | AcpLoadSessionResult): void {
    if (Array.isArray(result.configOptions)) chat.configs = result.configOptions;
    chat.mode = result.modes?.currentModeId ?? configValue(chat.configs, "mode");
  }

  private async applyLaunch(
    sessionId: string,
    client: AcpClient,
    launch: AntigravityAcpSessionRecord["launch"],
    explicitPreset?: string,
  ): Promise<void> {
    const chat = this.chatFor(sessionId);
    if (!chat.acpSessionId) return;
    const model = chat.configs.find((option) => option.category === "model" || option.id === "model");
    let preset = explicitPreset;
    let presetFromDefault = false;
    const presetUnavailable = (configured: string, reason: string): void => {
      if (configured === DEFAULT_MODEL_PRESET) return;
      const options = chat.configs.find((option) => option.id === model?.id);
      const current = options ? toAgentConfigOption(options) : undefined;
      const started = current?.options?.find((entry) => entry.value === current.currentValue)?.name ?? current?.currentValue;
      const cause = reason.replace(/^(?:Internal error|Invalid params): /u, "").split(". ")[0]!;
      this.addNotice(
        chat,
        this.profile.label,
        `기본 프리셋 '${configured}'을(를) 적용하지 못해 ${started ? `'${started}'` : "기본 모델"}(으)로 시작합니다: ${cause}`,
        "warning",
      );
    };
    if (!preset && !launch?.model) {
      const configured = await this.configuredPreset();
      const rejected = configured && this.rejectedPresets.get(configured);
      if (configured && rejected) presetUnavailable(configured, rejected);
      else if (configured) {
        preset = configured;
        presetFromDefault = true;
      }
    }
    if (!launch && !preset) return;
    const set = async (configId: string, value: string): Promise<boolean> => {
      try {
        const result = await client.request<{ configOptions?: AcpConfigOption[] }>("session/set_config_option", {
          sessionId: chat.acpSessionId,
          configId,
          value,
        });
        if (Array.isArray(result?.configOptions)) chat.configs = result.configOptions;
        return true;
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (presetFromDefault && value === preset) presetUnavailable(value, reason);
        else this.addNotice(chat, this.profile.label, `설정을 적용하지 못했습니다: ${reason}`, "warning");
        return false;
      }
    };
    const requestedModel = launch?.model ?? preset;
    const alreadyOnPreset = !launch?.model && model?.currentValue === preset;
    if (requestedModel && model && !alreadyOnPreset) await set(model.id, requestedModel);
    const effort = chat.configs.find((option) => option.category === "thought_level" || option.id === "thinking");
    if (launch?.effort && effort) {
      const requested = launch.effort;
      const offered = configOptionValues(effort);
      const value = offered.length === 0 ? requested : nearestEffort(requested, offered);
      if (value) {
        const applied = await set(effort.id, value);
        if (applied && value !== requested)
          this.addNotice(
            chat,
            this.profile.label,
            `이 모델은 '${requested}' 생각 수준을 지원하지 않아 '${value}'로 시작합니다.`,
            "warning",
          );
      }
    }
    if (launch?.permissionMode) {
      try {
        await client.request("session/set_mode", { sessionId: chat.acpSessionId, modeId: launch.permissionMode });
        chat.mode = launch.permissionMode;
      } catch (error) {
        this.addNotice(chat, this.profile.label, `모드를 적용하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`, "warning");
      }
    }
  }

  private emitConfig(sessionId: string): void {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    this.options.emit({ type: "session.config", sessionId, options: chat.configs.map(toAgentConfigOption) });
  }

  private emitCommands(sessionId: string): void {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    this.options.emit({ type: "session.commands", sessionId, commands: chat.commands });
  }

  private setStatus(
    sessionId: string,
    status: SessionStatus,
    activity?: "completed" | "failed" | "permission" | "message",
  ): void {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    const changed = this.statuses.get(sessionId) !== status;
    this.statuses.set(sessionId, status);
    if (changed) this.bump(sessionId);
    if (activity) this.unread.add(sessionId);
    if (changed || activity) this.emitUpdated(sessionId);
    if (activity)
      this.options.emit({
        type: "session.activity",
        sessionId,
        title: chat.record.title,
        unread: true,
        category: activity,
      });
  }

  private bump(sessionId: string): void {
    this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 0) + 1);
    const chat = this.chats.get(sessionId);
    if (chat) chat.revision += 1;
  }

  private bumpTranscript(chat: AcpChat): string {
    chat.transcriptRevision += 1;
    return String(chat.transcriptRevision);
  }

  private transcriptRevisionOf(chat: AcpChat | undefined): string | undefined {
    return chat === undefined || chat.transcriptRevision === 0 ? undefined : String(chat.transcriptRevision);
  }

  private row(record: AntigravityAcpSessionRecord): AgentSession {
    const chat = this.chats.get(record.id);
    const folder = baseName(record.workspace) || record.workspace;
    const changed = record.updatedAt ?? record.createdAt;
    const entry = agentCatalogEntry(this.profile.agentKind);
    const capabilities = {
      ...(entry.chatCapabilities ?? entry.capabilities),
      ...(this.profile.capabilitiesOverride ?? {}),
    };
    const model = chat ? configValue(chat.configs, "model") : undefined;
    const modelName = chat ? configName(chat.configs, "model") : undefined;
    const thinking = chat ? configValue(chat.configs, "thought_level") : undefined;
    const usagePercent = chat?.usage && chat.usage.size > 0 ? Math.round((chat.usage.used / chat.usage.size) * 100) : undefined;
    const live: SessionLiveStatus = {
      ...(chat?.turnStartedAt !== undefined ? { turnStartedAtMs: chat.turnStartedAt } : {}),
      ...(chat?.activity ? { activity: chat.activity } : {}),
      ...(chat?.plan && chat.plan.entries.length > 0 ? { todo: planPhases(chat.plan.entries) } : {}),
      ...(usagePercent !== undefined ? { contextPercent: usagePercent } : {}),
      ...(chat?.usage ? { contextTokens: chat.usage.used, contextWindow: chat.usage.size } : {}),
    };
    const baseStatus = this.statuses.get(record.id) ?? "idle";
    const status = (baseStatus === "running" || baseStatus === "idle") && chat && (chat.pending.size > 0 || chat.elicit.size > 0) ? "waiting" : baseStatus;
    return {
      id: record.id,
      title: record.title,
      subtitle: `${entry.name} · ${folder}`,
      workspace: record.workspace,
      runtime: this.profile.runtime,
      status,
      ...(chat?.compacting ? { phase: "compacting" } : {}),
      ...(this.revisions.has(record.id) ? { runRevision: this.revisions.get(record.id) } : {}),
      updatedAt: recentLabel(changed),
      updatedAtMs: timestampMs(changed),
      ...(record.parentId ? { parentId: record.parentId } : {}),
      pinned: false,
      unread: this.unread.has(record.id),
      accent: this.profile.accent,
      ownership: "gajae",
      attachment: "attached",
      ...(capabilities.approvals ? { approvalChannel: true } : {}),
      agentKind: this.profile.agentKind,
      surfaces: ["chat"],
      capabilities,
      ...(record.orchestrator ? { orchestrator: true } : {}),
      ...(record.worktree ? { worktree: { ...record.worktree } } : {}),
      ...(record.workLink ? { workLink: { ...record.workLink } } : {}),
      ...(model ? { model } : {}),
      ...(modelName ? { modelDisplay: modelName } : {}),
      ...(thinking ? { thinking } : {}),
      ...(chat?.mode ? { mode: chat.mode } : {}),
      ...(usagePercent !== undefined ? { usagePercent } : {}),
      ...(Object.keys(live).length > 0 ? { liveStatus: live } : {}),
    };
  }

  private emitUpdated(sessionId: string): void {
    const record = this.options.store.get(sessionId);
    if (record) this.options.emit({ type: "session.updated", session: this.row(record) });
  }


  private chatFor(sessionId: string): AcpChat {
    const record = this.options.store.get(sessionId);
    if (!record) throw unsupported(this.profile.label, `this ${this.profile.label} chat`, sessionId);
    let chat = this.chats.get(sessionId);
    if (!chat) {
      chat = {
        record,
        items: [],
        itemIndex: new Map(),
        messages: new Map(),
        receivedText: new Map(),
        thoughts: new Map(),
        tools: new Map(),
        configs: [],
        commands: [],
        revision: 0,
        transcriptRevision: 0,
        replaying: false,
        working: false,
        activePrompts: 0,
        unreadSteers: [],
        cancelRequested: false,
        turnSeq: 0,
        streamingMessages: new Set(),
        streamingThoughts: new Set(),
        pending: new Map(),
        queued: [],
        elicit: new Map(),
        askSeq: 0,
        turnSpoke: false,
        toolKinds: new Map(),
        turnStartIndex: 0,
        compacting: false,
        usageUpdatedInTurn: false,
      };
      this.chats.set(sessionId, chat);
    }
    return chat;
  }

  private chatItems(sessionId: string): TranscriptItem[] {
    return (this.chats.get(sessionId)?.items ?? []).map((item) => ({ ...item }));
  }

  private indexItem(chat: AcpChat, item: TranscriptItem): void {
    if (item.kind === "message") chat.messages.set(item.id, item);
    else if (item.kind === "thought") chat.thoughts.set(item.id, item);
    else if (item.kind === "tool") chat.tools.set(item.id, item);
    else if (item.kind === "plan") chat.plan = item;
  }

  private appendItem(chat: AcpChat, item: TranscriptItem): void {
    chat.itemIndex.set(item.id, chat.items.length);
    chat.items.push(item);
    this.indexItem(chat, item);
    if (!chat.replaying) {
      this.bump(chat.record.id);
      this.options.emit(
        withTranscriptRevision({ type: "transcript.appended", item }, this.bumpTranscript(chat)),
      );
    }
  }

  private setItem(chat: AcpChat, item: TranscriptItem): void {
    const at = chat.itemIndex.get(item.id);
    if (at !== undefined) chat.items[at] = item;
    else {
      chat.itemIndex.set(item.id, chat.items.length);
      chat.items.push(item);
    }
    this.indexItem(chat, item);
    if (!chat.replaying) {
      this.bump(chat.record.id);
      this.bumpTranscript(chat);
    }
  }

  private updateTool(chat: AcpChat, toolId: string, change: (tool: ToolActivity) => ToolActivity): void {
    const current = chat.tools.get(toolId);
    if (!current) return;
    const next = change(current);
    chat.tools.set(toolId, next);
    this.setItem(chat, next);
    this.options.emit(
      withTranscriptRevision({ type: "tool.updated", tool: next }, this.transcriptRevisionOf(chat)),
    );
  }

  private reportStartFailure(sessionId: string, error: unknown): void {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    const reason = error instanceof Error ? error.message : String(error);
    const content = `${this.profile.label}를 시작하지 못했습니다: ${reason}`;
    this.log(`${sessionId}: start failed`, error);
    const last = chat.items.at(-1);
    if (last?.kind === "notice" && last.content === content) return;
    this.addNotice(chat, this.profile.label, content, "warning");
    this.emitUpdated(sessionId);
  }

  private addNotice(chat: AcpChat, title: string, content: string, tone: NoticeActivity["tone"]): void {
    const row: NoticeActivity = {
      id: `${chat.record.id}:notice:${Date.now()}:${chat.items.length}`,
      kind: "notice",
      sessionId: chat.record.id,
      title,
      content,
      tone,
      createdAt: clockLabel(Date.now()),
    };
    this.appendItem(chat, row);
  }

  private stopProcess(sessionId: string): void {
    const chat = this.chats.get(sessionId);
    const opened = chat?.openedClient;
    if (chat) {
      const active = opened;
      if (chat.working && chat.acpSessionId && active && !active.exited)
        active.notify("session/cancel", { sessionId: chat.acpSessionId });
      this.haltChat(chat);
      this.stopTerminals(sessionId);
      if (chat.acpSessionId && this.sessionByAcpId.get(chat.acpSessionId) === sessionId)
        this.sessionByAcpId.delete(chat.acpSessionId);
      chat.acpSessionId = undefined;
      chat.openedClient = undefined;
      this.setStatus(sessionId, "idle");
      this.emitUpdated(sessionId);
    } else {
      this.stopTerminals(sessionId);
    }
    this.closeReader(sessionId);
    if (opened && opened !== this.client && !this.readerClients.has(opened)) this.closeUnusedClient(opened);
    if (this.client && this.closeUnusedClient(this.client)) {
      this.rejectedPresets.clear();
    }
  }

  private touchIdleTranscript(sessionId: string): void {
    const chat = this.chats.get(sessionId);
    if (!chat || chat.items.length === 0 || !chat.record.acpSessionId) {
      this.idleTranscriptOrder.delete(sessionId);
      return;
    }
    this.idleTranscriptOrder.delete(sessionId);
    this.idleTranscriptOrder.add(sessionId);
    this.pruneIdleTranscripts();
  }

  private pruneIdleTranscripts(): void {
    if (this.idleTranscriptOrder.size <= MAX_IDLE_ACP_TRANSCRIPTS) return;
    for (const id of [...this.idleTranscriptOrder]) {
      if (this.idleTranscriptOrder.size <= MAX_IDLE_ACP_TRANSCRIPTS) break;
      const candidate = this.chats.get(id);
      if (!candidate) {
        this.idleTranscriptOrder.delete(id);
        continue;
      }
      if (
        candidate.working ||
        candidate.activePrompts > 0 ||
        candidate.replaying ||
        candidate.opening ||
        !candidate.record.acpSessionId ||
        candidate.pending.size > 0 ||
        candidate.elicit.size > 0 ||
        candidate.queued.length > 0
      ) {
        continue;
      }
      candidate.items = [];
      candidate.itemIndex.clear();
      candidate.messages.clear();
      candidate.thoughts.clear();
      candidate.tools.clear();
      candidate.plan = undefined;
      this.detach(id, candidate);
      this.closeReader(id);
      this.idleTranscriptOrder.delete(id);
    }
  }

  private forget(sessionId: string): void {
    this.readerExits.delete(sessionId);
    this.chats.delete(sessionId);
    this.idleTranscriptOrder.delete(sessionId);
    this.statuses.delete(sessionId);
    this.unread.delete(sessionId);
    this.revisions.delete(sessionId);
    for (const [acpSessionId, owner] of [...this.sessionByAcpId]) {
      if (owner === sessionId) this.sessionByAcpId.delete(acpSessionId);
    }
  }
}

function availableCommand(command: AcpAvailableCommand): AgentCommand {
  return {
    name: command.name,
    description: command.description,
    ...(command.input?.hint ? { hint: command.input.hint } : {}),
  };
}

function withoutOptions(tool: ToolActivity): ToolActivity {
  const { permissionOptions: _options, ...rest } = tool;
  return rest;
}
