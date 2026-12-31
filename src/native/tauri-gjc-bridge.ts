import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { confirmed, nativeConfirm, type NativeConfirm } from "./native-confirm";
import {
  SessionWorktreeRemoval,
  discardNativeSessionWorktree,
  resolvePosixPath,
} from "./native-session-worktree";
import { NativeTurnBaselines } from "./native-turn-diff";
import type { AntigravityAcpController, ResolvedMessageInput } from "./tauri-acp-controller";
import {
  GJC_ACP_STORE_CONFIG,
  NativeAcpSessionStore,
  isAntigravityAcpSessionId,
  isGjcAcpSessionId,
  type AntigravityAcpSessionRecord,
} from "./tauri-acp-store";
import {
  destructiveSlashAction,
  destructiveSlashMessage,
  OPERATION_CANCELLED,
  OMP_REMOVAL_DETAIL,
  ANTIGRAVITY_REMOVAL_DETAIL,
  GJC_REMOVAL_DETAIL,
  pushDestination,
  toolAllowConfirmation,
  validateMessageAttachments,
  type NativeAttachmentLedger,
} from "./native-guards";
import { nativeAttachWorkspaceFiles } from "./native-workspace-ops";
import { returnUndeliveredMessage } from "../composer-draft-store";
import { createOmpTranscriptParser } from "../../core/herdr-core/transcript/omp-transcript";
import type {
  AgentCommand,
  AgentConfigOption,
  AgentConfigOptionValue,
  AgentControlPreferences,
  AgentEvent,
  AgentSession,
  ArtifactContent,
  BackgroundJobSnapshot,
  BackendConnection,
  ContextBreakdown,
  CreateSessionInput,
  DiffSnapshot,
  EffectiveRuntimeState,
  FileAttachment,
  ForkSessionInput,
  GeneratedFilePreview,
  GitStatusSnapshot,
  GoalOperation,
  GoalSnapshot,
  HistorySession,
  ManagedWorktree,
  MessageDelivery,
  MessageInput,
  ModelCatalogFacts,
  NoticeActivity,
  QuestionActivity,
  QuestionSubmission,
  QueuedMessage,
  RuntimeModeId,
  RuntimeModeState,
  SessionAllowance,
  SessionRemovalResult,
  SessionRetry,
  SessionTreeEntry,
  SessionUsageStats,
  SessionWorkLink,
  SubagentMessage,
  SubagentSnapshot,
  TodoSnapshotPhase,
  ToolActivity,
  ToolDecision,
  ToolDecisionOrigin,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
  WorkspaceFileIndex,
} from "../../shared/agent-contract";
import { launchOptions, type AgentLaunchOptions } from "../../shared/agent-launch";
import { agentCatalogEntry, sessionAgentKind } from "../../shared/agent-catalog";
import {
  isAgentKindId,
  parseManagedWorktree,
  type DelegationBoard,
  parseSessionWorkLink,
  withTranscriptRevision,
} from "../../shared/agent-contract";
import type { HandoffResult, HandoffSessionInput } from "../../shared/provider-handoff";
import { turnAnswer, type DelegationAccess } from "../../shared/delegation";
import {
  buildHandoffPrompt,
  handoffRuntimeFor,
  handoffTargetKinds,
  hasHandoffConversation,
} from "../../shared/provider-handoff";
import { localFilesBlock } from "../../shared/attachment-text";
import { safeModelPreset } from "../../shared/parallel-run";
import { endableWorkflow } from "../../shared/session-progress";
import type { TerminalDesktopBridge, TerminalSessionCreateInput } from "../../shared/terminal-ipc";
import type { ModelSettingsChange, ModelSettingsScope, ModelSettingsSnapshot } from "../../shared/model-settings";
import { selectTranscriptPage } from "../../shared/transcript-page";
import { DEFAULT_SESSION_TITLE } from "../../shared/session-title";
import { matchCommandRule, normalizeRulePrefix } from "../../shared/command-rules";
import { sessionAllowanceOf } from "../../shared/permission-options";
import { parseDiffScope, type DiffScope } from "../../shared/turn-diff";
import {
  INITIAL_TODO_REMINDER_STATE,
  TODO_REMINDER_MESSAGE,
  isTodoToolName,
  reminderNotSent,
  stepTodoReminder,
  todoReminderBody,
  todoUnfinished,
  type TodoReminderState,
} from "../../shared/todo-reminder";
import {
  abortNativeSession,
  callNativeRpc,
  listenNativeEvents,
  nativeGitCommit,
  nativeGitDiff,
  nativeGitPush,
  nativeGitStage,
  nativeGitStatus,
  nativeGitUnstage,
  nativeOmpConfig,
  nativePreviewFile,
  nativePrCreate,
  nativeOmpSessionItems,
  nativeOmpSessionPage,
  nativeOmpSessionRead,
  nativePrFind,
  nativeStoreRead,
  nativeStoreWrite,
  nativeWorkspace,
  nativeWorkspaceFiles,
  parseNativeError,
  respondNativeExtension,
  startNativeSession,
  stopNativeSession,
  writeNativeFrame,
  type NativeExtensionResponse,
  type NativePromptImage,
  type NativeRpcFrame,
} from "./native-bridge";
import type { NativeEvent, NativeSession } from "./native-state";
import {
  checkedAbsoluteWorkspace,
  checkedWorktreeBranch,
  checkedWorktreePull,
  createNativeWorktree,
  type NativeWorktreeCreation,
} from "./native-worktree";
import {
  OmpLiveRows,
  type RpcFrame,
} from "../../shared/omp-rpc/live-rows";
import {
  approvalChoices,
  approvalDetail,
  approvalToolName,
  formValue,
  pairApproval,
  parseHtmlForm,
  type ApprovalChoice,
  type FormField,
} from "../../shared/omp-rpc/ui-requests";
import {
  bounded,
  clockLabel,
  record,
  string,
  stripTerminalControls,
  toolRow,
  TranscriptRows,
} from "../../shared/omp-rpc/transcript-records";
import { parseContextReport } from "../../shared/omp-rpc/context-report";
import { parseJobsReport } from "../../shared/omp-rpc/jobs-report";
import { PROMPT_SUGGESTION_REQUEST, parsePromptSuggestion } from "../../shared/omp-rpc/prompt-suggestion";
import {
  MODEL_PICKER_ROWS,
  MODEL_SETTLE,
  applyModelSettingsChange,
  buildModelSettingsSnapshot,
  pickerShowsRoles,
  readOmpSettings,
  type OmpConfigRunner,
  type OmpModelCatalog,
} from "../../shared/omp-rpc/model-settings";
import { createNativeCommandRulesStore, type NativeCommandRulesStore } from "./command-rules-store";
import {
  projectTranscriptItemForDelivery,
  resolveTranscriptBodyArtifact,
} from "../../shared/transcript-body-preview";
import {
  checkedPullRequestInput,
  type PullRequestInput,
  type PullRequestQuery,
  type PullRequestStatus,
} from "../../shared/pull-request";
import type { GithubPullSummary } from "../../shared/repo-ipc";

const YES = "예";
const NO = "아니요";
const GOAL_OPERATIONS: GoalOperation[] = ["pause", "resume", "drop"];
const NO_GOAL: GoalSnapshot = { enabled: false, completed: 0, total: 0, operations: GOAL_OPERATIONS };
const SIDE_QUESTION_TIMEOUT_MS = 5 * 60_000;
const SESSION_STORE = "sessions.json";
const STDERR_TAIL_CHARS = 4000;
const JOBS_POLL_MS = 5_000;
const JOBS_FIRST_READ_MS = 300;
const JOBS_READ_TIMEOUT_MS = 3_000;
const CONTEXT_READ_TIMEOUT_MS = 8_000;
const SUBAGENT_CHECK_MS = 15_000;
const RECAP_IDLE_MS = 240_000;
const IDLE_SUSPEND_MS = 10 * 60_000;
const MODEL_PICKER_TIMEOUT_MS = 10_000;
const COMMANDS_TIMEOUT_MS = 10_000;
const EARLY_FRAME_TTL_MS = 30_000;
const EARLY_FRAME_LIMIT = 200;
const SETTINGS_RESTART_POLL_MS = 1000;
const HISTORY_READ_TIMEOUT_MS = 30_000;
const OMP_STOP_TIMEOUT_MS = 4_000;
export const MAX_COLD_TRANSCRIPTS = 6;
const RECAP_PROMPT =
  "The user stepped away from this session. Summarize where things stand for someone coming back: what was being worked on, what finished, and the next step. 3-5 short bullets, no preamble, no tool calls, in the language the user writes in.";

const NATIVE_CAPABILITIES = {
  send: true,
  cancel: true,
  approvals: true,
  questions: true,
  goal: true,
  compact: true,
  sideQuestion: true,
  suggestion: true,
  modelConfig: true,
  thinking: true,
  fork: true,
  git: true,
  attachments: true,
  streaming: true,
  contextBreakdown: true,
  subagentControl: true,
  queueEdit: true,
  runtimeModes: true,
  exportHtml: true,
  sessionTree: true,
  userShell: true,
  retryNow: false,
} as const;

const MODEL_ROLE_NAMES: Readonly<Record<string, string>> = {
  default: "메인",
  smol: "smol",
  slow: "slow",
  plan: "plan",
  task: "task",
  advisor: "advisor",
  commit: "commit",
  tiny: "tiny",
  vision: "vision",
  memory: "memory",
};

interface StoredSession {
  id: string;
  title: string;
  workspace: string;
  parentId?: string;
  sessionFile?: string;
  ompSessionId?: string;
  model?: string;
  modelDisplay?: string;
  updatedAtMs?: number;
  messageCount?: number;
  launch?: AgentLaunchOptions;
  worktree?: ManagedWorktree;
  workLink?: SessionWorkLink;
  modelPreset?: string;
  delegationAccess?: DelegationAccess;
}

export interface OmpTurnResult {
  sessionId: string;
  outcome: "completed" | "cancelled" | "failed" | "limit" | "exited";
  answer?: string;
  detail?: string;
  exitCode?: number | null;
}

interface QueueState {
  steering: string[];
  followUp: string[];
}

function sessionValueEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object") {
    return false;
  }
  if (Array.isArray(left)) {
    if (!Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sessionValueEqual(left[index], right[index])) return false;
    }
    return true;
  }
  if (Array.isArray(right)) return false;
  const leftObj = left as Record<string, unknown>;
  const rightObj = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftObj);
  let leftDefined = 0;
  for (let index = 0; index < leftKeys.length; index += 1) {
    const key = leftKeys[index]!;
    const value = leftObj[key];
    if (value === undefined) continue;
    leftDefined += 1;
    if (!sessionValueEqual(value, rightObj[key])) return false;
  }
  const rightKeys = Object.keys(rightObj);
  let rightDefined = 0;
  for (let index = 0; index < rightKeys.length; index += 1) {
    if (rightObj[rightKeys[index]!] !== undefined) rightDefined += 1;
  }
  return leftDefined === rightDefined;
}

function rowActivityLabel(item: TranscriptItem): string | undefined {
  if (
    item.kind === "tool" &&
    (item.status === "running" || item.status === "pending" || item.status === "approval-required")
  ) {
    return item.description && item.description !== item.name ? `${item.name} · ${item.description}` : item.name;
  }
  if (item.kind === "thought" && item.streaming) return "생각하는 중";
  if (item.kind === "message" && item.role === "assistant" && item.streaming) return "답을 쓰는 중";
  return undefined;
}

function trackActiveRowId(activeRowIds: string[], id: string, active: boolean): void {
  const at = activeRowIds.indexOf(id);
  if (active) {
    if (at < 0) activeRowIds.push(id);
  } else if (at >= 0) {
    activeRowIds.splice(at, 1);
  }
}

function trackRowEvents(activeRowIds: string[], events: readonly AgentEvent[]): void {
  for (const event of events) {
    if (event.type === "transcript.appended") {
      trackActiveRowId(activeRowIds, event.item.id, rowActivityLabel(event.item) !== undefined);
    } else if (event.type === "tool.updated") {
      trackActiveRowId(activeRowIds, event.tool.id, rowActivityLabel(event.tool) !== undefined);
    } else if (event.type === "message.updated") {
      trackActiveRowId(activeRowIds, event.message.id, rowActivityLabel(event.message) !== undefined);
    } else if (event.type === "message.delta") {
      trackActiveRowId(activeRowIds, event.messageId, event.streaming);
    } else if (event.type === "thought.delta") {
      trackActiveRowId(activeRowIds, event.thoughtId, event.streaming);
    }
  }
}

interface SessionState {
  session: AgentSession;
  rows: OmpLiveRows;
  activeRowIds: string[];
  version: number;
  running: boolean;
  starting?: Promise<void>;
  working: boolean;
  pendingApprovals: Map<string, PendingApproval>;
  pendingQuestions: Set<string>;
  pendingQuestionRequests: Map<string, PendingQuestion>;
  pairedCalls: Set<string>;
  commands: AgentCommand[];
  commandsLoaded: boolean;
  models: AgentConfigOptionValue[];
  modelsLoading?: Promise<void>;
  modelCatalog?: OmpModelCatalog;
  state: Record<string, unknown>;
  sessionFile?: string;
  ompSessionId?: string;
  worktree?: ManagedWorktree;
  workLink?: SessionWorkLink;
  modelPreset?: string;
  queue: QueueState;
  compacting: boolean;
  retry?: SessionRetry;
  autoRetry?: boolean;
  goal: GoalSnapshot;
  subagents: Map<string, Record<string, unknown>>;
  userShell?: string;
  shellRuns: number;
  outputCollectors: OutputCollector[];
  refreshTimer?: NodeJS.Timeout;
  todoReminder: TodoReminderState;
  allowances: SessionAllowance[];
  jobs?: BackgroundJobSnapshot[];
  jobsTimer?: NodeJS.Timeout;
  subagentTimer?: NodeJS.Timeout;
  readingOutput: number;
  stderrTail: string;
  recapTimer?: NodeJS.Timeout;
  recapRow?: string;
  recapEpoch: number;
  messageCount?: number;
  launch?: AgentLaunchOptions;
  suspendTimer?: NodeJS.Timeout;
  suspending?: boolean;
  restartPending?: boolean;
  delegationAccess?: DelegationAccess;
  stopping?: boolean;
  historyLoaded?: boolean;
  historyLoading?: Promise<void>;
}

interface OutputCollector {
  text?: string;
  waiters: Array<() => void>;
}

interface PendingApproval {
  kind: "approval";
  sessionId: string;
  requestId: string;
  rowId: string;
  toolName: string;
  method: "select" | "confirm";
  choices: ApprovalChoice[];
  command?: string;
  callId?: string;
}

type QuestionShape =
  | { kind: "select" }
  | { kind: "confirm" }
  | { kind: "input" }
  | { kind: "form"; field: FormField }
  | { kind: "ask"; id: string; labels: string[]; multi: boolean };

interface PendingQuestionCard {
  id: string;
  shape: QuestionShape;
  answered?: boolean;
  value?: unknown;
}

interface PendingQuestion {
  kind: "question";
  sessionId: string;
  requestId: string;
  method: "select" | "confirm" | "input" | "form" | "ask";
  cards: PendingQuestionCard[];
}

interface PendingSideQuestion {
  resolve: (answer: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/u, "");
  const parts = trimmed.split(/[\\/]/u).filter(Boolean);
  return parts.at(-1) ?? trimmed;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map(record)
    .filter((block) => block.type === "text")
    .map((block) => string(block.text) ?? "")
    .join("\n");
}

function todoPhases(value: unknown): TodoSnapshotPhase[] {
  return (Array.isArray(value) ? value.map(record) : []).flatMap((phase) => {
    const raw = Array.isArray(phase.tasks) ? phase.tasks : Array.isArray(phase.items) ? phase.items : [];
    const tasks = raw.flatMap((task) => {
      if (typeof task === "string") return [{ content: task, status: "pending" }];
      const entry = record(task);
      const content = string(entry.content, entry.text, entry.title);
      return content ? [{ content, ...(string(entry.status) ? { status: string(entry.status)! } : {}) }] : [];
    });
    const name = string(phase.name, phase.phase, phase.title);
    return tasks.length > 0 ? [{ ...(name ? { name } : {}), tasks }] : [];
  });
}

function runtimeModes(state: Record<string, unknown>, autoRetry: boolean | undefined): RuntimeModeState[] {
  const fast = state.fastModeEnabled === true;
  return [
    { id: "fast", enabled: fast, ...(fast && state.fastModeActive === false ? { inactive: true } : {}) },
    ...(state.slowModeSupported === true ? [{ id: "slow" as const, enabled: state.slowModeEnabled === true }] : []),
    { id: "autoCompaction", enabled: state.autoCompactionEnabled !== false },
    { id: "autoRetry", enabled: autoRetry ?? true, ...(autoRetry === undefined ? { assumed: true } : {}) },
  ];
}

function queuedMessages(queue: QueueState): QueuedMessage[] {
  return [
    ...queue.steering.flatMap((text, index): QueuedMessage[] =>
      todoReminderBody(text) === undefined ? [{ id: `steer-${index}`, text, mode: "steer", label: text }] : [],
    ),
    ...queue.followUp.map((text, index): QueuedMessage => ({ id: `follow-${index}`, text, mode: "followUp", label: text })),
  ];
}

function subagentMessages(value: unknown): SubagentMessage[] {
  const cut = (text: string) => (text.length > 2000 ? `${text.slice(0, 2000)}…` : text);
  return (Array.isArray(value) ? value.map(record) : []).flatMap((message): SubagentMessage[] => {
    const role = string(message.role);
    if (role === "user") {
      const text = textOf(message.content).trim();
      return text ? [{ role: "user", text: cut(text) }] : [];
    }
    if (role === "assistant") {
      const blocks = Array.isArray(message.content) ? message.content.map(record) : [];
      return blocks.flatMap((block): SubagentMessage[] => {
        const type = string(block.type);
        if (type === "text" && string(block.text)?.trim()) return [{ role: "assistant", text: cut(string(block.text)!.trim()) }];
        if (type === "toolCall" && string(block.name)) {
          const args = record(block.arguments);
          const summary = string(args.command, args.path, args.file_path, args.pattern, args.description, args.url) ?? "";
          return [{ role: "tool", tool: string(block.name)!, text: cut(summary) }];
        }
        return [];
      });
    }
    if (role === "toolResult") {
      const text = textOf(message.content).trim();
      return [{ role: "tool", tool: string(message.toolName) ?? "tool", text: cut(text), ...(message.isError === true ? { error: true } : {}) }];
    }
    return [];
  });
}

const ENDED_SUBAGENT = new Set(["completed", "failed", "aborted"]);

function isLiveSubagent(agent: SubagentSnapshot): boolean {
  return agent.status === "running" || agent.status === "waiting";
}

function subagentSnapshot(sessionId: string, id: string, entry: Record<string, unknown>): SubagentSnapshot {
  const progress = record(entry.progress);
  const pick = (...keys: string[]): unknown => {
    for (const key of keys) {
      if (progress[key] !== undefined) return progress[key];
      if (entry[key] !== undefined) return entry[key];
    }
    return undefined;
  };
  const raw = string(entry.ended) ?? string(pick("status")) ?? "running";
  const status: SubagentSnapshot["status"] =
    raw === "completed" || raw === "done"
      ? "completed"
      : raw === "failed" || raw === "aborted" || raw === "error"
        ? "failed"
        : raw === "pending" || raw === "parked" || raw === "waiting"
          ? "waiting"
          : "running";
  const number = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const started = number(pick("startedAt", "startTime"));
  const ended = number(pick("endedAt", "endTime", "completedAt"));
  const duration = number(pick("durationMs", "elapsedMs"));
  const tools = pick("recentTools", "tools");
  const recentTool = Array.isArray(tools)
    ? tools
        .map((tool) => (typeof tool === "string" ? tool : string(record(tool).name, record(tool).tool)))
        .filter((tool): tool is string => Boolean(tool))
        .at(-1)
    : undefined;
  const recent = string(pick("lastActivity", "activity", "currentTool", "lastMessage")) ?? recentTool;
  const model = pick("model");
  const seenAt = typeof entry.seenAt === "number" ? entry.seenAt : undefined;
  const since =
    ended === undefined
      ? started ?? (duration !== undefined && seenAt !== undefined ? seenAt - duration : undefined)
      : undefined;
  const parentTool = string(entry.parentToolCallId);
  return {
    id,
    label: string(pick("agent", "name"), entry.description) ?? id,
    status,
    ...(string(entry.agentSource) ? { role: string(entry.agentSource)! } : {}),
    ...(string(pick("task", "assignment", "description"))
      ? { objective: string(pick("task", "assignment", "description"))!.slice(0, 400) }
      : {}),
    ...(typeof model === "string"
      ? { model }
      : string(record(model).id)
        ? { model: string(record(model).id)! }
        : {}),
    ...(number(pick("cost")) !== undefined ? { costUsd: number(pick("cost"))! } : {}),
    ...(number(pick("contextTokens", "tokens")) !== undefined
      ? { contextTokens: number(pick("contextTokens", "tokens"))! }
      : {}),
    ...(number(pick("contextWindow")) !== undefined ? { contextWindow: number(pick("contextWindow"))! } : {}),
    ...(number(pick("toolCount")) !== undefined ? { toolCount: number(pick("toolCount"))! } : {}),
    ...(duration !== undefined
      ? { elapsedMs: duration }
      : started !== undefined
        ? { elapsedMs: Math.max(0, (ended ?? Date.now()) - started) }
        : {}),
    ...(since !== undefined ? { startedAtMs: since } : {}),
    ...(recent ? { recent: recent.slice(0, 200) } : {}),
    ...(string(entry.sessionFile) ? { sessionFile: string(entry.sessionFile)! } : {}),
    ...(parentTool ? { toolItemId: `${sessionId}:${parentTool}` } : {}),
  };
}

const TREE_PREVIEW_CHARS = 140;

function flattenSessionTree(
  value: unknown,
  leafId: string | undefined,
  branchable?: ReadonlySet<string>,
): SessionTreeEntry[] {
  const parents = new Map<string, string | undefined>();
  const pending: Array<{ nodes: unknown; parent: string | undefined }> = [{ nodes: value, parent: undefined }];
  while (pending.length > 0) {
    const { nodes, parent } = pending.pop()!;
    const list = Array.isArray(nodes) ? nodes.map(record) : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const node = list[index]!;
      const id = string(record(node.entry).id);
      if (id) parents.set(id, parent);
      pending.push({ nodes: node.children, parent: id ?? parent });
    }
  }
  const path = new Set<string>();
  for (let id = leafId; id !== undefined && !path.has(id); id = parents.get(id)) path.add(id);
  const preview = (text: string) => {
    const line = text.replace(/\s+/gu, " ").trim();
    return line.length > TREE_PREVIEW_CHARS ? `${line.slice(0, TREE_PREVIEW_CHARS)}…` : line;
  };
  const rows: SessionTreeEntry[] = [];
  const stack: Array<{ node: Record<string, unknown>; depth: number }> = [];
  const pushLevel = (nodes: unknown, depth: number): void => {
    const list = Array.isArray(nodes) ? nodes.map(record) : [];
    const ordered = [...list].sort(
      (left, right) =>
        Number(path.has(string(record(right.entry).id) ?? "")) -
        Number(path.has(string(record(left.entry).id) ?? "")),
    );
    for (let index = ordered.length - 1; index >= 0; index -= 1)
      stack.push({ node: ordered[index]!, depth: depth + (list.length > 1 && index > 0 ? 1 : 0) });
  };
  pushLevel(value, 0);
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    const entry = record(node.entry);
    const id = string(entry.id);
    const message = record(entry.message);
    let row: Omit<SessionTreeEntry, "depth" | "onPath" | "current" | "id"> | undefined;
    if (entry.type === "message" && message.role === "user") {
      if (todoReminderBody(textOf(message.content)) === undefined)
        row = { role: "user", text: preview(textOf(message.content)) };
    } else if (entry.type === "message" && message.role === "assistant") {
      const text = preview(textOf(message.content));
      const tools = (Array.isArray(message.content) ? message.content.map(record) : [])
        .filter((block) => block.type === "toolCall")
        .map((block) => string(block.name) ?? "tool");
      row = text ? { role: "assistant", text } : tools.length > 0 ? { role: "tool", text: tools.join(", ") } : undefined;
    } else if (entry.type === "compaction") row = { role: "compaction", text: preview(string(entry.summary) ?? "") };
    else if (entry.type === "branch_summary") row = { role: "branch_summary", text: preview(string(entry.summary) ?? "") };
    if (row && id)
      rows.push({
        id,
        ...row,
        depth,
        onPath: path.has(id),
        ...(row.role === "user" && branchable?.has(id) ? { rewritable: true } : {}),
        current: id === leafId,
        ...(string(node.label) ? { label: string(node.label)! } : {}),
      });
    pushLevel(node.children, depth);
  }
  if (!rows.some((row) => row.current)) {
    const last = [...rows].reverse().find((row) => row.onPath);
    if (last) {
      last.current = true;
      if (leafId) last.leafId = leafId;
    }
  }
  return rows;
}

function sideTurn(entry: Record<string, unknown>): { status: string; answer: string; error?: string } {
  const followUps = Array.isArray(entry.followUps) ? entry.followUps.map(record) : [];
  const turn = followUps.at(-1) ?? entry;
  return {
    status: string(turn.status) ?? "running",
    answer: string(turn.answer) ?? "",
    ...(string(turn.error) ? { error: string(turn.error) } : {}),
  };
}

function parseStoredSessions(raw: string | null): StoredSession[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry): StoredSession[] => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
      const id = string(entry.id);
      const workspace = string(entry.workspace);
      if (!id || !workspace) return [];
      const item: StoredSession = {
        id,
        workspace,
        title: string(entry.title) ?? DEFAULT_SESSION_TITLE,
      };
      const parentId = string(entry.parentId);
      const sessionFile = string(entry.sessionFile);
      const ompSessionId = string(entry.ompSessionId);
      const model = string(entry.model);
      const modelDisplay = string(entry.modelDisplay);
      const updatedAtMs = entry.updatedAtMs;
      const messageCount = entry.messageCount;
      const worktree = parseManagedWorktree(entry.worktree);
      const workLink = parseSessionWorkLink(entry.workLink);
      const rawPreset = entry.modelPreset;
      const modelPreset = safeModelPreset(rawPreset) ? rawPreset.trim() : undefined;
      let launch: AgentLaunchOptions | undefined;
      try {
        launch = launchOptions("omp", entry.launch);
      } catch {
        launch = undefined;
      }
      if (parentId) item.parentId = parentId;
      if (sessionFile) item.sessionFile = sessionFile;
      if (ompSessionId) item.ompSessionId = ompSessionId;
      if (model) item.model = model;
      if (modelDisplay) item.modelDisplay = modelDisplay;
      if (typeof updatedAtMs === "number" && Number.isFinite(updatedAtMs)) item.updatedAtMs = updatedAtMs;
      if (typeof messageCount === "number" && Number.isFinite(messageCount)) item.messageCount = messageCount;
      if (launch) item.launch = launch;
      if (worktree) item.worktree = worktree;
      if (workLink) item.workLink = workLink;
      if (modelPreset) item.modelPreset = modelPreset;
      if (entry.delegationAccess !== undefined)
        item.delegationAccess = entry.delegationAccess === "write" ? "write" : "read";
      return [item];
    });
  } catch {
    return [];
  }
}

function onlyAnswer(items: readonly TranscriptItem[]): string | undefined {
  const { text, closed, userMessages } = turnAnswer(items);
  return closed && userMessages === 1 && text ? text : undefined;
}

function ompTurnOf(
  frame: Record<string, unknown>,
): Pick<OmpTurnResult, "outcome" | "detail"> | undefined {
  const status = string(frame.status);
  const error = record(frame.error);
  if (status === "completed") return frame.agentInvoked === true ? { outcome: "completed" } : undefined;
  if (status === "aborted") return { outcome: "cancelled" };
  if (status === "error" && string(error.code) === "cost_cap") return { outcome: "limit" };
  const detail = status === "error" ? string(error.message) : (status ?? "no status");
  return { outcome: "failed", ...(detail ? { detail } : {}) };
}

function handoffRequest(value: unknown): HandoffSessionInput {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Handoff request must be an object");
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate))
    if (key !== "sourceSessionId" && key !== "targetAgentKind")
      throw new Error("Handoff request contains an unknown field");
  const sourceSessionId = candidate.sourceSessionId;
  if (
    typeof sourceSessionId !== "string" ||
    !sourceSessionId.trim() ||
    sourceSessionId.length > 256
  )
    throw new Error("Handoff source session is invalid");
  if (!isAgentKindId(candidate.targetAgentKind))
    throw new Error("Handoff target agent is invalid");
  return { sourceSessionId, targetAgentKind: candidate.targetAgentKind };
}

function diffScopeOf(value: unknown): DiffScope {
  if (value === undefined) return "all";
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Diff options must be an object");
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate))
    if (key !== "scope") throw new Error("Diff options contain an unknown field");
  return parseDiffScope(candidate.scope);
}

function attachmentNativePath(attachment: FileAttachment): string | undefined {
  if (!("nativePath" in attachment)) return undefined;
  const value = attachment.nativePath;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function attachmentOriginalPath(attachment: FileAttachment): string | undefined {
  if (!("originalPath" in attachment)) return undefined;
  const value = attachment.originalPath;
  return typeof value === "string" && value.startsWith("/") ? value : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function projectAgentEvent(event: AgentEvent): AgentEvent {
  if (event.type === "transcript.appended")
    return { ...event, item: projectTranscriptItemForDelivery(event.item) };
  if (event.type === "tool.updated")
    return {
      ...event,
      tool: projectTranscriptItemForDelivery(event.tool) as ToolActivity,
    };
  if (event.type === "transcript.synced")
    return { ...event, items: event.items.map(projectTranscriptItemForDelivery) };
  return event;
}

export interface TauriHandoffTerminal extends Partial<TerminalDesktopBridge> {
  createSession(input: TerminalSessionCreateInput): Promise<AgentSession>;
  getTranscript?(sessionId: string): Promise<TranscriptItem[]>;
  sendMessage?(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  sendFirstMessage?(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  deleteSession?(sessionId: string): Promise<SessionRemovalResult | void>;
}

export interface TauriGjcBridgeOptions {
  preferences?(): Promise<AgentControlPreferences>;
  commandRules?: NativeCommandRulesStore;
  recapIdleMs?: number;
  idleSuspendMs?: number;
  terminal?: TauriHandoffTerminal;
  confirm?: NativeConfirm;
  worktreeRemoval?: SessionWorktreeRemoval;
  turnBaselines?: NativeTurnBaselines;
  acpStore?: NativeAcpSessionStore;
  acp?: AntigravityAcpController;
  gjcStore?: NativeAcpSessionStore;
  gjcAcp?: AntigravityAcpController;
  attachments?: NativeAttachmentLedger;
}

export class TauriGjcBridge {
  delegations?: DelegationBoard;
  private readonly ompTurnListeners = new Set<(result: OmpTurnResult) => void>();
  private readonly sessions = new Map<string, SessionState>();
  private readonly coldTranscriptOrder = new Set<string>();
  private readonly options: TauriGjcBridgeOptions;
  private readonly commandRules: NativeCommandRulesStore;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly questions = new Map<string, { pending: PendingQuestion; card: PendingQuestionCard }>();
  private readonly sideQuestions = new Map<string, PendingSideQuestion>();
  private unlisten: (() => void) | undefined;
  private workspacePromise: Promise<string> | undefined;
  private loaded = false;
  private storeReadFailed = false;
  private localId = 0;
  private persistChain: Promise<void> = Promise.resolve();
  private modelSettingsWrites: Promise<void> = Promise.resolve();
  private readonly exitWaiters = new Map<string, (() => void)[]>();
  private readonly earlyFrames = new Map<string, { at: number; frames: unknown[] }>();
  private launching = 0;
  private readonly confirm: NativeConfirm;
  private readonly worktreeRemoval: SessionWorktreeRemoval;
  private readonly turnBaselines: NativeTurnBaselines;
  private readonly acpStore: NativeAcpSessionStore;
  private acp: AntigravityAcpController | undefined;
  private acpLoading: Promise<AntigravityAcpController> | undefined;
  private readonly gjcStore: NativeAcpSessionStore;
  private gjcAcp: AntigravityAcpController | undefined;
  private gjcAcpLoading: Promise<AntigravityAcpController> | undefined;

  constructor(options: TauriGjcBridgeOptions = {}) {
    this.options = options;
    this.commandRules = options.commandRules ?? createNativeCommandRulesStore();
    this.confirm = options.confirm ?? nativeConfirm;
    this.worktreeRemoval =
      options.worktreeRemoval ??
      new SessionWorktreeRemoval({ listSessions: () => this.removalSessions(), confirm: this.confirm });
    this.turnBaselines = options.turnBaselines ?? new NativeTurnBaselines();
    this.acpStore = options.acpStore ?? new NativeAcpSessionStore();
    this.acp = options.acp;
    this.gjcStore = options.gjcStore ?? new NativeAcpSessionStore(undefined, undefined, GJC_ACP_STORE_CONFIG);
    this.gjcAcp = options.gjcAcp;
  }

  private ensureAcp(): Promise<AntigravityAcpController> {
    if (this.acp) return Promise.resolve(this.acp);
    if (!this.acpLoading) {
      this.acpLoading = Promise.all([
        import("./tauri-acp-controller"),
        import("./acp-native-providers"),
        import("./tauri-acp-process"),
      ]).then(
        ([
          { AntigravityAcpController },
          { nativeAcpFsProvider, nativeAcpTerminalProvider },
          { acpAvailability, spawnTauriAcp },
        ]) => {
          if (!this.acp) {
            this.acp = new AntigravityAcpController({
              store: this.acpStore,
              detect: () => acpAvailability(),
              spawn: (sessionId, cwd, readOnly) => spawnTauriAcp(sessionId, cwd, readOnly ? { readOnly } : {}),
              emit: (event) => this.emit(event),
              commandRules: this.commandRules,
              fs: nativeAcpFsProvider,
              terminal: nativeAcpTerminalProvider,
              confirm: this.confirm,
            });
          }
          return this.acp;
        },
        (error) => {
          this.acpLoading = undefined;
          throw error;
        },
      );
    }
    return this.acpLoading;
  }

  private ensureGjcAcp(): Promise<AntigravityAcpController> {
    if (this.gjcAcp) return Promise.resolve(this.gjcAcp);
    if (!this.gjcAcpLoading) {
      this.gjcAcpLoading = Promise.all([
        import("./tauri-acp-controller"),
        import("./acp-native-providers"),
        import("./tauri-acp-process"),
        import("./gjc-default-preset"),
        import("./gjc-role-models"),
      ]).then(
        ([
          { AntigravityAcpController, GJC_ACP_PROFILE },
          { nativeAcpFsProvider, nativeAcpTerminalProvider },
          { acpAvailability, spawnTauriAcp },
          { gjcDefaultPreset },
          { GjcRoleModels },
        ]) => {
          if (!this.gjcAcp) {
            this.gjcAcp = new AntigravityAcpController({
              store: this.gjcStore,
              profile: {
                ...GJC_ACP_PROFILE,
                defaultModelPreset: gjcDefaultPreset(async () => (await this.preferencesSnapshot())?.modelPreset),
                roleModels: new GjcRoleModels(),
              },
              detect: () => acpAvailability(undefined, "gjc"),
              spawn: (sessionId, cwd, readOnly, preset) =>
                spawnTauriAcp(sessionId, cwd, {
                  agent: "gjc",
                  ...(readOnly ? { readOnly } : {}),
                  ...(preset ? { preset } : {}),
                }),
              emit: (event) => this.emit(event),
              commandRules: this.commandRules,
              fs: nativeAcpFsProvider,
              terminal: nativeAcpTerminalProvider,
              confirm: this.confirm,
            });
          }
          return this.gjcAcp;
        },
        (error) => {
          this.gjcAcpLoading = undefined;
          throw error;
        },
      );
    }
    return this.gjcAcpLoading;
  }

  private acpKind(sessionId: string): "antigravity" | "gjc" | undefined {
    if (isAntigravityAcpSessionId(sessionId) && this.acpStore.get(sessionId) !== undefined) return "antigravity";
    if (isGjcAcpSessionId(sessionId) && this.gjcStore.get(sessionId) !== undefined) return "gjc";
    return undefined;
  }

  private isAcp(sessionId: string): boolean {
    return this.acpKind(sessionId) !== undefined;
  }

  private acpController(sessionId: string): AntigravityAcpController | undefined {
    const kind = this.acpKind(sessionId);
    if (kind === "antigravity") return this.acp;
    if (kind === "gjc") return this.gjcAcp;
    return undefined;
  }

  private acpRecord(sessionId: string): AntigravityAcpSessionRecord | undefined {
    const kind = this.acpKind(sessionId);
    if (kind === "antigravity") return this.acpStore.get(sessionId);
    if (kind === "gjc") return this.gjcStore.get(sessionId);
    return undefined;
  }

  private ensureAcpFor(sessionId: string): Promise<AntigravityAcpController> {
    return this.acpKind(sessionId) === "gjc" ? this.ensureGjcAcp() : this.ensureAcp();
  }

  private sessionWorkspace(sessionId: string): string {
    if (this.isAcp(sessionId)) {
      const controller = this.acpController(sessionId);
      return controller ? controller.workspaceOf(sessionId) : (this.acpRecord(sessionId)?.workspace ?? "");
    }
    return this.requireSession(sessionId).session.workspace;
  }

  private sessionWorktree(sessionId: string): ManagedWorktree | undefined {
    if (this.isAcp(sessionId)) {
      const controller = this.acpController(sessionId);
      return controller ? controller.worktreeOf(sessionId) : this.acpRecord(sessionId)?.worktree;
    }
    return this.requireSession(sessionId).worktree;
  }

  private resolvedInput(input: MessageInput): ResolvedMessageInput {
    return {
      text: input.text,
      images: input.images.map((image) => ({ id: image.id, name: image.name, mimeType: image.mimeType, data: image.data })),
      files: input.files.map((attached) => {
        const nativePath = attachmentNativePath(attached);
        const originalPath = attachmentOriginalPath(attached);
        return {
          id: attached.id,
          name: attached.name,
          mimeType: attached.mimeType,
          size: attached.size,
          ...(attached.label ? { label: attached.label } : {}),
          ...(nativePath ? { nativePath } : {}),
          ...(originalPath ? { originalPath } : {}),
        };
      }),
    };
  }

  private async authorize(message: string, detail?: string): Promise<void> {
    if (!(await confirmed(this.confirm, message, detail))) throw new Error(OPERATION_CANCELLED);
  }

  private async removalSessions(): Promise<AgentSession[]> {
    const own = await this.listSessions();
    const terminal = this.options.terminal?.listSessions ? await this.options.terminal.listSessions() : [];
    const ids = new Set(own.map((session) => session.id));
    return [...own, ...terminal.filter((session) => !ids.has(session.id))];
  }

  private async preferencesSnapshot(): Promise<AgentControlPreferences | undefined> {
    return this.options.preferences ? this.options.preferences().catch(() => undefined) : undefined;
  }

  private async knownOmpPreset(preset: string, workspace: string): Promise<boolean> {
    try {
      const settings = await readOmpSettings((args) => nativeOmpConfig([...args], workspace));
      return Object.prototype.hasOwnProperty.call(settings.presets, preset);
    } catch {
      return false;
    }
  }

  private async launchOmp(
    cwd: string,
    resumeFile: string | null,
    sessionId: string | null,
    launch: AgentLaunchOptions | undefined,
    explicitPreset: string | undefined,
    globalPreset: boolean,
    readOnly: string | undefined,
  ): Promise<NativeSession> {
    const preferences = await this.preferencesSnapshot();
    const executable = preferences?.agents?.omp?.executable?.trim() || undefined;
    let preset = explicitPreset;
    const configured = preferences?.modelPreset?.trim();
    if (!preset && globalPreset && !launch?.model && configured && (await this.knownOmpPreset(configured, cwd)))
      preset = configured;
    const args: Parameters<typeof startNativeSession> = [
      cwd,
      resumeFile,
      sessionId,
      launch,
      preset,
      executable,
      readOnly,
    ];
    while (args.length > 4 && args[args.length - 1] === undefined) args.pop();
    this.launching += 1;
    try {
      return await startNativeSession(...args);
    } finally {
      this.launching -= 1;
    }
  }

  private registerSession(state: SessionState): void {
    const id = state.session.id;
    this.sessions.set(id, state);
    const held = this.earlyFrames.get(id);
    this.earlyFrames.delete(id);
    for (const frame of held?.frames ?? []) this.onFrame(id, frame);
  }

  private holdEarlyFrame(sessionId: string, frame: unknown): void {
    if (this.launching === 0) return;
    const now = Date.now();
    for (const [id, held] of this.earlyFrames) if (now - held.at > EARLY_FRAME_TTL_MS) this.earlyFrames.delete(id);
    const held = this.earlyFrames.get(sessionId) ?? { at: now, frames: [] };
    if (held.frames.length >= EARLY_FRAME_LIMIT) return;
    held.frames.push(frame);
    this.earlyFrames.set(sessionId, held);
  }

  async start(): Promise<void> {
    if (!this.loaded) {
      await this.loadStoredSessions();
      await Promise.all([
        this.acpStore.load().catch((error: unknown) => console.error("Failed to load Antigravity chats", error)),
        this.gjcStore.load().catch((error: unknown) => console.error("Failed to load GJC chats", error)),
      ]);
      this.loaded = true;
      if (this.acpStore.list().length > 0) {
        const acp = await this.ensureAcp();
        void acp.prewarm?.().catch((error: unknown) => console.error("Failed to prewarm Antigravity", error));
      }
      if (this.gjcStore.list().length > 0) {
        const gjc = await this.ensureGjcAcp();
        void gjc.prewarm?.().catch((error: unknown) => console.error("Failed to prewarm GJC", error));
      }
      this.turnBaselines.seed([...this.sessions.values()].map((state) => state.session));
    }
    if (!this.unlisten) {
      this.unlisten = await listenNativeEvents((event) => this.onNativeEvent(event));
    }
  }

  dispose(): void {
    this.unlisten?.();
    this.unlisten = undefined;
    this.acp?.dispose();
    this.gjcAcp?.dispose();
    for (const state of this.sessions.values()) {
      if (state.refreshTimer) clearTimeout(state.refreshTimer);
      if (state.jobsTimer) clearTimeout(state.jobsTimer);
      if (state.subagentTimer) clearTimeout(state.subagentTimer);
      this.clearSuspend(state);
      this.clearRecap(state);
      if (state.running) void stopNativeSession(state.session.id).catch(() => undefined);
      state.running = false;
    }
    this.coldTranscriptOrder.clear();
    for (const pending of this.sideQuestions.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("The app is closing"));
    }
    this.sideQuestions.clear();
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: AgentEvent): void {
    this.turnBaselines.observe(event);
    for (const listener of this.listeners) listener(event);
  }

  private emitRows(state: SessionState, events: readonly AgentEvent[]): void {
    if (events.length === 0) return;
    trackRowEvents(state.activeRowIds, events);
    state.version += 1;
    const revision = `v${state.version}`;
    for (const event of events) this.emit(withTranscriptRevision(projectAgentEvent(event), revision));
  }

  private workspace(): Promise<string> {
    this.workspacePromise ??= nativeWorkspace().catch(() => "");
    return this.workspacePromise;
  }

  private async loadStoredSessions(): Promise<void> {
    let raw: string | null;
    try {
      raw = await nativeStoreRead(SESSION_STORE);
    } catch (error) {
      this.storeReadFailed = true;
      throw error;
    }
    this.storeReadFailed = false;
    for (const stored of parseStoredSessions(raw)) {
      if (this.sessions.has(stored.id)) continue;
      const now = stored.updatedAtMs ?? Date.now();
      const session: AgentSession = {
        id: stored.id,
        title: stored.title,
        subtitle: baseName(stored.workspace),
        workspace: stored.workspace,
        runtime: "omp-rpc",
        status: "idle",
        runRevision: 0,
        updatedAt: clockLabel(now),
        updatedAtMs: now,
        ...(stored.parentId ? { parentId: stored.parentId } : {}),
        pinned: false,
        unread: false,
        accent: "#b48cff",
        ownership: "gajae",
        attachment: "attached",
        approvalChannel: true,
        agentKind: "omp",
        surfaces: ["chat"],
        ...(stored.model ? { model: stored.model } : {}),
        ...(stored.modelDisplay ? { modelDisplay: stored.modelDisplay } : {}),
        ...(stored.worktree ? { worktree: stored.worktree } : {}),
        ...(stored.workLink ? { workLink: stored.workLink } : {}),
        capabilities: NATIVE_CAPABILITIES,
      };
      const state: SessionState = {
        session,
        rows: new OmpLiveRows(stored.id),
        activeRowIds: [],
        version: 0,
        running: false,
        working: false,
        pendingApprovals: new Map(),
        pendingQuestions: new Set(),
        pendingQuestionRequests: new Map(),
        pairedCalls: new Set(),
        commands: [],
        commandsLoaded: false,
        models: [],
        state: {},
        ...(stored.sessionFile ? { sessionFile: stored.sessionFile } : {}),
        ...(stored.ompSessionId ? { ompSessionId: stored.ompSessionId } : {}),
        ...(stored.messageCount !== undefined ? { messageCount: stored.messageCount } : {}),
        ...(stored.launch ? { launch: stored.launch } : {}),
        ...(stored.worktree ? { worktree: stored.worktree } : {}),
        ...(stored.workLink ? { workLink: stored.workLink } : {}),
        ...(stored.modelPreset ? { modelPreset: stored.modelPreset } : {}),
        ...(stored.delegationAccess ? { delegationAccess: stored.delegationAccess } : {}),
        queue: { steering: [], followUp: [] },
        compacting: false,
        goal: NO_GOAL,
        subagents: new Map(),
        shellRuns: 0,
        outputCollectors: [],
        todoReminder: INITIAL_TODO_REMINDER_STATE,
        allowances: [],
        readingOutput: 0,
        stderrTail: "",
        recapEpoch: 0,
      };
      this.sessions.set(stored.id, state);
    }
  }

  private persistSessions(): Promise<void> {
    if (!this.loaded || this.storeReadFailed)
      return Promise.reject(new Error("Session store has not been loaded; refusing to overwrite it"));
    const records: StoredSession[] = [...this.sessions.values()].map((state) => ({
      id: state.session.id,
      title: state.session.title,
      workspace: state.session.workspace,
      ...(state.session.parentId ? { parentId: state.session.parentId } : {}),
      ...(state.sessionFile ? { sessionFile: state.sessionFile } : {}),
      ...(state.ompSessionId ? { ompSessionId: state.ompSessionId } : {}),
      ...(state.session.model ? { model: state.session.model } : {}),
      ...(state.session.modelDisplay ? { modelDisplay: state.session.modelDisplay } : {}),
      updatedAtMs: state.session.updatedAtMs,
      messageCount: state.messageCount ?? state.rows.size,
      ...(state.launch ? { launch: state.launch } : {}),
      ...(state.worktree ? { worktree: state.worktree } : {}),
      ...(state.workLink ? { workLink: state.workLink } : {}),
      ...(state.modelPreset ? { modelPreset: state.modelPreset } : {}),
      ...(state.delegationAccess ? { delegationAccess: state.delegationAccess } : {}),
    }));
    const snapshot = JSON.stringify(records);
    const write = this.persistChain.then(() => nativeStoreWrite(SESSION_STORE, snapshot));
    this.persistChain = write.catch(() => undefined);
    return write;
  }

  async getConnection(): Promise<BackendConnection> {
    const preferences = await this.preferencesSnapshot();
    const modelPreset = preferences?.modelPreset?.trim();
    return {
      state: "connected",
      backend: "omp-rpc",
      label: "OMP",
      detail: "Tauri native runtime",
      workspace: await this.workspace(),
      ...(modelPreset ? { modelPreset } : {}),
    };
  }

  async listSessions(): Promise<AgentSession[]> {
    const [acpRows, gjcRows] = await Promise.all([
      this.acp
        ? Promise.resolve(this.acp.rows())
        : this.acpStore.list().length > 0
          ? this.ensureAcp().then((controller) => controller.rows())
          : Promise.resolve([]),
      this.gjcAcp
        ? Promise.resolve(this.gjcAcp.rows())
        : this.gjcStore.list().length > 0
          ? this.ensureGjcAcp().then((controller) => controller.rows())
          : Promise.resolve([]),
    ]);
    return [...[...this.sessions.values()].map((state) => state.session), ...acpRows, ...gjcRows]
      .sort((left, right) => (right.updatedAtMs ?? 0) - (left.updatedAtMs ?? 0));
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    if (!input || typeof input !== "object") throw new Error("Session input is required");
    if (input.agentKind === "antigravity" || input.runtime === "antigravity-acp") {
      if (input.runtime !== undefined && input.runtime !== "antigravity-acp")
        throw new Error("An Antigravity chat runs over ACP");
      return (await this.ensureAcp()).createSession(input);
    }
    if (input.agentKind === "gjc" || (input.runtime === "gjc" && input.agentKind !== "omp")) {
      if (input.runtime !== undefined && input.runtime !== "gjc")
        throw new Error("A GJC chat runs over GJC");
      return (await this.ensureGjcAcp()).createSession(input);
    }
    if (!this.loaded || this.storeReadFailed)
      throw new Error("Session store has not been loaded; refusing to create a session");
    if (input.runtime !== undefined && input.runtime !== "omp-rpc")
      throw new Error("Only GJC and omp chat sessions can be created through this bridge");
    if (input.agentKind !== undefined && input.agentKind !== "omp")
      throw new Error("An RPC chat runs omp");
    if (input.title !== undefined && typeof input.title !== "string")
      throw new Error("Session title must be a string");
    const workspace = checkedAbsoluteWorkspace(input.workspace);
    const isolation = input.isolation ?? "workspace";
    if (isolation !== "workspace" && isolation !== "worktree")
      throw new Error("Session isolation must be workspace or worktree");
    const branch =
      input.worktreeBranch === undefined ? undefined : checkedWorktreeBranch(input.worktreeBranch);
    if (input.worktreeBranchExisting !== undefined && input.worktreeBranchExisting !== true)
      throw new Error("Only a named worktree branch can be required to exist");
    if (
      input.worktreeBranchExisting === true &&
      (isolation !== "worktree" || branch === undefined)
    )
      throw new Error("Only a named worktree branch can be required to exist");
    const pull =
      input.worktreePull === undefined ? undefined : checkedWorktreePull(input.worktreePull);
    if (
      input.worktreePull !== undefined &&
      (!pull ||
        isolation !== "worktree" ||
        branch === undefined ||
        input.worktreeBranchExisting !== undefined)
    )
      throw new Error("Only a named new worktree branch can be fetched from a pull request head");
    if (isolation !== "worktree" && branch !== undefined)
      throw new Error("Session worktree branch requires worktree isolation");
    const workLink =
      input.workLink === undefined ? undefined : parseSessionWorkLink(input.workLink);
    if (input.workLink !== undefined && !workLink)
      throw new Error("Session work link is invalid");
    let modelPreset: string | undefined;
    if (input.modelPreset !== undefined) {
      const rawPreset = input.modelPreset;
      if (!safeModelPreset(rawPreset)) throw new Error("Session model preset is invalid");
      modelPreset = rawPreset.trim();
    }
    const access = input.delegation?.access;
    if (access !== undefined && access !== "read" && access !== "write")
      throw new Error("Session delegation access must be read or write");
    if (access && isolation !== "workspace") throw new Error("A delegated worker takes a prepared workspace");
    const given = input.delegation?.worktree;
    let worktree: ManagedWorktree | undefined = given === undefined ? undefined : parseManagedWorktree(given);
    if (given !== undefined && (!worktree || resolvePosixPath(worktree.path) !== resolvePosixPath(workspace)))
      throw new Error("A delegated worktree must be the session workspace");
    const launch = launchOptions("omp", input.launch);
    let createdWorktree: NativeWorktreeCreation | undefined;
    let sessionWorkspace = workspace;
    if (isolation === "worktree") {
      createdWorktree = await createNativeWorktree({
        workspace,
        ...(branch !== undefined ? { branch } : {}),
        ...(input.worktreeBranchExisting ? { branchExisting: true } : {}),
        ...(pull ? { pull } : {}),
        suffix: `${Date.now().toString(36)}-${this.localId++}`,
      });
      worktree = createdWorktree.worktree;
      sessionWorkspace = worktree.path;
    }
    let native: NativeSession;
    try {
      native = await this.launchOmp(
        sessionWorkspace,
        null,
        null,
        launch,
        modelPreset,
        true,
        access === "read" ? sessionWorkspace : undefined,
      );
    } catch (error) {
      if (createdWorktree) await discardNativeSessionWorktree(createdWorktree).catch(() => undefined);
      throw error;
    }
    const now = Date.now();
    const title = input.title?.trim() || baseName(native.cwd) || DEFAULT_SESSION_TITLE;
    const model = native.model ?? "default";
    const session: AgentSession = {
      id: native.id,
      title,
      subtitle: baseName(native.cwd),
      workspace: native.cwd,
      runtime: "omp-rpc",
      status: "idle",
      runRevision: 0,
      updatedAt: clockLabel(now),
      updatedAtMs: now,
      pinned: false,
      unread: false,
      accent: "#b48cff",
      ownership: "gajae",
      attachment: "attached",
      approvalChannel: true,
      agentKind: "omp",
      surfaces: ["chat"],
      model,
      modelDisplay: model,
      ...(worktree ? { worktree } : {}),
      ...(workLink ? { workLink } : {}),
      capabilities: NATIVE_CAPABILITIES,
    };
    const state: SessionState = {
      session,
      rows: new OmpLiveRows(native.id),
      activeRowIds: [],
      version: 0,
      running: true,
      working: false,
      pendingApprovals: new Map(),
      pendingQuestions: new Set(),
      pendingQuestionRequests: new Map(),
      pairedCalls: new Set(),
      commands: [],
      commandsLoaded: false,
      models: [],
      state: {},
      queue: { steering: [], followUp: [] },
      compacting: false,
      goal: NO_GOAL,
      subagents: new Map(),
      shellRuns: 0,
      outputCollectors: [],
      todoReminder: INITIAL_TODO_REMINDER_STATE,
      allowances: [],
      readingOutput: 0,
      stderrTail: "",
      recapEpoch: 0,
      historyLoaded: true,
      ...(launch ? { launch } : {}),
      ...(worktree ? { worktree } : {}),
      ...(workLink ? { workLink } : {}),
      ...(modelPreset ? { modelPreset } : {}),
      ...(access ? { delegationAccess: access } : {}),
    };
    this.registerSession(state);
    try {
      await this.persistSessions();
    } catch (error) {
      this.sessions.delete(native.id);
      await stopNativeSession(native.id).catch(() => undefined);
      if (createdWorktree) await discardNativeSessionWorktree(createdWorktree).catch(() => undefined);
      throw error;
    }
    await this.configureProcess(state);
    await this.refreshState(state).catch(() => undefined);
    void this.loadModels(state).catch(() => undefined);
    this.scheduleSuspend(state);
    this.emit({ type: "session.created", session: state.session });
    this.emit({ type: "session.commands", sessionId: native.id, commands: state.commands });
    this.emitConfigs(state);
    return createdWorktree?.setup ? { ...state.session, worktreeSetup: createdWorktree.setup } : state.session;
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    if (this.isAcp(sessionId)) {
      if (title.trim()) await (await this.ensureAcpFor(sessionId)).renameSession(sessionId, title);
      return;
    }
    const state = this.requireSession(sessionId);
    const trimmed = title.trim();
    if (!trimmed) return;
    this.updateSession(state, { title: trimmed }, true);
    if (state.running) {
      await writeNativeFrame(sessionId, { type: "set_session_name", name: trimmed }).catch(() => undefined);
    }
    await this.persistSessions();
  }

  async confirmSessionRemoval(
    sessionId: string,
    action: "delete" | "hide",
  ): Promise<boolean> {
    const kind = this.acpKind(sessionId);
    const controller = this.acpController(sessionId);
    const title = kind
      ? (controller ? controller.sessionTitle(sessionId) : this.acpRecord(sessionId)?.title)
      : this.sessions.get(sessionId)?.session.title;
    const removalDetail =
      kind === "gjc"
        ? GJC_REMOVAL_DETAIL
        : kind === "antigravity"
          ? ANTIGRAVITY_REMOVAL_DETAIL
          : OMP_REMOVAL_DETAIL;
    const detail = [title, removalDetail].filter(Boolean).join("\n\n");
    const agreed = await confirmed(this.confirm, "세션을 삭제할까요?", detail);
    if (agreed && action === "delete") await this.worktreeRemoval.remember(sessionId);
    return agreed;
  }

  async deleteSession(sessionId: string): Promise<SessionRemovalResult> {
    if (this.isAcp(sessionId)) {
      const acpController = await this.ensureAcpFor(sessionId);
      const decision = acpController.worktreeOf(sessionId) ? await this.worktreeRemoval.decide(sessionId) : undefined;
      await acpController.deleteSession(sessionId);
      if (!decision) return {};
      return { worktree: await this.worktreeRemoval.run(decision) };
    }
    const state = this.sessions.get(sessionId);
    if (!state) return {};
    const decision = state.worktree ? await this.worktreeRemoval.decide(sessionId) : undefined;
    this.sessions.delete(sessionId);
    this.coldTranscriptOrder.delete(sessionId);
    this.clearPendingForSession(state);
    if (state.refreshTimer) clearTimeout(state.refreshTimer);
    if (state.jobsTimer) clearTimeout(state.jobsTimer);
    if (state.subagentTimer) clearTimeout(state.subagentTimer);
    this.clearSuspend(state);
    this.clearRecap(state);
    if (state.running) await stopNativeSession(sessionId).catch(() => undefined);
    await this.persistSessions();
    this.emit({ type: "session.deleted", sessionId });
    if (!decision) return {};
    return { worktree: await this.worktreeRemoval.run(decision) };
  }

  async hideSession(sessionId: string): Promise<void> {
    await this.deleteSession(sessionId);
  }

  async getTranscript(sessionId: string): Promise<TranscriptItem[]> {
    if (this.isAcp(sessionId)) return (await (await this.ensureAcpFor(sessionId)).getTranscript(sessionId)).map(projectTranscriptItemForDelivery);
    const state = this.sessions.get(sessionId);
    if (state) {
      await this.loadColdTranscript(state);
      this.touchColdTranscript(state);
    }
    return (state?.rows.items() ?? []).map(
      projectTranscriptItemForDelivery,
    );
  }

  sessionSource(sessionId: string): { loaded: TranscriptItem[]; sessionFile?: string } | undefined {
    const state = this.sessions.get(sessionId);
    if (!state) {
      if (!this.isAcp(sessionId)) return undefined;
      return { loaded: (this.acpController(sessionId)?.transcriptItems(sessionId) ?? []).map(projectTranscriptItemForDelivery) };
    }
    return {
      loaded: state.rows.items().map(projectTranscriptItemForDelivery),
      ...(state.sessionFile ? { sessionFile: state.sessionFile } : {}),
    };
  }

  async getTranscriptPage(
    sessionId: string,
    request?: TranscriptPageRequest,
  ): Promise<TranscriptPage> {
    if (this.isAcp(sessionId)) {
      const acpPage = await (await this.ensureAcpFor(sessionId)).getTranscriptPage(sessionId, request);
      return { ...acpPage, items: acpPage.items.map(projectTranscriptItemForDelivery) };
    }
    const state = this.sessions.get(sessionId);
    if (
      state &&
      !state.running &&
      !state.starting &&
      !state.historyLoaded &&
      state.rows.size === 0 &&
      state.sessionFile &&
      typeof nativeOmpSessionPage === "function"
    ) {
      const rustPage = await nativeOmpSessionPage(state.sessionFile, state.session.id, request);
      if (rustPage && Array.isArray(rustPage.items)) {
        return { ...rustPage, items: rustPage.items.map(projectTranscriptItemForDelivery) };
      }
    }
    if (state) {
      await this.loadColdTranscript(state);
      this.touchColdTranscript(state);
    }
    const page = selectTranscriptPage(state?.rows.items() ?? [], request);
    return { ...page, items: page.items.map(projectTranscriptItemForDelivery) };
  }

  async getTranscriptChanges(sessionId: string): Promise<TranscriptChange> {
    if (this.isAcp(sessionId))
      return { kind: "full", items: (await (await this.ensureAcpFor(sessionId)).getTranscript(sessionId)).map(projectTranscriptItemForDelivery) };
    const state = this.sessions.get(sessionId);
    if (state) {
      await this.loadColdTranscript(state);
      this.touchColdTranscript(state);
    }
    return {
      kind: "full",
      items: (state?.rows.items() ?? []).map(projectTranscriptItemForDelivery),
    };
  }

  async getTranscriptRevision(sessionId: string): Promise<string | undefined> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).getTranscriptRevision(sessionId);
    const state = this.sessions.get(sessionId);
    return state ? `v${state.version}` : undefined;
  }

  watchTranscripts(): void {}

  async refreshSessionContext(sessionId: string): Promise<void> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).refreshSessionContext(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state) return;
    await this.ensureProcess(state);
    if (!state.models.length) void this.loadModels(state).catch(() => undefined);
    if (state.commandsLoaded) {
      this.emit({ type: "session.commands", sessionId, commands: state.commands });
    } else {
      const data = await this.rpc<Record<string, unknown>>(
        state,
        { type: "get_available_commands" },
        COMMANDS_TIMEOUT_MS,
      ).catch(() => undefined);
      if (data && Array.isArray(data.commands)) this.applyCommands(state, data.commands);
      else if (!state.commandsLoaded) {
        this.applyCommands(state, []);
        state.commandsLoaded = false;
      }
    }
    this.emitConfigs(state);
  }

  async setSessionConfig(sessionId: string, configId: string, value: string): Promise<void> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).setSessionConfig(sessionId, configId, value);
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    if (configId === "model") {
      const at = value.indexOf("/");
      if (at <= 0 || at === value.length - 1) throw new Error(`Model must be provider/id: ${value}`);
      await this.rpc(state, { type: "set_model", provider: value.slice(0, at), modelId: value.slice(at + 1) });
    } else if (configId === "thinking") {
      await this.rpc(state, { type: "set_thinking_level", level: value });
    } else {
      throw new Error(`Unknown session setting: ${configId}`);
    }
    await this.refreshState(state);
  }

  async cycleThinking(sessionId: string): Promise<string | undefined> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).cycleThinking(sessionId);
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    const data = await this.rpc<Record<string, unknown>>(state, { type: "cycle_thinking_level" });
    await this.refreshState(state);
    return string(data.level);
  }

  async controlRetry(sessionId: string, action: "now" | "abort"): Promise<void> {
    if (action !== "abort")
      throw new Error(
        "omp는 지금 바로 다시 시도하는 기능을 제공하지 않습니다. 자동 재시도를 기다리거나 재시도를 취소한 뒤 다시 보내 주세요.",
      );
    const state = this.sessions.get(sessionId);
    if (!state || !state.running) return;
    await this.rpc(state, { type: "abort_retry" }).catch(() => undefined);
  }

  async compactSession(sessionId: string): Promise<void> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).compactSession(sessionId);
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    await this.rpc(state, { type: "compact" }, 0);
  }

  async getContextBreakdown(sessionId: string): Promise<ContextBreakdown | null> {
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    const collector = this.addOutputCollector(state);
    state.readingOutput += 1;
    try {
      await writeNativeFrame(state.session.id, { type: "prompt", message: "/context" }).catch(() => undefined);
      await this.waitForOutput(collector, CONTEXT_READ_TIMEOUT_MS);
    } finally {
      this.removeOutputCollector(state, collector);
      state.readingOutput -= 1;
    }
    const report = collector.text === undefined ? null : parseContextReport(collector.text);
    await this.refreshState(state).catch(() => undefined);
    if (!report) return null;
    const model = record(state.state.model);
    const name = string(model.name, model.id);
    const compacts = state.state.autoCompactionEnabled !== false && report.autoCompactBufferTokens > 0;
    return {
      ...report,
      ...(name ? { model: name } : {}),
      ...(compacts ? { autoCompactAtTokens: report.contextWindow - report.autoCompactBufferTokens } : {}),
    };
  }

  private async waitForOutput(collector: OutputCollector, timeoutMs: number): Promise<void> {
    if (collector.text !== undefined) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      collector.waiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private addOutputCollector(state: SessionState): OutputCollector {
    const collector: OutputCollector = { waiters: [] };
    state.outputCollectors.push(collector);
    return collector;
  }

  private removeOutputCollector(state: SessionState, collector: OutputCollector): void {
    state.outputCollectors = state.outputCollectors.filter((entry) => entry !== collector);
  }

  async cancelSubagent(sessionId: string, subagentId: string): Promise<boolean> {
    const state = this.sessions.get(sessionId);
    if (!state || !state.running) return false;
    const data = await this.rpc<Record<string, unknown>>(state, { type: "cancel_subagent", subagentId }).catch((): Record<string, unknown> => ({}));
    return data.cancelled === true;
  }

  async steerSubagent(sessionId: string, subagentId: string, message: string): Promise<void> {
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    await this.rpc(state, { type: "steer_subagent", subagentId, message: message.trim() });
  }

  async getSubagentMessages(sessionId: string, subagentId: string): Promise<SubagentMessage[]> {
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    const data = await this.rpc<Record<string, unknown>>(state, { type: "get_subagent_messages", subagentId });
    return subagentMessages(data.messages);
  }

  async promoteQueuedMessage(sessionId: string, text: string): Promise<boolean> {
    const state = this.sessions.get(sessionId);
    if (!state || !state.running) return false;
    const data = await this.rpc<Record<string, unknown>>(state, { type: "promote_queued_message", message: text }).catch((): Record<string, unknown> => ({}));
    return data.promoted === true;
  }

  async removeQueuedMessage(sessionId: string, text: string, mode: QueuedMessage["mode"]): Promise<boolean> {
    const state = this.sessions.get(sessionId);
    if (!state || !state.running) return false;
    const data = await this.rpc<Record<string, unknown>>(state, {
      type: "remove_queued_message",
      message: text,
      queue: mode === "steer" ? "steering" : "followUp",
    }).catch((): Record<string, unknown> => ({}));
    return data.removed === true;
  }

  async setRuntimeMode(sessionId: string, mode: RuntimeModeId, enabled: boolean): Promise<void> {
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    const type = {
      fast: "set_fast_mode",
      slow: "set_slow_mode",
      autoCompaction: "set_auto_compaction",
      autoRetry: "set_auto_retry",
    }[mode];
    await this.rpc(state, { type, enabled });
    if (mode === "autoRetry") state.autoRetry = enabled;
    await this.refreshState(state);
  }

  async getSessionStats(sessionId: string): Promise<SessionUsageStats> {
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    const data = await this.rpc<Record<string, unknown>>(state, { type: "get_session_stats" });
    const tokens = record(data.tokens);
    const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    return {
      costUsd: count(data.cost),
      tokens: {
        input: count(tokens.input),
        output: count(tokens.output),
        reasoning: count(tokens.reasoning),
        cacheRead: count(tokens.cacheRead),
        cacheWrite: count(tokens.cacheWrite),
        total: count(tokens.total),
      },
      requests: count(data.assistantMessages),
      userMessages: count(data.userMessages),
      toolCalls: count(data.toolCalls),
      premiumRequests: count(data.premiumRequests),
    };
  }

  async getModelSettings(sessionId: string, scope: ModelSettingsScope = "session"): Promise<ModelSettingsSnapshot> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).getModelSettings(sessionId, scope);
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    const run = this.ompConfig(state);
    const [settings, catalog] = await Promise.all([readOmpSettings(run), this.readModelCatalog(state)]);
    return buildModelSettingsSnapshot(settings, catalog);
  }

  async updateModelSettings(
    sessionId: string,
    change: ModelSettingsChange,
    scope: ModelSettingsScope = "session",
  ): Promise<ModelSettingsSnapshot> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).updateModelSettings(sessionId, change, scope);
    const turn = this.modelSettingsWrites.then(() => this.writeModelSettings(sessionId, change));
    this.modelSettingsWrites = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  private async writeModelSettings(sessionId: string, change: ModelSettingsChange): Promise<ModelSettingsSnapshot> {
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    const run = this.ompConfig(state);
    const expectation = await applyModelSettingsChange(run, change);
    const settings = await readOmpSettings(run);
    let catalog = await this.readModelCatalog(state);
    for (let attempt = 1; expectation && attempt < MODEL_SETTLE.attempts && !pickerShowsRoles(expectation, catalog.picker); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, MODEL_SETTLE.delayMs));
      const picker = await this.rpc<Record<string, unknown>>(state, { type: "get_model_picker", limit: MODEL_PICKER_ROWS }).catch(() => undefined);
      if (!picker) break;
      catalog = { ...catalog, picker: record(picker) };
    }
    this.modelCatalogToConfig(state, catalog);
    await this.refreshState(state);
    return buildModelSettingsSnapshot(settings, catalog);
  }

  private ompConfig(state: SessionState): OmpConfigRunner {
    return (args) => nativeOmpConfig([...args], state.session.workspace).catch((error: unknown) => {
      throw parseNativeError(error);
    });
  }

  private async readModelCatalog(state: SessionState): Promise<OmpModelCatalog> {
    await this.ensureProcess(state);
    const [picker, available, login] = await Promise.all([
      this.rpc<Record<string, unknown>>(state, { type: "get_model_picker", limit: MODEL_PICKER_ROWS }),
      this.rpc<Record<string, unknown>>(state, { type: "get_available_models" }, 60_000).catch(() => undefined),
      this.rpc<Record<string, unknown>>(state, { type: "get_login_providers" }).catch(() => undefined),
    ]);
    const catalog: OmpModelCatalog = {
      picker: record(picker),
      ...(available === undefined ? {} : { available: record(available) }),
      ...(login === undefined ? {} : { login: record(login) }),
    };
    state.modelCatalog = catalog;
    return catalog;
  }

  async exportSessionHtml(sessionId: string): Promise<string | null> {
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    const safeTitle = state.session.title.replace(/[\\/:*?"<>|]+/gu, "-").trim() || "themis-chat";
    const target = await save({
      defaultPath: `${safeTitle}.html`,
      filters: [{ name: "HTML", extensions: ["html"] }],
    });
    if (!target) return null;
    const data = await this.rpc<Record<string, unknown>>(state, { type: "export_html", outputPath: target }, 120_000);
    const written = string(data.path);
    if (!written) throw new Error("omp did not say where it saved the page");
    const folder = /^(.*)[\\/][^\\/]+$/u.exec(written)?.[1];
    if (folder) await invoke("native_reveal_folder", { path: folder }).catch(() => undefined);
    return written;
  }

  async getSessionTree(sessionId: string): Promise<SessionTreeEntry[]> {
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    const [data, branch] = await Promise.all([
      this.rpc<Record<string, unknown>>(state, { type: "get_tree" }),
      this.rpc<Record<string, unknown>>(state, { type: "get_branch_messages" }),
    ]);
    const onBranch = new Set(
      (Array.isArray(branch.messages) ? branch.messages.map(record) : []).flatMap((message) => {
        const entryId = string(message.entryId);
        return entryId ? [entryId] : [];
      }),
    );
    return flattenSessionTree(record(data.tree), string(data.leafId), onBranch);
  }

  async navigateSessionTree(sessionId: string, entryId: string): Promise<string> {
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    const data = await this.rpc<Record<string, unknown>>(state, { type: "navigate_tree", entryId });
    if (data.cancelled === true) throw new Error("omp did not move in the tree");
    await this.refreshState(state).catch(() => undefined);
    await this.loadHistoryMessages(state);
    return string(data.editorText) ?? "";
  }

  async abortUserShell(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state || !state.running) return;
    await this.rpc(state, { type: "abort_bash" }).catch(() => undefined);
  }

  async forkSession(input: ForkSessionInput): Promise<AgentSession> {
    if (this.acpKind(input.sourceSessionId) === "gjc") {
      return (await this.ensureGjcAcp()).forkSession(input);
    }
    const source = this.requireSession(input.sourceSessionId);
    await this.ensureProcess(source);
    if (!source.sessionFile) await this.refreshState(source).catch(() => undefined);
    if (!source.sessionFile) throw new Error("This chat has nothing to fork yet");
    await this.refreshState(source).catch(() => undefined);
    const native = await this.launchOmp(
      source.session.workspace,
      source.sessionFile,
      null,
      source.launch,
      source.modelPreset,
      false,
      source.delegationAccess === "read" ? source.session.workspace : undefined,
    );
    const now = Date.now();
    const title = input.title?.trim() || `${source.session.title} (포크)`;
    const session: AgentSession = {
      id: native.id,
      title,
      subtitle: baseName(native.cwd),
      workspace: native.cwd,
      runtime: "omp-rpc",
      status: "idle",
      runRevision: 0,
      updatedAt: clockLabel(now),
      updatedAtMs: now,
      parentId: source.session.id,
      pinned: false,
      unread: false,
      accent: "#b48cff",
      ownership: "gajae",
      attachment: "attached",
      approvalChannel: true,
      agentKind: "omp",
      surfaces: ["chat"],
      model: native.model ?? source.session.model,
      modelDisplay: native.model ?? source.session.modelDisplay,
      ...(source.worktree ? { worktree: source.worktree } : {}),
      ...(source.workLink ? { workLink: source.workLink } : {}),
      capabilities: NATIVE_CAPABILITIES,
    };
    const state: SessionState = {
      session,
      rows: new OmpLiveRows(native.id),
      activeRowIds: [],
      version: 0,
      running: true,
      working: false,
      pendingApprovals: new Map(),
      pendingQuestions: new Set(),
      pendingQuestionRequests: new Map(),
      pairedCalls: new Set(),
      commands: [],
      commandsLoaded: false,
      models: [],
      state: {},
      queue: { steering: [], followUp: [] },
      compacting: false,
      goal: NO_GOAL,
      subagents: new Map(),
      shellRuns: 0,
      outputCollectors: [],
      todoReminder: INITIAL_TODO_REMINDER_STATE,
      allowances: [],
      readingOutput: 0,
      stderrTail: "",
      recapEpoch: 0,
      ...(source.launch ? { launch: source.launch } : {}),
      ...(source.worktree ? { worktree: source.worktree } : {}),
      ...(source.workLink ? { workLink: source.workLink } : {}),
      ...(source.modelPreset ? { modelPreset: source.modelPreset } : {}),
      ...(source.delegationAccess ? { delegationAccess: source.delegationAccess } : {}),
    };
    this.registerSession(state);
    try {
      await this.configureProcess(state);
      const data = await this.rpc<Record<string, unknown>>(state, {
        type: "fork",
        ...(input.entryId ? { entryId: input.entryId } : {}),
      });
      if (data.cancelled === true) throw new Error("omp did not fork the chat");
      await this.refreshState(state);
      if (state.sessionFile && state.sessionFile === source.sessionFile)
        throw new Error("omp stayed on the source session");
      await this.loadHistoryMessages(state);
    } catch (error) {
      this.sessions.delete(native.id);
      await stopNativeSession(native.id).catch(() => undefined);
      throw error;
    }
    void this.loadModels(state).catch(() => undefined);
    this.scheduleSuspend(state);
    this.emit({ type: "session.created", session: state.session });
    this.emit({ type: "session.commands", sessionId: state.session.id, commands: state.commands });
    this.emitConfigs(state);
    await this.persistSessions();
    return state.session;
  }

  async resumeSession(sessionId: string): Promise<AgentSession> {
    if (this.isAcp(sessionId)) {
      const acpController = await this.ensureAcpFor(sessionId);
      await acpController.refreshSessionContext(sessionId);
      const row = acpController.rows().find((session) => session.id === sessionId);
      if (!row) throw new Error(`Unknown session: ${sessionId}`);
      return row;
    }
    const state = this.requireSession(sessionId);
    const wasRunning = state.running && !state.suspending;
    if (!wasRunning) await this.ensureProcess(state);
    else await this.refreshState(state).catch(() => undefined);
    if (wasRunning && !state.historyLoaded && state.sessionFile) await this.loadHistoryMessages(state);
    this.updateSession(state, { ...state.session, status: "idle" });
    return state.session;
  }

  async listHistorySessions(): Promise<HistorySession[]> {
    return [...this.sessions.values()]
      .sort((left, right) => (right.session.updatedAtMs ?? 0) - (left.session.updatedAtMs ?? 0))
      .map((state) => {
        const now = state.session.updatedAtMs ?? Date.now();
        const item: HistorySession = {
          id: state.session.id,
          title: state.session.title,
          workspace: state.session.workspace,
          updatedAt: clockLabel(now),
          messageCount: state.messageCount ?? state.rows.size,
          live: state.running,
        };
        if (state.session.parentId) item.parentId = state.session.parentId;
        return item;
      });
  }

  async openHistorySession(sessionId: string): Promise<AgentSession> {
    return this.resumeSession(sessionId);
  }

  async handoffSession(input?: unknown): Promise<HandoffResult> {
    const request = handoffRequest(input);
    let source = (await this.listSessions()).find(
      (session) => session.id === request.sourceSessionId,
    );
    let terminalSource = false;
    if (!source && this.options.terminal?.listSessions) {
      const terminals = await this.options.terminal.listSessions().catch((): AgentSession[] => []);
      source = terminals.find((session) => session.id === request.sourceSessionId);
      terminalSource = source !== undefined;
    }
    if (!source) throw new Error("이어갈 세션을 찾지 못했습니다.");
    const sourceKind = sessionAgentKind(source);
    if (!handoffTargetKinds(sourceKind).includes(request.targetAgentKind))
      throw new Error(
        `${agentCatalogEntry(request.targetAgentKind).name}(으)로는 이 세션을 이어갈 수 없습니다.`,
      );
    const sourceState = this.sessions.get(source.id);
    if (sourceState && !sourceState.historyLoaded && sourceState.sessionFile) {
      await this.ensureProcess(sourceState);
      if (!sourceState.historyLoaded) await this.loadHistoryMessages(sourceState);
    }
    const items = terminalSource ? await this.terminalTranscript(source) : await this.getTranscript(source.id);
    if (!hasHandoffConversation(items))
      throw new Error("이 세션에는 이어갈 대화가 없습니다.");
    const target = agentCatalogEntry(request.targetAgentKind);
    const prompt = buildHandoffPrompt(source, items, target.name);
    const sourceTitle = source.title.trim() || source.id;
    const title = `${sourceTitle} · ${target.name}`.slice(0, 200);
    const message: MessageInput = { text: prompt, images: [], files: [] };
    const runtime = handoffRuntimeFor(request.targetAgentKind);
    if (request.targetAgentKind === "codex") {
      const terminal = this.options.terminal;
      if (!terminal?.sendFirstMessage) throw new Error("Codex로 이어가려면 터미널 전송 경로가 필요합니다.");
      const created = await terminal.createSession({
        title,
        workspace: source.workspace,
        agentKind: "codex",
        isolation: "workspace",
      });
      const delivery = await terminal.sendFirstMessage(created.id, message);
      if (delivery === "prompt" || delivery === "steer") return { session: created, delivery: { kind: "sent" } };
      throw new Error(
        `Codex 세션은 열었지만 이어받을 내용을 보내지 않았습니다: ${delivery.detail} 처리한 뒤 다시 전환해 주세요.`,
      );
    }
    if (request.targetAgentKind === "claude") {
      const terminal = this.options.terminal;
      const sendFirst = terminal?.sendFirstMessage;
      const send = terminal?.sendMessage;
      if (!terminal || (!sendFirst && !send))
        throw new Error("Claude Code로 이어가려면 터미널 전송 경로가 필요합니다.");
      const created = await terminal.createSession({
        title,
        workspace: source.workspace,
        agentKind: "claude",
        isolation: "workspace",
      });
      if (sendFirst) {
        const keep = (detail: string, uncertain: boolean): void => {
          console.error(`Handoff to ${created.id} was not delivered: ${detail}`);
          returnUndeliveredMessage(created.id, { text: prompt, detail, uncertain });
        };
        void sendFirst.call(terminal, created.id, message).then(
          (delivery) => {
            if (typeof delivery === "object") keep(delivery.detail, delivery.uncertain === true);
          },
          (error: unknown) => keep(error instanceof Error ? error.message : String(error), true),
        );
        return {
          session: created,
          delivery: {
            kind: "pending",
            detail:
              "Claude Code가 준비되면 첫 메시지를 자동으로 보냅니다. 처음 여는 폴더는 터미널에서 신뢰를 승인해 주세요.",
          },
        };
      }
      try {
        const delivery = await send!.call(terminal, created.id, message);
        if (delivery === "prompt" || delivery === "steer")
          return { session: created, delivery: { kind: "sent" } };
        throw new Error(
          `이어받을 에이전트가 요청을 받지 않았습니다: ${delivery.detail}`,
        );
      } catch (error) {
        await terminal.deleteSession?.(created.id).catch(() => undefined);
        throw error;
      }
    }
    if (runtime !== "omp-rpc" && runtime !== "antigravity-acp" && runtime !== "gjc")
      throw new Error(
        `${target.name}(으)로는 네이티브 런타임에서 세션을 만들 수 없습니다.`,
      );
    let created: AgentSession | undefined;
    try {
      created = await this.createSession({
        title,
        workspace: source.workspace,
        runtime,
        isolation: "workspace",
        agentKind: runtime === "antigravity-acp" ? "antigravity" : runtime === "gjc" ? "gjc" : "omp",
        surface: "chat",
      });
      const delivery = await this.sendMessage(created.id, message);
      if (delivery === "prompt" || delivery === "steer")
        return { session: created, delivery: { kind: "sent" } };
      throw new Error(
        `이어받을 에이전트가 요청을 받지 않았습니다: ${delivery.detail}`,
      );
    } catch (error) {
      if (created) await this.deleteSession(created.id).catch(() => undefined);
      throw error;
    }
  }

  private async terminalTranscript(source: AgentSession): Promise<TranscriptItem[]> {
    const read = this.options.terminal?.getTranscript;
    if (!read)
      throw new Error(
        `${source.title || "터미널 세션"}의 대화를 읽는 경로가 없어 이어갈 수 없습니다. 터미널 세션의 대화 기록을 읽을 수 있는 버전에서 다시 시도해 주세요.`,
      );
    return read.call(this.options.terminal, source.id);
  }

  async queueFollowUp(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    return this.releasing(input, this.deliverFollowUp(sessionId, input));
  }

  private async releasing(input: MessageInput, delivery: Promise<MessageDelivery>): Promise<MessageDelivery> {
    const delivered = await delivery;
    const tokens = [
      ...input.images.flatMap((image) => (image.token ? [image.token] : [])),
      ...input.files.map((attached) => attached.token),
    ];
    if (tokens.length > 0) this.options.attachments?.forget(tokens);
    return delivered;
  }

  private async deliverFollowUp(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    validateMessageAttachments(input);
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).queueFollowUp(sessionId, this.resolvedInput(input));
    const state = this.requireSession(sessionId);
    this.dismissRecap(state);
    if (!state.working) return this.deliverMessage(sessionId, input);
    await this.ensureProcess(state);
    const { message, images } = this.promptParts(input);
    await this.rpc(state, { type: "follow_up", message, ...(images.length > 0 ? { images } : {}) });
    return "prompt";
  }

  private promptText(text: string, input: MessageInput): string {
    const imagePaths = input.images.flatMap((image) => {
      if (!("nativePath" in image)) return [];
      const path = image.nativePath;
      return typeof path === "string" && path.length > 0 ? [path] : [];
    });
    const images =
      imagePaths.length > 0
        ? `<local-images>\n${imagePaths.map((file) => `- ${JSON.stringify(file)}`).join("\n")}\n</local-images>`
        : "";
    const files =
      input.files.length > 0
        ? `${localFilesBlock(input.files.map((attached) => ({ path: attachmentNativePath(attached) ?? attached.label ?? attached.name, originalPath: attachmentOriginalPath(attached) })))}\nUse the read tool on these local files when their contents are needed.`
        : "";
    return [text, images, files].filter(Boolean).join("\n\n");
  }

  private promptImages(input: MessageInput): NativePromptImage[] {
    return input.images.flatMap((image): NativePromptImage[] =>
      image.data ? [{ type: "image", data: image.data, mimeType: image.mimeType }] : [],
    );
  }

  private promptParts(input: MessageInput): { message: string; images: NativePromptImage[] } {
    const body = input.text.trim();
    const message = this.promptText(body, input);
    if (!message.trim()) throw new Error("The message is empty");
    return { message, images: this.promptImages(input) };
  }

  async listQueuedMessages(sessionId: string): Promise<QueuedMessage[]> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).listQueuedMessages(sessionId);
    const state = this.sessions.get(sessionId);
    return state ? queuedMessages(state.queue) : [];
  }

  async flushQueuedNow(sessionId: string): Promise<boolean> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).flushQueuedNow(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state || !state.running) return false;
    const data = await this.rpc<Record<string, unknown>>(state, { type: "abort_and_deliver_queue" }).catch((): Record<string, unknown> => ({}));
    return data.aborted === true;
  }

  async steerSession(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    return this.releasing(input, this.deliverSteer(sessionId, input));
  }

  private async deliverSteer(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    validateMessageAttachments(input);
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).steerSession(sessionId, this.resolvedInput(input));
    const state = this.requireSession(sessionId);
    this.dismissRecap(state);
    if (!state.working) return this.deliverMessage(sessionId, input);
    await this.ensureProcess(state);
    state.todoReminder = INITIAL_TODO_REMINDER_STATE;
    const { message, images } = this.promptParts(input);
    await this.rpc(state, { type: "steer", message, ...(images.length > 0 ? { images } : {}) });
    return "steer";
  }

  async sendMessage(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    return this.releasing(input, this.deliverMessage(sessionId, input));
  }

  private async deliverMessage(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    validateMessageAttachments(input);
    const acp = this.isAcp(sessionId);
    const state = acp ? undefined : this.requireSession(sessionId);
    const destructive = destructiveSlashAction(input);
    if (destructive) await this.authorize(destructiveSlashMessage(destructive));
    if (acp || !state) return (await this.ensureAcpFor(sessionId)).sendMessage(sessionId, this.resolvedInput(input));
    this.dismissRecap(state);
    const text = input.text.trim();
    const hasAttachments = input.images.length > 0 || input.files.length > 0;
    const shell = /^(!!?)([\s\S]*)$/u.exec(text);
    if (shell && shell[2]!.trim() && !hasAttachments) {
      return this.runUserShell(state, shell[2]!.trim(), shell[1] === "!!");
    }
    const goal = /^\/goal(?:\s+([\s\S]*))?$/u.exec(text);
    if (goal && !hasAttachments) return this.goalCommand(state, goal[1]?.trim() ?? "");
    const steer = /^\/steer(?:\s+|$)/u.exec(text);
    const queue = /^\/queue(?:\s+|$)/u.exec(text);
    const body = steer || queue ? text.slice((steer ?? queue)![0].length).trim() : text;
    if (!body && !hasAttachments) throw new Error("The message is empty");
    const { message, images } = this.promptParts({ ...input, text: body });
    await this.ensureProcess(state);
    state.todoReminder = INITIAL_TODO_REMINDER_STATE;
    const wasWorking = state.working;
    if (wasWorking && (steer || queue)) {
      await this.rpc(state, {
        type: steer ? "steer" : "follow_up",
        message,
        ...(images.length > 0 ? { images } : {}),
      });
      return steer ? "steer" : "prompt";
    }
    const promptFrame: NativeRpcFrame = {
      type: "prompt",
      message,
      ...(images.length > 0 ? { images } : {}),
      ...(wasWorking ? { streamingBehavior: "followUp" } : {}),
    };
    state.working = true;
    if (!wasWorking) this.syncStatus(state);
    let data: Record<string, unknown>;
    try {
      data = await this.rpc<Record<string, unknown>>(state, promptFrame);
    } catch (error) {
      const refusal = error instanceof Error ? error.message : String(error);
      if (/RPC request timed out/u.test(refusal)) {
        this.updateSession(state, {}, true);
        return "prompt";
      }
      if (!wasWorking) {
        state.working = false;
        this.syncStatus(state);
      }
      if (!wasWorking && /already processing/iu.test(refusal)) {
        await this.rpc(state, {
          type: steer ? "steer" : "follow_up",
          message,
          ...(images.length > 0 ? { images } : {}),
        });
        state.working = true;
        this.syncStatus(state);
        this.updateSession(state, {}, true);
        void this.persistSessions().catch((error: unknown) => console.error("Failed to persist sessions", error));
        return steer ? "steer" : "prompt";
      }
      throw error;
    }
    if (data.agentInvoked === false) {
      state.working = wasWorking;
      this.syncStatus(state);
    }
    this.updateSession(state, {}, true);
    void this.persistSessions().catch((error: unknown) => console.error("Failed to persist sessions", error));
    return wasWorking && steer ? "steer" : "prompt";
  }

  private async runUserShell(state: SessionState, command: string, excluded: boolean): Promise<MessageDelivery> {
    await this.ensureProcess(state);
    if (state.userShell) throw new Error("셸 명령이 이미 실행 중입니다. 먼저 멈추세요.");
    state.shellRuns += 1;
    const rowId = `${state.session.id}:ui:shell-${Date.now().toString(36)}-${state.shellRuns}`;
    const startedAt = Date.now();
    const row: ToolActivity = {
      ...toolRow(new TranscriptRows(state.session.id), rowId, "bash", { command }, command.slice(0, 120), startedAt),
      status: "running",
      stoppable: true,
      userShell: excluded ? { excludedFromContext: true } : {},
    };
    state.userShell = rowId;
    this.emitRows(state, state.rows.put(row));
    const finish = (change: (tool: ToolActivity) => ToolActivity): void => {
      if (state.userShell === rowId) state.userShell = undefined;
      this.emitRows(
        state,
        state.rows.updateTool(rowId, (tool) => {
          const { stoppable: _stoppable, ...rest } = change(tool);
          return { ...rest, durationMs: Date.now() - startedAt };
        }),
      );
    };
    void this.rpc<Record<string, unknown>>(
      state,
      { type: "bash", command, ...(excluded ? { excludeFromContext: true } : {}) },
      0,
    ).then(
      (result) => {
        const exitCode = typeof result.exitCode === "number" ? result.exitCode : undefined;
        const output = string(result.output);
        finish((tool) => ({
          ...tool,
          status: result.cancelled === true ? "cancelled" : exitCode !== undefined && exitCode !== 0 ? "failed" : "completed",
          ...(output ? { output: bounded(output) } : {}),
        }));
      },
      (error: unknown) => {
        finish((tool) => ({
          ...tool,
          status: "failed",
          output: error instanceof Error ? error.message : String(error),
        }));
      },
    );
    return "prompt";
  }

  async stopSessionTerminals(sessionId: string): Promise<void> {
    await this.acpController(sessionId)?.stopSessionTerminals(sessionId);
  }

  async stopSessionProcess(sessionId: string): Promise<boolean> {
    return (await this.acpController(sessionId)?.stopReader(sessionId)) ?? false;
  }

  async cancelRun(sessionId: string): Promise<void> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).cancelRun(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state || !state.running) return;
    await abortNativeSession(sessionId);
  }

  async resolveToolCall(toolId: string, decision: ToolDecision, origin?: ToolDecisionOrigin): Promise<void> {
    const acpOwner = this.acp?.sessionOfTool(toolId)
      ? this.acp
      : this.gjcAcp?.sessionOfTool(toolId)
        ? this.gjcAcp
        : undefined;
    if (acpOwner) {
      const info = acpOwner.toolDecisionInfo(toolId, decision);
      if (info.requiresConfirmation && !(origin === "remote" && info.once))
        await this.authorize("이 도구 실행을 허용할까요?", info.name);
      return acpOwner.resolveToolCall(toolId, decision);
    }
    let pending: PendingApproval | undefined;
    let state: SessionState | undefined;
    for (const candidate of this.sessions.values()) {
      const found = candidate.pendingApprovals.get(toolId);
      if (found) {
        pending = found;
        state = candidate;
        break;
      }
    }
    if (!pending || !state) throw new Error(`No pending permission for tool call ${toolId}`);
    const choice = pending.choices.find((entry) => entry.option.optionId === decision.optionId);
    if (!choice) throw new Error(`Unknown permission option ${decision.optionId}`);
    const allows = choice.option.kind.startsWith("allow");
    const singleUse = choice.label === "Approve" || choice.label === "Approve Once";
    const gate = toolAllowConfirmation(choice.option, decision, pending.toolName, singleUse ? origin : undefined);
    if (gate.requiresConfirmation) {
      await this.authorize("이 도구 실행을 허용할까요?", gate.detail);
      if (state.pendingApprovals.get(toolId) !== pending)
        throw new Error(`No pending permission for tool call ${toolId}`);
    }
    let ruleFailure: unknown;
    if (decision.rule) {
      try {
        const prefix = normalizeRulePrefix(decision.rule.prefix);
        if (pending.toolName !== "bash" || pending.command === undefined) throw new Error("Command rules apply to bash calls only");
        if (!prefix) throw new Error("Command rule prefix is invalid");
        await this.commandRules.add(state.session.workspace, prefix, allows ? "allow" : "reject");
      } catch (error) {
        ruleFailure = error;
      }
    }
    state.pendingApprovals.delete(toolId);
    const response: NativeExtensionResponse =
      pending.method === "confirm"
        ? { kind: "confirmed", confirmed: allows }
        : { kind: "value", value: choice.label };
    await respondNativeExtension(pending.sessionId, pending.requestId, response);
    this.emitRows(
      state,
      state.rows.updateTool(pending.rowId, (tool) => {
        const { permissionOptions: _removed, ...rest } = tool;
        return { ...rest, status: allows ? "approved" : "denied" };
      }),
    );
    if (!allows && decision.comment)
      await this.rpc(state, {
        type: "steer",
        message: `[${pending.toolName} 거절 사유] ${decision.comment}`,
      }).catch(() => undefined);
    const allowance = sessionAllowanceOf(choice.option, pending.toolName);
    if (allowance && !state.allowances.some((entry) => entry.id === allowance.id)) {
      state.allowances.push(allowance);
      this.updateSession(state, { sessionAllowances: [...state.allowances] });
    }
    this.syncStatus(state);
    if (ruleFailure) throw ruleFailure;
  }

  async answerQuestion(
    sessionId: string,
    gateId: string,
    submission: QuestionSubmission,
  ): Promise<void> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).answerQuestion(sessionId, gateId, submission);
    const entry = this.questions.get(gateId);
    const state = this.sessions.get(sessionId);
    if (!entry || !state || entry.pending.sessionId !== sessionId)
      throw new Error("This question is no longer waiting for an answer");
    const current = state.rows.get(gateId);
    if (current?.kind !== "question") throw new Error("This question is no longer waiting for an answer");
    const answer = this.cardAnswer(entry.card.shape, submission);
    if ("error" in answer) {
      this.emitRows(
        state,
        state.rows.put({ ...current, status: "rejected", answerable: true, error: answer.error }),
      );
      return;
    }
    entry.card.answered = true;
    entry.card.value = answer.value;
    this.questions.delete(gateId);
    state.pendingQuestions.delete(gateId);
    this.emitRows(
      state,
      state.rows.put({ ...current, status: "answered", answerable: false, answerSummary: answer.summary }),
    );
    const pending = entry.pending;
    if (pending.cards.some((card) => !card.answered)) {
      this.syncStatus(state);
      return;
    }
    state.pendingQuestionRequests.delete(pending.requestId);
    for (const card of pending.cards) {
      this.questions.delete(card.id);
      state.pendingQuestions.delete(card.id);
    }
    const response = this.dialogResponse(pending);
    await respondNativeExtension(
      sessionId,
      pending.requestId,
      pending.method === "form" || pending.method === "ask"
        ? { kind: "payload", payload: response }
        : pending.method === "confirm"
          ? { kind: "confirmed", confirmed: response.confirmed === true }
          : { kind: "value", value: String(response.value ?? "") },
    );
    this.syncStatus(state);
  }

  private cardAnswer(
    shape: QuestionShape,
    submission: QuestionSubmission,
  ): { value: unknown; summary: string } | { error: string } {
    const custom = submission.custom?.trim();
    const selected = submission.selected;
    const summary = custom || selected.join(", ");
    switch (shape.kind) {
      case "form": {
        const value = formValue(shape.field, selected, custom);
        return "error" in value ? value : { value: value.value, summary };
      }
      case "ask": {
        const chosen = custom ? [] : selected.filter((label) => shape.labels.includes(label));
        if (!custom && chosen.length === 0) return { error: "하나를 골라 주세요" };
        return {
          value: {
            id: shape.id,
            selectedOptions: shape.multi ? chosen : chosen.slice(0, 1),
            ...(custom ? { customInput: custom } : {}),
          },
          summary,
        };
      }
      case "select": {
        const value = custom || selected[0];
        return value ? { value, summary } : { error: "하나를 골라 주세요" };
      }
      case "confirm": {
        if (selected[0] === YES) return { value: true, summary: YES };
        if (selected[0] === NO) return { value: false, summary: NO };
        return { error: "예 또는 아니요를 골라 주세요" };
      }
      case "input": {
        const value = custom || selected[0]?.trim();
        return value ? { value, summary } : { error: "답을 입력해 주세요" };
      }
    }
  }

  private dialogResponse(pending: PendingQuestion): Record<string, unknown> {
    const answers = pending.cards.map((card) => card.value);
    switch (pending.method) {
      case "form": {
        const data: Record<string, unknown> = {};
        pending.cards.forEach((card, index) => {
          if (card.shape.kind === "form") data[card.shape.field.name] = answers[index];
        });
        return { data };
      }
      case "ask":
        return { answers };
      case "confirm":
        return { confirmed: answers[0] === true };
      default:
        return { value: String(answers[0] ?? "") };
    }
  }

  async listPendingQuestions(sessionId: string): Promise<QuestionActivity[]> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).listPendingQuestions(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state) return [];
    return state.rows
      .items()
      .filter(
        (item): item is QuestionActivity =>
          item.kind === "question" &&
          item.answerable &&
          (item.status === "pending" || item.status === "rejected"),
      );
  }

  async markSessionRead(sessionId: string): Promise<void> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).markSessionRead(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state || !state.session.unread) return;
    this.updateSession(state, { unread: false });
  }

  async getDiff(sessionId: string, options?: { scope: DiffScope }): Promise<DiffSnapshot> {
    const scope = diffScopeOf(options);
    if (scope === "turn") return this.turnBaselines.diff(sessionId);
    if (this.isAcp(sessionId)) return { ...(await (await this.ensureAcpFor(sessionId)).getDiff(sessionId)), turn: this.turnBaselines.state(sessionId) };
    const state = this.sessions.get(sessionId);
    const workspace = state?.session.workspace ?? "";
    if (!workspace) {
      return {
        sessionId,
        workspace,
        files: [],
        refreshedAt: new Date().toISOString(),
        error: "세션 작업 폴더를 찾을 수 없습니다.",
      };
    }
    const turn = this.turnBaselines.state(sessionId);
    try {
      return { ...(await nativeGitDiff(sessionId, workspace)), turn };
    } catch (error) {
      return {
        sessionId,
        workspace,
        files: [],
        refreshedAt: new Date().toISOString(),
        error: parseNativeError(error).message,
        turn,
      };
    }
  }

  async readArtifact(sessionId: string, artifactId: string): Promise<ArtifactContent> {
    if (!/^[A-Za-z0-9._-]+$/u.test(artifactId)) throw new Error("Invalid artifact id");
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).readArtifact(sessionId, artifactId);
    const state = this.sessions.get(sessionId);
    if (!state) throw new Error(`Unknown session: ${sessionId}`);
    if (!state.running && !state.historyLoaded && state.rows.size === 0 && state.sessionFile) {
      await this.loadColdTranscript(state);
      this.touchColdTranscript(state);
    }
    const items = state.rows.items();
    const synthetic = resolveTranscriptBodyArtifact(sessionId, artifactId, items);
    if (synthetic) return synthetic;
    const item = items.find(
      (candidate): candidate is ToolActivity =>
        candidate.kind === "tool" &&
        (candidate.inputArtifactId === artifactId || candidate.outputArtifactId === artifactId),
    );
    if (!item) throw new Error(`Artifact not found: ${artifactId}`);
    const text =
      item.outputArtifactId === artifactId
        ? item.output ?? ""
        : item.inputArtifactId === artifactId
          ? item.command ?? ""
          : item.output ?? item.command ?? "";
    return {
      artifactId,
      text,
      complete: true,
      totalBytes: new TextEncoder().encode(text).length,
    };
  }

  async previewFile(sessionId: string, filePath: string): Promise<GeneratedFilePreview> {
    const workspace = this.sessionWorkspace(sessionId);
    try {
      return await nativePreviewFile(workspace, filePath);
    } catch (error) {
      throw parseNativeError(error);
    }
  }

  async listWorkspaceFiles(sessionId: string): Promise<WorkspaceFileIndex> {
    const workspace = this.sessionWorkspace(sessionId);
    try {
      return await nativeWorkspaceFiles(workspace);
    } catch (error) {
      throw parseNativeError(error);
    }
  }

  async attachWorkspaceFiles(sessionId: string, paths: string[]): Promise<FileAttachment[]> {
    return nativeAttachWorkspaceFiles(this.sessionWorkspace(sessionId), paths);
  }

  async getGoal(sessionId: string): Promise<GoalSnapshot> {
    if (this.isAcp(sessionId)) return (await this.ensureAcpFor(sessionId)).getGoal(sessionId);
    const state = this.sessions.get(sessionId);
    if (!state || !state.running) return state?.goal ?? NO_GOAL;
    const data = await this.rpc<Record<string, unknown>>(state, { type: "goal", op: "get" }, 1500).catch(() => undefined);
    if (!data) return state.goal;
    return this.goalSnapshot(state, data);
  }

  async operateGoal(sessionId: string, operation: GoalOperation): Promise<GoalSnapshot> {
    if (operation === "complete")
      throw new Error("Completing a goal is not supported by the OMP RPC runtime");
    const state = this.requireSession(sessionId);
    if (operation === "drop") await this.authorize(destructiveSlashMessage("goal-drop"), state.session.title);
    await this.ensureProcess(state);
    const data = await this.rpc<Record<string, unknown>>(state, { type: "goal", op: operation });
    return this.goalSnapshot(state, data);
  }

  async endWorkflow(sessionId: string, skill: string): Promise<GoalSnapshot> {
    const mode = endableWorkflow(skill);
    if (!mode) throw new Error("끝낼 수 없는 워크플로입니다.");
    this.requireSession(sessionId);
    throw new Error("OMP 세션에는 끝낼 GJC 워크플로 상태가 없습니다.");
  }

  private async goalCommand(state: SessionState, args: string): Promise<MessageDelivery> {
    await this.ensureProcess(state);
    const [word = "", ...rest] = args.split(/\s+/u);
    const op = word.toLowerCase();
    if (!args || op === "show") {
      const goal = this.goalSnapshot(state, await this.rpc<Record<string, unknown>>(state, { type: "goal", op: "get" }));
      this.addNotice(state, "goal", goal.enabled ? `${goal.objective} (${goal.mode})` : "진행 중인 목표가 없습니다", "neutral");
      return "prompt";
    }
    if (op === "pause" || op === "resume" || op === "drop") {
      this.goalSnapshot(state, await this.rpc<Record<string, unknown>>(state, { type: "goal", op }));
      return "prompt";
    }
    if (op === "budget") return { kind: "not_executed", detail: "omp RPC는 목표의 토큰 예산을 바꾸지 않습니다" };
    const objective = op === "set" ? rest.join(" ").trim() : args;
    if (!objective) throw new Error("목표를 적어 주세요: /goal <목표>");
    this.goalSnapshot(state, await this.rpc<Record<string, unknown>>(state, { type: "goal", op: "create", objective }, 0));
    return "prompt";
  }

  private goalSnapshot(state: SessionState, data: unknown): GoalSnapshot {
    const goal = record(record(data).goal);
    const objective = string(goal.objective);
    const status = string(goal.status);
    let snapshot: GoalSnapshot = NO_GOAL;
    if (objective && status && status !== "dropped") {
      const tasks = todoPhases(state.state.todoPhases).flatMap((phase) => phase.tasks);
      snapshot = {
        enabled: true,
        mode: status === "paused" ? "paused" : status === "active" ? "active" : "complete",
        objective,
        completed: tasks.filter((task) => task.status === "completed" || task.status === "done").length,
        total: tasks.length,
        ...(tasks.length > 0 ? { tasks } : {}),
        operations: GOAL_OPERATIONS,
      };
    }
    state.goal = snapshot;
    return snapshot;
  }

  async listSubagents(sessionId: string): Promise<SubagentSnapshot[]> {
    const state = this.requireSession(sessionId);
    if (state.running) {
      const data = await this.rpc<Record<string, unknown>>(state, { type: "get_subagents" }, 1500).catch(() => undefined);
      if (data && Array.isArray(data.subagents)) {
        const running = new Set<string>();
        for (const entry of data.subagents.map(record)) {
          const id = string(entry.id);
          if (!id) continue;
          running.add(id);
          const previous = state.subagents.get(id) ?? {};
          if (!previous.ended) state.subagents.set(id, { ...previous, ...entry });
        }
        const settledBefore = Date.now() - 5000;
        for (const [id, entry] of state.subagents) {
          const seenAt = typeof entry.seenAt === "number" ? entry.seenAt : 0;
          if (!running.has(id) && !entry.ended && seenAt < settledBefore) state.subagents.set(id, { ...entry, ended: "completed" });
        }
        this.syncSessionFromState(state);
      }
    }
    this.scheduleSubagentCheck(state);
    return [...state.subagents.entries()].map(([id, entry]) => subagentSnapshot(sessionId, id, entry));
  }

  private scheduleSubagentCheck(state: SessionState): void {
    const live = this.shownSubagents(state).some(isLiveSubagent);
    if (!live) {
      if (state.subagentTimer) clearTimeout(state.subagentTimer);
      state.subagentTimer = undefined;
      return;
    }
    if (state.subagentTimer) return;
    state.subagentTimer = setTimeout(() => {
      state.subagentTimer = undefined;
      if (!state.running || this.sessions.get(state.session.id) !== state) return;
      void this.listSubagents(state.session.id).catch(() => undefined);
    }, SUBAGENT_CHECK_MS);
    state.subagentTimer.unref?.();
  }

  async refreshRuntimeState(sessionId: string): Promise<EffectiveRuntimeState> {
    throw new Error(`GJC's runtime state is not supported by the OMP RPC runtime (${sessionId})`);
  }

  async reconnect(): Promise<BackendConnection> {
    const live = [...this.sessions.values()].filter((state) => state.running || state.starting !== undefined);
    const failed: string[] = [];
    await Promise.all(
      live.map(async (state) => {
        try {
          await this.restartForSettings(state);
        } catch (error) {
          failed.push(state.session.title);
          this.restartFailed(state, error);
        }
      }),
    );
    if (failed.length > 0)
      throw new Error(`바뀐 설정을 적용하려고 omp를 다시 시작하지 못한 세션이 있습니다: ${failed.join(", ")}`);
    return this.getConnection();
  }

  private async restartForSettings(state: SessionState): Promise<void> {
    if (this.suspendBlocked(state)) {
      state.restartPending = true;
      if (!state.working) this.scheduleSuspend(state);
      return;
    }
    await this.restartProcess(state);
  }

  private async restartProcess(state: SessionState): Promise<void> {
    state.restartPending = false;
    this.clearSuspend(state);
    if (!state.running || state.suspending || this.sessions.get(state.session.id) !== state) return;
    state.suspending = true;
    try {
      await stopNativeSession(state.session.id);
    } catch (error) {
      state.suspending = false;
      this.releaseExitWaiters(state.session.id);
      throw error;
    }
    await this.ensureProcess(state);
  }

  private restartFailed(state: SessionState, error: unknown): void {
    const reason = error instanceof Error ? error.message : String(error);
    this.addNotice(
      state,
      "바뀐 설정으로 omp를 다시 시작하지 못했습니다",
      `${bounded(reason)} · 다음 메시지를 보낼 때 다시 시작합니다.`,
      "warning",
    );
  }

  async getGitStatus(sessionId: string): Promise<GitStatusSnapshot> {
    const workspace = this.sessionWorkspace(sessionId);
    try {
      return await nativeGitStatus(workspace);
    } catch (error) {
      throw parseNativeError(error);
    }
  }

  async stageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    const workspace = this.sessionWorkspace(sessionId);
    try {
      return await nativeGitStage(workspace, paths);
    } catch (error) {
      throw parseNativeError(error);
    }
  }

  async unstageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    const workspace = this.sessionWorkspace(sessionId);
    try {
      return await nativeGitUnstage(workspace, paths);
    } catch (error) {
      throw parseNativeError(error);
    }
  }

  async commitChanges(sessionId: string, message: string): Promise<GitStatusSnapshot> {
    const workspace = this.sessionWorkspace(sessionId);
    if (typeof message !== "string" || !message.trim()) throw new Error("Commit message is required");
    await this.authorize("스테이징된 변경을 커밋할까요?", message);
    try {
      return await nativeGitCommit(workspace, message);
    } catch (error) {
      throw parseNativeError(error);
    }
  }

  async pushChanges(sessionId: string): Promise<GitStatusSnapshot> {
    const workspace = this.sessionWorkspace(sessionId);
    const git = await nativeGitStatus(workspace).then(
      (status) => status,
      () => undefined,
    );
    const target = git?.branch ? pushDestination(git) : undefined;
    await this.authorize(
      "커밋을 push할까요?",
      target?.firstPush ? `${target.destination}에 push하고 upstream으로 연결합니다` : git?.upstream,
    );
    try {
      return await nativeGitPush(workspace);
    } catch (error) {
      throw parseNativeError(error);
    }
  }

  private pullRequestWorkspace(sessionId: string): string {
    if (!this.sessionWorktree(sessionId)?.managed) throw new Error("Pull requests require a managed Themis worktree");
    return this.sessionWorkspace(sessionId);
  }

  async findPullRequest(sessionId: string): Promise<PullRequestQuery<PullRequestStatus>> {
    const workspace = this.pullRequestWorkspace(sessionId);
    try {
      return (await nativePrFind(workspace)) as PullRequestQuery<PullRequestStatus>;
    } catch (error) {
      throw parseNativeError(error);
    }
  }

  async createPullRequest(
    sessionId: string,
    input: PullRequestInput,
  ): Promise<PullRequestQuery<GithubPullSummary>> {
    const workspace = this.pullRequestWorkspace(sessionId);
    const checked = checkedPullRequestInput(input);
    const found = await this.findPullRequest(sessionId);
    if (found.state !== "ok") return found;
    const { target, pull, pushed } = found.value;
    if (pull) return { state: "ok", value: pull };
    if (!pushed) return { state: "not-pushed", branch: target.branch };
    await this.authorize(
      "Pull request를 만들까요?",
      [
        target.repo,
        `${target.base} \u2190 ${target.head}`,
        ...(target.fork ? ["포크의 상위 저장소에 올립니다"] : []),
        "",
        checked.title,
      ].join("\n"),
    );
    try {
      return (await nativePrCreate(
        workspace,
        checked.title,
        checked.body,
        target,
      )) as PullRequestQuery<GithubPullSummary>;
    } catch (error) {
      throw parseNativeError(error);
    }
  }

  async askSideQuestion(sessionId: string, question: string): Promise<string> {
    const state = this.requireSession(sessionId);
    await this.ensureProcess(state);
    return this.sideQuestion(state, question);
  }

  async suggestNextInput(sessionId: string): Promise<string | null> {
    const state = this.sessions.get(sessionId);
    if (!state || !state.running || state.working) return null;
    const disabled = this.options.preferences
      ? (await this.options.preferences().catch(() => undefined))?.agents.omp?.promptSuggestions === false
      : false;
    if (disabled) return null;
    try {
      return parsePromptSuggestion(await this.sideQuestion(state, PROMPT_SUGGESTION_REQUEST));
    } catch {
      return null;
    }
  }

  private async sideQuestion(state: SessionState, question: string): Promise<string> {
    const data = await this.rpc<Record<string, unknown>>(state, { type: "btw", question });
    const started = record(data.record);
    const id = string(started.id);
    if (!id) throw new Error("omp did not start the side question");
    const first = sideTurn(started);
    if (first.status === "complete") return first.answer;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.sideQuestions.delete(id);
        if (state.running) void this.rpc(state, { type: "btw_cancel", recordId: id }).catch(() => undefined);
        reject(new Error("The side question took too long"));
      }, SIDE_QUESTION_TIMEOUT_MS);
      this.sideQuestions.set(id, { resolve, reject, timer });
    });
  }

  private clearRecap(state: SessionState): void {
    if (!state.recapTimer) return;
    clearTimeout(state.recapTimer);
    state.recapTimer = undefined;
  }

  private dismissRecap(state: SessionState): void {
    this.clearRecap(state);
    state.recapEpoch += 1;
    const rowId = state.recapRow;
    state.recapRow = undefined;
    if (!rowId || !state.rows.get(rowId)) return;
    state.rows.retain((item) => item.id !== rowId);
    trackActiveRowId(state.activeRowIds, rowId, false);
    state.version += 1;
    this.emit(withTranscriptRevision({ type: "transcript.removed", sessionId: state.session.id, itemId: rowId }, `v${state.version}`));
  }

  private scheduleRecap(state: SessionState): void {
    this.clearRecap(state);
    const epoch = state.recapEpoch;
    const timer = setTimeout(() => {
      state.recapTimer = undefined;
      if (
        !state.running ||
        this.sessions.get(state.session.id) !== state ||
        state.recapEpoch !== epoch ||
        state.working ||
        state.queue.steering.length > 0 ||
        state.queue.followUp.length > 0
      )
        return;
      void this.sideQuestion(state, RECAP_PROMPT)
        .then((answer) => {
          if (
            this.sessions.get(state.session.id) !== state ||
            state.recapEpoch !== epoch ||
            state.working ||
            !state.running
          )
            return;
          const recap = answer.replace(/^```[\w-]*\n?/u, "").replace(/\n?```$/u, "").trim().slice(0, 4000);
          if (recap) state.recapRow = this.addNotice(state, "", recap, "neutral", { hideTitle: true });
        })
        .catch(() => undefined);
    }, this.options.recapIdleMs ?? RECAP_IDLE_MS);
    timer.unref?.();
    state.recapTimer = timer;
  }

  private requireSession(sessionId: string): SessionState {
    const state = this.sessions.get(sessionId);
    if (!state) {
      const kind = this.acpKind(sessionId);
      if (kind === "gjc") throw new Error("GJC 채팅에서는 지원하지 않는 기능입니다.");
      if (kind === "antigravity") throw new Error("Antigravity 채팅에서는 지원하지 않는 기능입니다.");
      throw new Error(`Unknown session: ${sessionId}`);
    }
    return state;
  }

  private updateSession(
    state: SessionState,
    change: Partial<AgentSession>,
    touch = false,
  ): void {
    let changed = touch;
    if (!changed) {
      for (const key of Object.keys(change) as (keyof AgentSession)[]) {
        if (!sessionValueEqual(state.session[key], change[key])) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) return;
    const now = touch ? Date.now() : 0;
    const next: AgentSession = {
      ...state.session,
      ...change,
      updatedAt: touch ? clockLabel(now) : state.session.updatedAt,
      updatedAtMs: touch ? now : state.session.updatedAtMs,
      runRevision: (state.session.runRevision ?? 0) + 1,
    };
    state.session = next;
    this.emit({ type: "session.updated", session: next });
  }

  private syncStatus(state: SessionState): void {
    const waiting = state.pendingApprovals.size > 0 || state.pendingQuestions.size > 0;
    const status = waiting ? "waiting" : state.working ? "running" : "idle";
    const now = Date.now();
    const liveStatus = { ...state.session.liveStatus };
    if (state.working) liveStatus.turnStartedAtMs = liveStatus.turnStartedAtMs ?? now;
    else {
      delete liveStatus.turnStartedAtMs;
      delete liveStatus.activity;
    }
    this.updateSession(state, {
      status,
      liveStatus: Object.keys(liveStatus).length > 0 ? liveStatus : undefined,
    });
  }

  private async ensureProcess(state: SessionState): Promise<void> {
    this.clearSuspend(state);
    if (state.running && !state.suspending) return;
    if (state.starting) return state.starting;
    const starting = this.startProcess(state).finally(() => {
      if (state.starting === starting) state.starting = undefined;
      if (state.restartPending) this.scheduleSuspend(state);
    });
    state.starting = starting;
    return starting;
  }

  private clearSuspend(state: SessionState): void {
    if (!state.suspendTimer) return;
    clearTimeout(state.suspendTimer);
    state.suspendTimer = undefined;
  }

  private suspendBlocked(state: SessionState): boolean {
    return (
      state.working ||
      state.compacting ||
      state.retry !== undefined ||
      state.starting !== undefined ||
      state.recapTimer !== undefined ||
      state.userShell !== undefined ||
      state.readingOutput > 0 ||
      state.queue.steering.length > 0 ||
      state.queue.followUp.length > 0 ||
      state.pendingApprovals.size > 0 ||
      state.pendingQuestions.size > 0 ||
      (state.jobs?.length ?? 0) > 0 ||
      this.shownSubagents(state).some(isLiveSubagent) ||
      this.sideQuestions.size > 0
    );
  }

  private scheduleSuspend(state: SessionState): void {
    this.clearSuspend(state);
    if (!state.running) return;
    const timer = setTimeout(() => {
      state.suspendTimer = undefined;
      if (!state.running || state.suspending || this.sessions.get(state.session.id) !== state) return;
      if (this.suspendBlocked(state)) {
        if (!state.working) this.scheduleSuspend(state);
        return;
      }
      if (state.restartPending) {
        void this.restartProcess(state).catch((error: unknown) => this.restartFailed(state, error));
        return;
      }
      state.suspending = true;
      void stopNativeSession(state.session.id).catch(() => {
        state.suspending = false;
        this.releaseExitWaiters(state.session.id);
      });
    }, state.restartPending ? SETTINGS_RESTART_POLL_MS : (this.options.idleSuspendMs ?? IDLE_SUSPEND_MS));
    timer.unref?.();
    state.suspendTimer = timer;
  }

  private async startProcess(state: SessionState): Promise<void> {
    if (state.suspending) await this.waitForExit(state);
    if (!state.sessionFile) await this.refreshStoredSessionFile(state);
    state.rows.beginProcess();
    const native = await this.launchOmp(
      state.session.workspace,
      state.sessionFile ?? null,
      state.session.id,
      state.launch,
      state.modelPreset,
      false,
      state.delegationAccess === "read" ? state.session.workspace : undefined,
    );
    state.running = true;
    if (native.model && !state.session.model) {
      this.updateSession(state, { model: native.model, modelDisplay: native.model });
    }
    await this.configureProcess(state);
    await this.refreshState(state).catch(() => undefined);
    if (state.sessionFile && !state.historyLoaded) await this.loadHistoryMessages(state);
    void this.loadModels(state).catch(() => undefined);
    this.scheduleSuspend(state);
  }

  private releaseExitWaiters(sessionId: string): void {
    const waiters = this.exitWaiters.get(sessionId);
    this.exitWaiters.delete(sessionId);
    for (const resolve of waiters ?? []) resolve();
  }

  private waitForExit(state: SessionState): Promise<void> {
    return new Promise<void>((resolve) => {
      const waiters = this.exitWaiters.get(state.session.id) ?? [];
      waiters.push(resolve);
      this.exitWaiters.set(state.session.id, waiters);
    });
  }

  private async refreshStoredSessionFile(state: SessionState): Promise<void> {
    const raw = await nativeStoreRead(SESSION_STORE);
    const stored = parseStoredSessions(raw).find((entry) => entry.id === state.session.id);
    if (stored?.sessionFile) state.sessionFile = stored.sessionFile;
    if (stored?.ompSessionId) state.ompSessionId = stored.ompSessionId;
  }

  private async configureProcess(state: SessionState): Promise<void> {
    const frames: NativeRpcFrame[] = [
      { type: "negotiate_protocol", protocolVersion: 2 },
      { type: "set_event_filter", events: null, messageUpdates: "delta" },
      { type: "set_ask_dialog", enabled: true },
      { type: "set_session_name", name: state.session.title },
      { type: "set_subagent_subscription", level: "progress" },
    ];
    await Promise.all(frames.map((frame) => writeNativeFrame(state.session.id, frame).catch(() => undefined)));
  }

  private async rpc<T = Record<string, unknown>>(
    state: SessionState,
    frame: NativeRpcFrame,
    timeoutMs = 15_000,
  ): Promise<T> {
    const response = await callNativeRpc<Record<string, unknown>>(
      state.session.id,
      frame,
      timeoutMs > 0 ? timeoutMs : 0,
    );
    if (response.success === false) {
      const error = typeof response.error === "string" ? response.error : record(response.error);
      const message =
        typeof error === "string"
          ? error
          : string(error.message, error.code) ?? `OMP RPC ${frame.type} failed`;
      throw new Error(message);
    }
    const data = response.data;
    return (data === undefined || data === null ? {} : data) as T;
  }

  private async refreshState(state: SessionState): Promise<void> {
    const data = await this.rpc<Record<string, unknown>>(state, { type: "get_state" }, 5000);
    state.state = data;
    const messageCount = finiteNumber(data.messageCount);
    if (messageCount !== undefined) state.messageCount = Math.max(0, Math.floor(messageCount));
    const file = string(data.sessionFile);
    const ompSessionId = string(data.sessionId);
    let persisted = false;
    if (file && file !== state.sessionFile) {
      state.sessionFile = file;
      persisted = true;
    }
    if (ompSessionId && ompSessionId !== state.ompSessionId) {
      state.ompSessionId = ompSessionId;
      persisted = true;
    }
    const queued = record(data.queuedMessages);
    if (Array.isArray(queued.steering) || Array.isArray(queued.followUp)) {
      state.queue = {
        steering: Array.isArray(queued.steering) ? queued.steering.filter((entry): entry is string => typeof entry === "string") : [],
        followUp: Array.isArray(queued.followUp) ? queued.followUp.filter((entry): entry is string => typeof entry === "string") : [],
      };
    }
    this.syncSessionFromState(state);
    this.emitConfigs(state);
    if (persisted) void this.persistSessions().catch((error: unknown) => console.error("Failed to persist sessions", error));
    this.watchJobs(state);
  }

  private watchJobs(state: SessionState): void {
    if (!state.running || state.jobsTimer) return;
    const running = state.jobs?.length ?? 0;
    if (state.state.hasPendingAsyncWork !== true && running === 0) return;
    state.jobsTimer = setTimeout(() => {
      state.jobsTimer = undefined;
      if (!state.running || !this.sessions.has(state.session.id)) return;
      if (state.working) {
        this.watchJobs(state);
        return;
      }
      void this.readJobs(state)
        .catch(() => undefined)
        .then(() => {
          if ((state.jobs?.length ?? 0) > 0) this.watchJobs(state);
        });
    }, running > 0 ? JOBS_POLL_MS : JOBS_FIRST_READ_MS);
    state.jobsTimer.unref?.();
  }

  private async readJobs(state: SessionState): Promise<void> {
    const collector = this.addOutputCollector(state);
    state.readingOutput += 1;
    try {
      await writeNativeFrame(state.session.id, { type: "prompt", message: "/jobs" }).catch(() => undefined);
      await this.waitForOutput(collector, JOBS_READ_TIMEOUT_MS);
    } finally {
      this.removeOutputCollector(state, collector);
      state.readingOutput -= 1;
    }
    if (!state.running || !this.sessions.has(state.session.id)) return;
    const parsed = collector.text === undefined ? undefined : parseJobsReport(stripTerminalControls(collector.text));
    if (!parsed) return;
    const previous = new Map((state.jobs ?? []).map((job) => [job.id, job]));
    const jobs = parsed
      .filter((job) => job.status === "running")
      .map((job) => {
        const known = previous.get(job.id)?.startedAtMs;
        return known !== undefined ? { ...job, startedAtMs: known } : job;
      });
    if (sessionValueEqual(jobs, state.jobs ?? [])) return;
    state.jobs = jobs;
    this.syncSessionFromState(state);
  }

  private syncSessionFromState(state: SessionState): void {
    const data = state.state;
    const model = record(data.model);
    const provider = string(model.provider);
    const id = string(model.id);
    const currentModel = provider && id ? `${provider}/${id}` : undefined;
    const thinking = string(data.configuredThinkingLevel, data.thinkingLevel);
    const usage = record(data.contextUsage);
    const todo = todoPhases(data.todoPhases);
    const queued = queuedMessages(state.queue);
    const subagents = this.shownSubagents(state);
    const jobs = state.jobs ?? [];
    const percent = finiteNumber(usage.percent);
    const liveStatus = {
      ...(state.session.liveStatus?.turnStartedAtMs !== undefined
        ? { turnStartedAtMs: state.session.liveStatus.turnStartedAtMs }
        : {}),
      ...(state.session.liveStatus?.activity ? { activity: state.session.liveStatus.activity } : {}),
      ...(todo.length > 0 ? { todo } : {}),
      ...(percent !== undefined ? { contextPercent: percent } : {}),
      ...(finiteNumber(usage.tokens) !== undefined ? { contextTokens: finiteNumber(usage.tokens)! } : {}),
      ...(finiteNumber(usage.contextWindow) !== undefined && finiteNumber(usage.contextWindow)! > 0
        ? { contextWindow: finiteNumber(usage.contextWindow)! }
        : {}),
      ...(queued.length > 0 ? { queued } : {}),
      ...(subagents.length > 0 ? { subagents } : {}),
      ...(jobs.length > 0 ? { jobs } : {}),
      modes: runtimeModes(data, state.autoRetry),
    };
    this.updateSession(state, {
      ...(currentModel ? { model: currentModel } : {}),
      ...(currentModel ? { modelDisplay: string(model.name) ?? id ?? currentModel } : {}),
      ...(thinking ? { thinking } : {}),
      ...(percent !== undefined ? { usagePercent: Math.round(percent) } : {}),
      sessionAllowances: state.allowances.length > 0 ? [...state.allowances] : undefined,
      liveStatus,
      phase: state.compacting
        ? "compacting"
        : state.session.liveStatus?.turnStartedAtMs === undefined &&
            (subagents.some(isLiveSubagent) || jobs.length > 0)
          ? "background"
          : undefined,
      retry: state.retry,
    });
  }

  private shownSubagents(state: SessionState): SubagentSnapshot[] {
    const turnStarted = state.session.liveStatus?.turnStartedAtMs;
    return [...state.subagents.entries()].flatMap(([id, entry]) => {
      const snapshot = subagentSnapshot(state.session.id, id, entry);
      if (isLiveSubagent(snapshot)) return [snapshot];
      const seenAt = typeof entry.seenAt === "number" ? entry.seenAt : undefined;
      return turnStarted !== undefined && seenAt !== undefined && seenAt >= turnStarted ? [snapshot] : [];
    });
  }

  private applyCommands(state: SessionState, value: unknown): void {
    const commands = (Array.isArray(value) ? value.map(record) : []).flatMap((command): AgentCommand[] => {
      const name = string(command.name);
      if (!name) return [];
      const hint = string(record(command.input).hint);
      return [{ name, description: string(command.description) ?? "", ...(hint ? { hint } : {}) }];
    });
    if (!commands.some((command) => command.name === "btw"))
      commands.push({ name: "btw", description: "대화에 남기지 않고 묻는 사이드 질문", hint: "<질문>" });
    if (!commands.some((command) => command.name === "!"))
      commands.push({ name: "!", description: "셸 명령 실행 (!!: 모델 컨텍스트에 넣지 않음)", hint: "<명령>" });
    if (!commands.some((command) => command.name === "goal"))
      commands.push({ name: "goal", description: "목표 모드: 목표 정하기, pause, resume, drop", hint: "[set] <목표>" });
    state.commands = commands;
    state.commandsLoaded = true;
    this.emit({ type: "session.commands", sessionId: state.session.id, commands });
  }

  private async loadModels(
    state: SessionState,
    read?: { picker: Record<string, unknown>; available?: Record<string, unknown> | undefined },
  ): Promise<void> {
    if (read) {
      const catalog: OmpModelCatalog = {
        picker: record(read.picker),
        ...(read.available === undefined ? {} : { available: record(read.available) }),
      };
      state.modelCatalog = catalog;
      this.modelCatalogToConfig(state, catalog);
      return;
    }
    if (state.modelsLoading) return state.modelsLoading;
    const loading = (async () => {
      await this.ensureProcess(state);
      const picker = await this.rpc<Record<string, unknown>>(
        state,
        { type: "get_model_picker", limit: MODEL_PICKER_ROWS },
        MODEL_PICKER_TIMEOUT_MS,
      ).catch(() => undefined);
      if (!picker) return;
      const catalog: OmpModelCatalog = { picker: record(picker) };
      state.modelCatalog = catalog;
      this.modelCatalogToConfig(state, catalog);
    })().finally(() => {
      if (state.modelsLoading === loading) state.modelsLoading = undefined;
    });
    state.modelsLoading = loading;
    return loading;
  }

  private modelCatalogToConfig(state: SessionState, catalog: OmpModelCatalog): void {
    const facts = new Map<string, Record<string, unknown>>();
    for (const model of Array.isArray(catalog.available?.models) ? catalog.available.models.map(record) : []) {
      const provider = string(model.provider);
      const id = string(model.id);
      if (provider && id) facts.set(`${provider}/${id}`, model);
    }
    const recent = typeof catalog.picker.recent === "number" ? catalog.picker.recent : 0;
    const rows = Array.isArray(catalog.picker.rows) ? catalog.picker.rows.map(record) : [];
    state.models = rows.flatMap((row, index): AgentConfigOptionValue[] => {
      const provider = string(row.provider);
      const id = string(row.id);
      if (!provider || !id) return [];
      const value = `${provider}/${id}`;
      const model = facts.get(value) ?? {};
      const cost = record(model.cost);
      const roles = (Array.isArray(row.roles) ? row.roles.map(record) : []).flatMap((role) => {
        const roleId = string(role.role);
        return roleId ? [{ role: roleId, label: string(role.label) ?? roleId }] : [];
      });
      const catalogFacts: ModelCatalogFacts = {
        provider,
        ...(roles.length > 0 ? { roles } : {}),
        ...(index < recent ? { recent: true } : {}),
        ...(finiteNumber(model.int) !== undefined ? { intelligence: finiteNumber(model.int)! } : {}),
        ...(finiteNumber(model.tps) !== undefined ? { tokensPerSecond: finiteNumber(model.tps)! } : {}),
        ...(finiteNumber(model.contextWindow) !== undefined ? { contextWindow: finiteNumber(model.contextWindow)! } : {}),
        ...(finiteNumber(cost.input) !== undefined && finiteNumber(cost.output) !== undefined
          ? { cost: { input: finiteNumber(cost.input)!, output: finiteNumber(cost.output)! } }
          : {}),
      };
      return [{ value, name: string(row.name) ?? id, group: provider, catalog: catalogFacts }];
    });
    this.emitConfigs(state);
  }

  private emitConfigs(state: SessionState): void {
    const options = this.configOptions(state);
    if (options.length > 0) this.emit({ type: "session.config", sessionId: state.session.id, options });
  }

  private configOptions(state: SessionState): AgentConfigOption[] {
    const data = state.state;
    if (!data || Object.keys(data).length === 0) return [];
    const model = record(data.model);
    const provider = string(model.provider);
    const id = string(model.id);
    const current = provider && id ? `${provider}/${id}` : "";
    const known = state.models;
    const models =
      current && !known.some((entry) => entry.value === current)
        ? [
            {
              value: current,
              name: string(model.name) ?? id ?? current,
              group: provider ?? "",
              catalog: { provider: provider ?? "" },
            },
            ...known,
          ]
        : known;
    const options: AgentConfigOption[] = [];
    const holders = new Map<string, string>();
    for (const entry of known) for (const role of entry.catalog?.roles ?? []) if (!holders.has(role.role)) holders.set(role.role, entry.name);
    const scopes = Object.entries(MODEL_ROLE_NAMES)
      .filter(([role]) => role === "default" || holders.has(role))
      .map(([role, name]) => ({
        id: role,
        name,
        enabled: role === "default",
        ...(role === "default"
          ? { current: string(model.name) ?? id ?? current }
          : holders.has(role)
            ? { current: holders.get(role)! }
            : {}),
      }));
    if (current)
      options.push({
        id: "model",
        name: "모델",
        category: "model",
        type: "select",
        currentValue: current,
        options: models,
        ...(known.length > 0 ? { scopes } : {}),
      });
    const levels = Array.isArray(data.thinkingLevels)
      ? data.thinkingLevels.filter((level): level is string => typeof level === "string")
      : [];
    const level = string(data.configuredThinkingLevel, data.thinkingLevel);
    if (levels.length > 0 && level)
      options.push({
        id: "thinking",
        name: "생각",
        category: "thought_level",
        type: "select",
        currentValue: level,
        options: levels.map((entry) => ({ value: entry, name: entry })),
      });
    return options;
  }

  private refreshStateSoon(state: SessionState): void {
    if (state.refreshTimer) return;
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = undefined;
      if (!state.running) return;
      void this.refreshState(state).catch(() => undefined);
    }, 50);
  }

  private async loadHistoryMessages(state: SessionState): Promise<void> {
    let messages: unknown[] | undefined;
    let reason = "omp가 대화 목록을 보내지 않았습니다.";
    try {
      const data = await this.rpc<Record<string, unknown>>(state, { type: "get_messages" }, HISTORY_READ_TIMEOUT_MS);
      if (Array.isArray(data.messages)) messages = data.messages;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    if (!messages) {
      let fileReason = "세션 파일이 없습니다";
      const fromFile = state.sessionFile
        ? await this.readSessionFileRows(state, state.sessionFile).catch((error: unknown) => {
            fileReason = error instanceof Error ? error.message : String(error);
            return undefined;
          })
        : undefined;
      if (fromFile) {
        state.historyLoaded = true;
        state.rows.clear();
        state.activeRowIds.length = 0;
        for (const item of fromFile) {
          state.rows.put(item);
          if (rowActivityLabel(item) !== undefined) trackActiveRowId(state.activeRowIds, item.id, true);
        }
        state.version += 1;
        this.emit(
          withTranscriptRevision(
            {
              type: "transcript.synced",
              sessionId: state.session.id,
              items: state.rows.items().map(projectTranscriptItemForDelivery),
            },
            `v${state.version}`,
          ),
        );
        return;
      }
      this.addNotice(
        state,
        "이전 대화를 불러오지 못했습니다",
        `${bounded(reason)} · 세션 파일도 읽지 못했습니다(${bounded(fileReason)}). 세션을 다시 열면 다시 읽습니다.`,
        "warning",
        { id: `${state.session.id}:ui:notice-history` },
      );
      return;
    }
    state.historyLoaded = true;
    state.rows.clear();
    state.activeRowIds.length = 0;
    messages.forEach((raw, index) => {
      const message = record(raw);
      const role = string(message.role);
      if (!role) return;
      const messageId = `history-${index}`;
      if (role === "assistant") {
        trackRowEvents(state.activeRowIds, state.rows.apply({ type: "message_end", messageId, message }));
      } else if (role === "tool" || role === "toolResult") {
        const toolCallId = string(message.toolCallId, message.callId, message.id);
        if (!toolCallId) return;
        trackRowEvents(
          state.activeRowIds,
          state.rows.apply({
            type: "message_start",
            messageId,
            message: {
              role: "toolResult",
              toolCallId,
              content: message.content,
              isError: message.isError,
              details: message.details,
            },
          }),
        );
      } else {
        trackRowEvents(state.activeRowIds, state.rows.apply({ type: "message_start", messageId, message }));
      }
    });
    state.version += 1;
    this.emit(
      withTranscriptRevision(
        {
          type: "transcript.synced",
          sessionId: state.session.id,
          items: state.rows.items().map(projectTranscriptItemForDelivery),
        },
        `v${state.version}`,
      ),
    );
  }

  private async readSessionFileRows(state: SessionState, path: string): Promise<TranscriptItem[]> {
    if (typeof nativeOmpSessionItems === "function") {
      const parsed = await nativeOmpSessionItems(path, state.session.id);
      if (Array.isArray(parsed)) return parsed;
    }
    const parser = createOmpTranscriptParser(state.session.id);
    parser.write(await nativeOmpSessionRead(path));
    return parser.items();
  }

  private touchColdTranscript(state: SessionState): void {
    const id = state.session.id;
    if (state.running || state.starting || !state.sessionFile || !state.historyLoaded) {
      this.coldTranscriptOrder.delete(id);
      return;
    }
    this.coldTranscriptOrder.delete(id);
    this.coldTranscriptOrder.add(id);
    this.pruneColdTranscripts();
  }

  private pruneColdTranscripts(): void {
    if (this.coldTranscriptOrder.size <= MAX_COLD_TRANSCRIPTS) return;
    for (const id of [...this.coldTranscriptOrder]) {
      if (this.coldTranscriptOrder.size <= MAX_COLD_TRANSCRIPTS) break;
      const candidate = this.sessions.get(id);
      if (!candidate) {
        this.coldTranscriptOrder.delete(id);
        continue;
      }
      if (
        candidate.running ||
        candidate.starting ||
        candidate.historyLoading ||
        !candidate.sessionFile ||
        candidate.pendingApprovals.size > 0 ||
        candidate.pendingQuestions.size > 0
      ) {
        continue;
      }
      candidate.rows.clear();
      candidate.activeRowIds.length = 0;
      candidate.historyLoaded = false;
      this.coldTranscriptOrder.delete(id);
    }
  }

  private async loadColdTranscript(state: SessionState): Promise<void> {
    if (state.running || state.historyLoaded || state.rows.size > 0 || !state.sessionFile) return;
    if (state.historyLoading) return state.historyLoading;
    const loading = (async () => {
      const items = await this.readSessionFileRows(state, state.sessionFile!).catch(() => undefined);
      if (!items) return;
      if (this.sessions.get(state.session.id) !== state || state.running || state.historyLoaded) return;
      state.historyLoaded = true;
      state.rows.clear();
      state.activeRowIds.length = 0;
      for (const item of items) {
        state.rows.put(item);
        if (rowActivityLabel(item) !== undefined) trackActiveRowId(state.activeRowIds, item.id, true);
      }
      state.version += 1;
      this.touchColdTranscript(state);
    })();
    state.historyLoading = loading;
    try {
      await loading;
    } finally {
      if (state.historyLoading === loading) state.historyLoading = undefined;
    }
  }

  private onNativeEvent(event: NativeEvent): void {
    if (event.kind === "frame") {
      this.onFrame(event.sessionId, event.frame);
      return;
    }
    if (event.kind === "stderr") {
      const state = this.sessions.get(event.sessionId);
      if (state) state.stderrTail = (state.stderrTail + event.text).slice(-STDERR_TAIL_CHARS);
      return;
    }
    if (event.kind !== "exited") return;
    const state = this.sessions.get(event.sessionId);
    if (!state) {
      this.releaseExitWaiters(event.sessionId);
      return;
    }
    const intentional = state.suspending === true;
    state.suspending = false;
    state.restartPending = false;
    this.clearSuspend(state);
    state.running = false;
    const stopped = state.stopping === true;
    state.stopping = false;
    if (state.jobsTimer) clearTimeout(state.jobsTimer);
    state.jobsTimer = undefined;
    if (state.refreshTimer) clearTimeout(state.refreshTimer);
    state.refreshTimer = undefined;
    if (state.subagentTimer) clearTimeout(state.subagentTimer);
    state.subagentTimer = undefined;
    const wasWorking = state.working && !stopped;
    state.working = false;
    state.compacting = false;
    state.retry = undefined;
    state.jobs = undefined;
    state.todoReminder = INITIAL_TODO_REMINDER_STATE;
    state.allowances = [];
    this.clearPendingForSession(state);
    this.emitRows(state, state.rows.cancelOpenTools());
    const expected = intentional || (event.code === 0 && !wasWorking);
    if (!expected) {
      const last = state.stderrTail.trim().split("\n").at(-1) ?? "";
      const how = event.code === null ? "signal" : `code ${event.code}`;
      this.addNotice(
        state,
        "omp가 종료되었습니다",
        [`(${how})`, bounded(last)].filter(Boolean).join(" "),
        "warning",
      );
    }
    state.stderrTail = "";
    this.clearRecap(state);
    const liveStatus = { ...state.session.liveStatus };
    delete liveStatus.turnStartedAtMs;
    delete liveStatus.activity;
    this.updateSession(state, {
      status: wasWorking ? "failed" : "idle",
      phase: undefined,
      retry: undefined,
      sessionAllowances: undefined,
      liveStatus: Object.keys(liveStatus).length > 0 ? liveStatus : undefined,
    });
    if (wasWorking) {
      this.emitSessionActivity(state, "failed");
      this.reportOmpTurn({ sessionId: event.sessionId, outcome: "exited", exitCode: event.code });
    }
    this.releaseExitWaiters(event.sessionId);
  }

  private noteActivity(state: SessionState): void {
    if (!state.working) return;
    let activity: string | undefined;
    for (let index = state.activeRowIds.length - 1; index >= 0; index -= 1) {
      const id = state.activeRowIds[index]!;
      const item = state.rows.get(id);
      const label = item ? rowActivityLabel(item) : undefined;
      if (label !== undefined) {
        activity = label;
        break;
      }
      state.activeRowIds.splice(index, 1);
    }
    if (activity === state.session.liveStatus?.activity) return;
    const liveStatus = { ...(state.session.liveStatus ?? {}) };
    if (activity) liveStatus.activity = activity;
    else delete liveStatus.activity;
    this.updateSession(state, {
      liveStatus: Object.keys(liveStatus).length > 0 ? liveStatus : undefined,
    });
  }

  private emitSessionActivity(
    state: SessionState,
    category: "completed" | "failed" | "permission",
  ): void {
    if (!state.session.unread) this.updateSession(state, { unread: true });
    this.emit({
      type: "session.activity",
      sessionId: state.session.id,
      title: state.session.title,
      unread: true,
      category,
    });
  }

  private onFrame(sessionId: string, raw: unknown): void {
    const state = this.sessions.get(sessionId);
    if (!state) {
      this.holdEarlyFrame(sessionId, raw);
      return;
    }
    const frame = record(raw);
    const type = string(frame.type);
    if (!type) return;
    if (type === "extension_ui_request") {
      this.onUiRequest(state, frame);
      return;
    }
    if (type === "ready" || type === "response") return;
    const events = state.rows.apply(frame as RpcFrame);
    this.emitRows(state, events);
    this.noteActivity(state);
    switch (type) {
      case "agent_start":
        if (!state.working) {
          state.working = true;
          state.todoReminder = INITIAL_TODO_REMINDER_STATE;
        }
        this.syncStatus(state);
        break;
      case "tool_execution_end":
        if (isTodoToolName(frame.toolName)) this.refreshStateSoon(state);
        break;
      case "turn_end":
        void this.remindStaleTodo(state, frame);
        break;
      case "prompt_result":
        this.onTurnEnd(state, frame);
        break;
      case "available_commands_update":
        this.applyCommands(state, frame.commands);
        break;
      case "model_changed":
      case "thinking_level_changed":
        this.refreshStateSoon(state);
        break;
      case "queue_update": {
        state.queue = {
          steering: Array.isArray(frame.steering) ? frame.steering.filter((entry): entry is string => typeof entry === "string") : [],
          followUp: Array.isArray(frame.followUp) ? frame.followUp.filter((entry): entry is string => typeof entry === "string") : [],
        };
        this.syncSessionFromState(state);
        break;
      }
      case "manual_compaction_start":
      case "auto_compaction_start":
        state.compacting = true;
        this.syncSessionFromState(state);
        break;
      case "manual_compaction_end":
      case "auto_compaction_end": {
        state.compacting = false;
        const message = string(frame.errorMessage);
        if (message && frame.skipped !== true && frame.aborted !== true) this.addNotice(state, "압축 실패", message, "warning");
        this.syncSessionFromState(state);
        this.refreshStateSoon(state);
        break;
      }
      case "auto_retry_start":
        state.retry = {
          attempt: typeof frame.attempt === "number" ? frame.attempt : 1,
          ...(typeof frame.maxAttempts === "number" ? { maxAttempts: frame.maxAttempts } : {}),
          retryAt: Date.now() + (typeof frame.delayMs === "number" ? frame.delayMs : 0),
          ...(typeof frame.errorMessage === "string" ? { error: frame.errorMessage } : {}),
        };
        this.syncSessionFromState(state);
        break;
      case "auto_retry_end":
        state.retry = undefined;
        this.syncSessionFromState(state);
        break;
      case "subagent_lifecycle":
        this.noteSubagent(state, record(frame.payload), true);
        break;
      case "subagent_progress":
        this.noteSubagent(state, record(frame.payload), false);
        break;
      case "command_output": {
        const text = string(frame.text);
        if (!text) return;
        if (state.outputCollectors.length > 0) {
          for (const collector of state.outputCollectors) {
            collector.text = (collector.text ?? "") + text;
            for (const waiter of collector.waiters.splice(0)) waiter();
          }
        } else if (state.readingOutput === 0 && text.trim()) {
          this.addNotice(state, "omp", stripTerminalControls(text).trimEnd(), "neutral");
        }
        break;
      }
      case "notice": {
        const level = string(frame.level);
        const message = string(frame.message);
        if ((level === "warning" || level === "error") && message) this.addNotice(state, "omp", message, "warning");
        break;
      }
      case "btw_record": {
        const entry = record(frame.record);
        const id = string(entry.id);
        const pending = id ? this.sideQuestions.get(id) : undefined;
        if (!pending || !id) return;
        const latest = sideTurn(entry);
        if (latest.status === "running") return;
        this.sideQuestions.delete(id);
        clearTimeout(pending.timer);
        if (latest.status === "complete") pending.resolve(latest.answer);
        else pending.reject(new Error(latest.error || `The side question ended: ${latest.status}`));
        break;
      }
      default:
        break;
    }
  }

  private noteSubagent(state: SessionState, payload: Record<string, unknown>, lifecycle: boolean): void {
    const id = string(payload.id, payload.subagentId, record(payload.progress).id);
    if (!id) return;
    const previous = state.subagents.get(id) ?? {};
    const status = string(payload.status);
    if (lifecycle && status === "started") state.subagents.set(id, { ...payload, seenAt: Date.now() });
    else if (lifecycle && status && ENDED_SUBAGENT.has(status)) state.subagents.set(id, { ...previous, ...payload, ended: status, seenAt: Date.now() });
    else if (!previous.ended) state.subagents.set(id, { ...previous, ...payload, seenAt: Date.now() });
    else return;
    this.syncSessionFromState(state);
    this.scheduleSubagentCheck(state);
  }

  private async remindStaleTodo(state: SessionState, frame: Record<string, unknown>): Promise<void> {
    const disabled = this.options.preferences
      ? (await this.options.preferences().catch(() => undefined))?.agents.omp?.todoReminder === false
      : false;
    if (disabled) {
      state.todoReminder = INITIAL_TODO_REMINDER_STATE;
      return;
    }
    const message = record(frame.message);
    if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error") return;
    const calls = (Array.isArray(message.content) ? message.content.map(record) : []).filter(
      (block) => block.type === "toolCall",
    );
    const { state: next, remind } = stepTodoReminder(state.todoReminder, {
      calledTools: calls.length > 0,
      wroteTodo: calls.some((block) => isTodoToolName(block.name)),
      unfinished: todoUnfinished(todoPhases(state.state.todoPhases)),
    });
    const sendable = remind && state.working;
    state.todoReminder = remind && !sendable ? reminderNotSent(next) : next;
    if (!sendable) return;
    await this.rpc(state, { type: "steer", message: TODO_REMINDER_MESSAGE }).catch(() => {
      state.todoReminder = reminderNotSent(state.todoReminder);
    });
  }

  private onTurnEnd(state: SessionState, frame: Record<string, unknown>): void {
    state.working = false;
    state.todoReminder = INITIAL_TODO_REMINDER_STATE;
    this.clearPendingForSession(state);
    this.emitRows(state, state.rows.cancelOpenTools());
    const status = string(frame.status);
    const error = record(frame.error);
    const message = string(error.message);
    if (status === "error" && message) this.addNotice(state, "작업 실패", message, "warning");
    this.syncStatus(state);
    const category =
      status === "error" ? "failed" : status === "completed" && frame.agentInvoked === true ? "completed" : undefined;
    if (category) {
      this.emitSessionActivity(state, category);
    }
    if (status === "completed" && frame.agentInvoked === true) this.scheduleRecap(state);
    this.scheduleSuspend(state);
    void this.refreshState(state).catch(() => undefined);
    const turn = ompTurnOf(frame);
    if (!turn) return;
    const answer = turn.outcome === "completed" ? onlyAnswer(state.rows.items()) : undefined;
    this.reportOmpTurn({ sessionId: state.session.id, ...turn, ...(answer ? { answer } : {}) });
  }

  onOmpTurn(listener: (result: OmpTurnResult) => void): () => void {
    this.ompTurnListeners.add(listener);
    return () => {
      this.ompTurnListeners.delete(listener);
    };
  }

  isOmpSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  ompTurnActive(sessionId: string): boolean {
    const state = this.sessions.get(sessionId);
    return state !== undefined && (state.working || state.starting !== undefined);
  }

  async stopOmpProcess(sessionId: string, timeoutMs = OMP_STOP_TIMEOUT_MS): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    if (state.starting) await state.starting.catch(() => undefined);
    if (!state.running) return;
    this.clearSuspend(state);
    state.suspending = true;
    state.stopping = true;
    const exited = this.waitForExit(state);
    try {
      await stopNativeSession(sessionId);
    } catch (error) {
      state.suspending = false;
      state.stopping = false;
      this.releaseExitWaiters(sessionId);
      throw error;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (state.running) throw new Error("omp 프로세스의 중단을 확인하지 못했습니다");
  }

  private reportOmpTurn(result: OmpTurnResult): void {
    for (const listener of [...this.ompTurnListeners]) listener(result);
  }

  private addNotice(
    state: SessionState,
    title: string,
    content: string,
    tone: NoticeActivity["tone"],
    options: { hideTitle?: boolean; id?: string } = {},
  ): string {
    const id = options.id ?? `${state.session.id}:ui:notice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.emitRows(
      state,
      state.rows.put({
        id,
        kind: "notice",
        sessionId: state.session.id,
        title,
        content,
        tone,
        createdAt: clockLabel(Date.now()),
        ...(options.hideTitle ? { hideTitle: true } : {}),
      }),
    );
    return id;
  }

  private clearPendingForSession(state: SessionState): void {
    for (const pending of state.pendingApprovals.values()) {
      this.emitRows(
        state,
        state.rows.updateTool(pending.rowId, (tool) => {
          const { permissionOptions: _removed, ...rest } = tool;
          return { ...rest, status: "cancelled" };
        }),
      );
    }
    state.pendingApprovals.clear();
    for (const pending of state.pendingQuestionRequests.values()) {
      for (const card of pending.cards) {
        this.questions.delete(card.id);
        state.pendingQuestions.delete(card.id);
        const current = state.rows.get(card.id);
        if (current?.kind === "question" && current.status !== "answered") {
          this.emitRows(state, state.rows.put({ ...current, status: "closed", answerable: false }));
        }
      }
    }
    state.pendingQuestionRequests.clear();
    for (const cardId of [...state.pendingQuestions]) {
      const entry = this.questions.get(cardId);
      this.questions.delete(cardId);
      if (entry) {
        const current = state.rows.get(cardId);
        if (current?.kind === "question" && current.status !== "answered") {
          this.emitRows(state, state.rows.put({ ...current, status: "closed", answerable: false }));
        }
      }
    }
    state.pendingQuestions.clear();
  }

  private onUiRequest(state: SessionState, frame: Record<string, unknown>): void {
    const requestId = string(frame.id);
    if (!requestId) return;
    const method = string(frame.method) ?? "";
    switch (method) {
      case "select": {
        const title = string(frame.title) ?? "";
        const options = Array.isArray(frame.options)
          ? frame.options.filter((option): option is string => typeof option === "string")
          : [];
        if (approvalToolName(title)) void this.requestApproval(state, requestId, title, options, "select");
        else
          this.askQuestion(state, requestId, "select", [
            { question: title || "선택", options: options.map((label) => ({ label })), multi: false, shape: { kind: "select" } },
          ]);
        return;
      }
      case "form": {
        const fields = parseHtmlForm(string(frame.html) ?? "");
        if (fields.length === 0) {
          void respondNativeExtension(state.session.id, requestId, { kind: "payload", payload: { data: {} } }).catch(() => undefined);
          return;
        }
        this.askQuestion(
          state,
          requestId,
          "form",
          fields.map((field) => ({
            question: field.label || field.name,
            options:
              field.kind === "choice"
                ? field.options
                    .filter((entry) => !entry.disabled)
                    .map((entry) => ({ label: entry.label, ...(entry.checked ? { recommended: true } : {}) }))
                : [],
            multi: field.kind === "choice" && field.multi,
            shape: { kind: "form", field },
          })),
        );
        return;
      }
      case "ask": {
        const questions = Array.isArray(frame.questions) ? frame.questions.map(record) : [];
        this.askQuestion(
          state,
          requestId,
          "ask",
          questions.map((question) => {
            const labels = (Array.isArray(question.options) ? question.options.map(record) : []).flatMap((option) =>
              typeof option.label === "string" ? [option.label] : [],
            );
            const recommended = typeof question.recommended === "number" ? question.recommended : -1;
            const multi = question.multi === true;
            return {
              question: [string(question.header), string(question.question)].filter(Boolean).join("\n") || "omp",
              options: labels.map((label, index) => ({ label, ...(index === recommended ? { recommended: true } : {}) })),
              multi,
              shape: { kind: "ask", id: string(question.id) ?? "", labels, multi },
            };
          }),
        );
        return;
      }
      case "confirm": {
        const title = [string(frame.title), string(frame.message)].filter(Boolean).join("\n");
        this.askQuestion(state, requestId, "confirm", [
          { question: title || "확인", options: [{ label: YES }, { label: NO }], multi: false, shape: { kind: "confirm" } },
        ]);
        return;
      }
      case "input":
      case "editor":
        this.askQuestion(state, requestId, "input", [
          { question: string(frame.title) ?? "입력", options: [], multi: false, shape: { kind: "input" } },
        ]);
        return;
      case "notify": {
        const message = string(frame.message);
        if (message) {
          this.addNotice(
            state,
            "omp",
            message,
            frame.notifyType === "error" || frame.notifyType === "warning" ? "warning" : "neutral",
          );
        }
        return;
      }
      case "cancel": {
        const target = string(frame.targetId);
        if (target) this.closeDialog(state, target);
        return;
      }
      default:
        return;
    }
  }

  private askQuestion(
    state: SessionState,
    requestId: string,
    method: PendingQuestion["method"],
    entries: {
      question: string;
      options: { label: string; recommended?: boolean }[];
      multi: boolean;
      shape: QuestionShape;
    }[],
  ): void {
    const createdAt = clockLabel(Date.now());
    const pending: PendingQuestion = { kind: "question", sessionId: state.session.id, requestId, method, cards: [] };
    const cards = entries.map((entry, index) => ({
      id: `${state.session.id}:ui:question-${requestId}-${index}`,
      shape: entry.shape,
    }));
    pending.cards = cards;
    state.pendingQuestionRequests.set(requestId, pending);
    entries.forEach((entry, index) => {
      const card = cards[index]!;
      const activity: QuestionActivity = {
        id: card.id,
        kind: "question",
        sessionId: state.session.id,
        question: entry.question || "omp",
        options: entry.options.map((option) => ({
          label: option.label,
          ...(option.recommended ? { recommended: true } : {}),
        })),
        multi: entry.multi,
        status: "pending",
        createdAt,
        answerable: true,
        tag: "pending",
        expectedSessionId: state.session.id,
      };
      this.questions.set(card.id, { pending, card });
      state.pendingQuestions.add(card.id);
      this.emitRows(state, state.rows.put(activity));
    });
    this.syncStatus(state);
    this.emitSessionActivity(state, "permission");
  }

  private closeDialog(state: SessionState, targetId: string): void {
    const pendingQuestion = [...state.pendingQuestionRequests.values()].find(
      (pending) => pending.requestId === targetId || pending.cards.some((card) => card.id === targetId),
    );
    if (pendingQuestion) {
      state.pendingQuestionRequests.delete(pendingQuestion.requestId);
      for (const card of pendingQuestion.cards) {
        this.questions.delete(card.id);
        state.pendingQuestions.delete(card.id);
        const current = state.rows.get(card.id);
        if (current?.kind === "question" && current.status !== "answered") {
          this.emitRows(state, state.rows.put({ ...current, status: "cancelled", answerable: false }));
        }
      }
    }
    for (const [key, pending] of [...state.pendingApprovals]) {
      if (key !== targetId && pending.requestId !== targetId) continue;
      state.pendingApprovals.delete(key);
      this.emitRows(
        state,
        state.rows.updateTool(pending.rowId, (tool) => {
          const { permissionOptions: _removed, ...rest } = tool;
          return { ...rest, status: pending.callId && state.working ? "running" : "cancelled" };
        }),
      );
    }
    this.syncStatus(state);
  }

  private async requestApproval(
    state: SessionState,
    requestId: string,
    title: string,
    options: string[],
    method: "select" | "confirm",
  ): Promise<void> {
    const call = pairApproval(title, state.rows.runningTools(), state.pairedCalls);
    if (call) state.pairedCalls.add(call.callId);
    const toolName = call?.name ?? approvalToolName(title) ?? "tool";
    const command = call && typeof call.input.command === "string" ? call.input.command : undefined;
    let choices = approvalChoices(options);
    if (!choices.some((choice) => choice.option.kind === "allow_once")) {
      const allow = options.find((option) => option.startsWith("Approve"));
      if (allow) {
        choices = [
          { option: { optionId: "allow_once", kind: "allow_once", name: "Allow once" }, label: allow },
          ...choices,
        ];
      }
    }
    if (!choices.some((choice) => choice.option.kind.startsWith("allow")) && options.length === 0) {
      choices = [
        { option: { optionId: "allow_once", kind: "allow_once", name: "Allow" }, label: "Approve" },
        { option: { optionId: "reject_once", kind: "reject_once", name: "Reject" }, label: "Deny" },
      ];
    }
    if (command !== undefined && toolName === "bash") {
      const rules = await this.commandRules.rulesForWorkspace(state.session.workspace).catch(() => []);
      const match = matchCommandRule(rules, "bash", command);
      const choice = match
        ? choices.find((entry) =>
            entry.option.kind === (match.decision === "allow" ? "allow_once" : "reject_once"),
          )
        : undefined;
      if (match && choice && call) {
        await respondNativeExtension(state.session.id, requestId, { kind: "value", value: choice.label }).catch(() => undefined);
        this.emitRows(
          state,
          state.rows.updateTool(call.rowId, (tool) => {
            const { permissionOptions: _removed, ...rest } = tool;
            return { ...rest, status: match.decision === "allow" ? "approved" : "denied", autoDecision: match };
          }),
        );
        return;
      }
    }
    if (!state.running) return;
    if (call && state.rows.tool(call.callId)?.endedAt !== undefined) return;
    const rowId = call?.rowId ?? `${state.session.id}:ui:approval-${requestId}`;
    const pending: PendingApproval = {
      kind: "approval",
      sessionId: state.session.id,
      requestId,
      rowId,
      toolName,
      method,
      choices,
      ...(call ? { callId: call.callId } : {}),
      ...(command !== undefined ? { command } : {}),
    };
    state.pendingApprovals.set(rowId, pending);
    const permissionOptions = choices.map((choice) => choice.option);
    if (call) {
      this.emitRows(
        state,
        state.rows.updateTool(rowId, (tool) => ({
          ...tool,
          status: "approval-required",
          permissionOptions,
        })),
      );
    } else {
      const row = toolRow(
        new TranscriptRows(state.session.id),
        rowId,
        toolName,
        {},
        approvalDetail(title) || toolName,
        Date.now(),
      );
      this.emitRows(
        state,
        state.rows.put({
          ...row,
          command: bounded(title),
          status: "approval-required",
          permissionOptions,
        }),
      );
    }
    if (command !== undefined) {
      const current = state.rows.get(rowId);
      if (current?.kind === "tool") {
        const updated: ToolActivity = { ...current, command };
        this.emitRows(state, state.rows.put(updated));
      }
    }
    this.syncStatus(state);
    this.emitSessionActivity(state, "permission");
  }
}
