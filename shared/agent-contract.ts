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

/**
 * Where a session runs.
 *
 * `gjc` is a GJC conversation in the app. `herdr` is every session that runs
 * in a terminal -- Claude Code, omp, codex, Antigravity or a shell -- on herdr-core,
 * or in the app's own pty where herdr-core is unavailable (docs/design/agent-runtime-herdr.md).
 * `omp-rpc` is an omp chat the app drives over `omp --mode rpc-ui` (design §10)
 * and `antigravity-acp` is an Antigravity chat the app drives over `agy acp`:
 * conversations like GJC's, with no terminal. What a session offers comes from
 * its `agentKind`, `surfaces` and `capabilities`, never from the runtime.
 * `hermes` names the mock backend's rows only; no host creates one.
 */
export type RuntimeKind = "gjc" | "hermes" | "herdr" | "omp-rpc" | "antigravity-acp";

/**
 * A runtime name as an older host or client may still send it: hosts before the
 * runtime cleanup (P5) called terminal sessions `terminal`.
 */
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

/**
 * Whether a session runs in a terminal (an agent CLI or a shell) rather than as a conversation
 * the app drives (GJC, or an omp RPC chat). A row with no runtime this build knows but an agent
 * other than GJC came from a host that ran every such agent in a terminal.
 */
export function runsInTerminal(session: Pick<AgentSession, "runtime" | "agentKind">): boolean {
  if (session.runtime === "omp-rpc" || session.runtime === "antigravity-acp") return false;
  return session.runtime === "herdr" || (session.runtime as string) === "terminal" || (session.agentKind !== undefined && session.agentKind !== "gjc");
}

/** The coding agents a session can run, as shared/agent-catalog.ts lists them. */
export const AGENT_KIND_IDS = ["claude", "omp", "codex", "antigravity", "gjc", "shell"] as const;

export type AgentKindId = (typeof AGENT_KIND_IDS)[number];

export function isAgentKindId(value: unknown): value is AgentKindId {
  return (
    typeof value === "string" &&
    (AGENT_KIND_IDS as readonly string[]).includes(value)
  );
}

/** The screens a session can be shown on. */
export type SessionSurface = "chat" | "terminal";

/**
 * What a session offers beyond being listed and shown.
 *
 * Read through `capabilitiesOf`, never from the field directly: a session from
 * before capabilities existed has none, and its runtime decides.
 */
export interface SessionCapabilities {
  /** Sending a message from the chat composer. */
  send: boolean;
  /** Stopping the running turn. */
  cancel: boolean;
  /** Tool approval cards. */
  approvals: boolean;
  /** Questions the agent asks the user. */
  questions: boolean;
  /** Goals and workflows. */
  goal: boolean;
  /** Compacting the context. */
  compact: boolean;
  /** Side questions answered outside the turn. */
  sideQuestion: boolean;
  /** Suggested next input. */
  suggestion: boolean;
  /** Model and session configuration. */
  modelConfig: boolean;
  /** Cycling the thinking level. */
  thinking: boolean;
  /** Forking the session. */
  fork: boolean;
  /** The workspace's git status, staging, commit and push. */
  git: boolean;
  /** Image and file attachments on a message. */
  attachments: boolean;
  /** Replies that stream in as they are written. */
  streaming: boolean;
  /** What fills the context window, by category (omp's `/context`). */
  contextBreakdown: boolean;
  /** Stopping a subagent, telling it more, and reading its conversation. */
  subagentControl: boolean;
  /** Sending a message the runtime holds in its queue now, or taking it out. */
  queueEdit: boolean;
  /** Runtime switches: fast and slow modes, auto-compaction, auto-retry. */
  runtimeModes: boolean;
  /** Saving the conversation as an HTML page. */
  exportHtml: boolean;
  /** The conversation's tree: forking or rewriting from an earlier message. */
  sessionTree: boolean;
  /** Running a shell command from the composer (`!`) and stopping it. */
  userShell: boolean;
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

/** Every capability key, in declaration order. */
export const SESSION_CAPABILITY_KEYS: readonly (keyof SessionCapabilities)[] =
  Object.keys(uniformCapabilities(false)) as (keyof SessionCapabilities)[];

/**
 * What a runtime offers a session that does not say otherwise.
 *
 * A GJC chat keeps every feature it had before capabilities existed, and so do
 * the mock backend's rows, which stand in for it. A node-pty terminal has no
 * chat screen, so it offers none of these. A herdr session's offer depends on
 * its agent and on what the agent reports at run time, so its controller sets
 * `AgentSession.capabilities` and nothing is assumed here.
 */
/** Capabilities added after the GJC chat's set; only other runtimes offer them so far. */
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
      // every feature a GJC chat had before capabilities existed; what came later is another runtime's
      return { ...uniformCapabilities(true), ...LATER_CAPABILITIES };
    default:
      return uniformCapabilities(false);
  }
}

/**
 * What a session can do: the runtime's default, with each value the session
 * reports laid over it. A runtime this build does not know offers nothing, and
 * a reported value that is not a boolean is ignored rather than trusted.
 */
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
  return capabilities;
}

export type SessionStatus =
  "starting" | "idle" | "running" | "waiting" | "failed" | "unknown";

export type ConnectionState =
  "connecting" | "connected" | "disconnected" | "error";

export type GjcPermissionHandling = "prompt" | "auto" | "always-allow";

export type NotificationCategory =
  | "completed"
  | "permission"
  | "failed"
  | "message";

/** macOS built-in notification sounds; `default` uses the system sound. */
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
  // The incidental per-message ping stays quiet by default; it was already
  // suppressed while the window had focus.
  message: { enabled: true, sound: "none" },
};

const NOTIFICATION_KEYS: readonly NotificationCategory[] = [
  "completed",
  "permission",
  "failed",
  "message",
];

/**
 * Fills a missing or malformed event setting from the defaults.
 *
 * Display-only preferences are persisted field by field, so an older settings
 * file has no key at all. Missing means default; only a present non-object is
 * discarded rather than failing the whole settings load.
 */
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

/**
 * How the conversation shows tool activity and reasoning.
 *
 * `reader` keeps every call on one compact row (icon, verb, target, change
 * counts) and expands a call's diff or result inline. `basic` collapses a whole
 * run to one summary line. `reasoning` draws the tool cards, and `detailed`
 * additionally opens every reasoning card.
 */
export type ToolViewMode = "reader" | "basic" | "reasoning" | "detailed";

/** Resolved UI language used by the desktop host for native text. */
export type UiLanguage = "ko" | "en";

/**
 * The conversation density a window starts with when it has no stored choice.
 *
 * `reader` is the new default: the conversation reads as compact tool rows while
 * a saved `basic`, `reasoning` or `detailed` choice is kept as it was.
 */
export const DEFAULT_TOOL_VIEW_MODE: ToolViewMode = "reader";

export function isToolViewMode(value: unknown): value is ToolViewMode {
  return (
    value === "reader" ||
    value === "basic" ||
    value === "reasoning" ||
    value === "detailed"
  );
}

/** What 새 세션 opens: an agent, and the screen it starts on. */
export interface NewSessionChoice {
  agentKind: AgentKindId;
  surface: SessionSurface;
}

/** One agent's settings: an executable that wins over detection, and what a new session starts with. */
export interface AgentPreferences {
  /** An absolute executable; unset finds the agent on PATH and where its installer puts it. */
  executable?: string;
  /** The model, effort and permission mode a new session of this agent starts with. */
  launch?: AgentLaunchOptions;
  /**
   * omp's next-input suggestion (one side question to the session's model per
   * finished turn). Unset means on; GJC keeps its own `promptSuggestions` setting.
   */
  promptSuggestions?: boolean;
  /**
   * omp's reminder for a todo list that stopped moving: after five steps that call tools
   * without writing the todo list, the app steers the running turn once. Unset means on.
   */
  todoReminder?: boolean;
}

export type AgentPreferencesMap = Partial<Record<AgentKindId, AgentPreferences>>;

/**
 * The GJC executable the runtime starts: `GJC_BIN` wins over the setting
 * (`agents.gjc.executable`, which was `gjcExecutable` before P5); empty means
 * finding it on its own.
 */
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
  /** Per-agent executables and new-session defaults (P5; `gjcExecutable` moved to `agents.gjc.executable`). */
  agents: AgentPreferencesMap;
  notificationPreferences: NotificationPreferences;
  /** Power, menu bar, Dock and global input behavior. */
  desktopIntegration: DesktopIntegrationPreferences;
  /** Resolved language the desktop host uses for native dialogs and notifications. */
  language: UiLanguage;
  /**
   * How tool activity and reasoning render in the conversation.
   *
   * Saved as a window-wide reading preference so a reload or a relaunch keeps the
   * density the user chose instead of falling back to the default.
   */
  toolViewMode: ToolViewMode;
  /**
   * What Enter does while a turn is running and nothing is held yet.
   *
   * `queue` preserves the existing behavior: hold the text and release it when
   * the turn ends. `steer` hands it to the runtime as a steer at the next turn
   * boundary. Explicit `/queue` and `/steer` prefixes always win.
   */
  runningSubmission: "queue" | "steer";
  /**
   * What 새 세션 opens: the agent and screen last chosen. Unset until one is chosen,
   * when the first installed of Claude Code, omp, codex and GJC comes first.
   */
  newSession?: NewSessionChoice;
  /**
   * Whether reasoning (thought) cards render expanded.
   *
   * One value for the whole window instead of a flag per card: a card is re-created
   * as the transcript streams, so state owned by the card died with it and every new
   * thought arrived collapsed again.
   */
  thoughtsExpanded: boolean;
}

/**
 * The preset new sessions start from when nothing narrower is known.
 *
 * It travels on the connection as a field of its own rather than being scraped
 * out of `detail`, which is copy the sidebar and the offline strip print.
 */
export const DEFAULT_MODEL_PRESET = "codex-medium";

/** Profiles GJC ships, which work without an entry in models.yml. */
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
  /**
   * This app made `branch` for the worktree, so removing the worktree may remove it too.
   * Absent on a record from before this was kept, and read as false: a branch that may be
   * the user's own is never deleted.
   */
  createdBranch?: boolean;
}

/**
 * A stored worktree record, if it is whole: absolute folders, a branch, `managed`. A file an
 * older build wrote, or one edited by hand, may hold anything, so a record that is not whole
 * is dropped rather than half believed.
 */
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

/**
 * What filling a new worktree from its project's settings reported when something did
 * not go as asked. The session is created either way; this is only for the window to say so.
 */
export interface WorktreeSetupReport {
  /** Files that could not be copied (a file the project simply lacks, or Git already has, is not one). */
  copyProblems?: { path: string; reason: string }[];
  /** The setup script ended without succeeding: `output` is the end of what it printed. */
  setup?: { status: "failed" | "timeout" | "error"; exitCode?: number; output: string };
}

/**
 * What became of a session's worktree when the user asked for it to be removed with the
 * session. The session itself is gone either way; this is only for the window to say so
 * when the worktree is still there.
 */
export interface WorktreeRemovalOutcome {
  status: "removed" | "kept";
  /** Why a worktree the user asked to remove is still there. */
  reason?: "changed" | "shared" | "failed";
  /** What went wrong, when it did (git's own message). */
  detail?: string;
  /** The branch the removal could not delete, after it removed the worktree. */
  branchKept?: string;
}

/** What deleting a session answers beyond the deletion itself. */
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

/** The GitHub work a session was started from on the repository screen. */
export type SessionWorkLink =
  | { kind: "issue"; number: number; url: string }
  | { kind: "pull"; number: number; url: string }
  | { kind: "ci"; branch: string; url: string };

const WORK_LINK_BRANCH = /^[A-Za-z0-9](?:[A-Za-z0-9._/-]*[A-Za-z0-9])?$/u;

/** A work link read from IPC or from disk, or undefined when it is not one. */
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

export interface AgentSession {
  id: string;
  title: string;
  subtitle: string;
  workspace: string;
  runtime: RuntimeKind;
  status: SessionStatus;
  /** Monotonic lifecycle revision used to reject stale status snapshots. */
  runRevision?: number;
  updatedAt: string;
  /**
   * When the row last changed, with the resolution the label above throws away.
   *
   * `updatedAt` is what the rail prints ("now", "8m", "2h"), so the renderer
   * cannot compare it; this is the sortable twin. Rows the backend never
   * timestamped -- mock rows and drafts -- leave it unset and keep their list
   * order instead.
   */
  updatedAtMs?: number;
  /**
   * The session this row was forked from, when the runtime recorded one.
   *
   * GJC writes the source id into the forked transcript's envelope
   * (`parentSession`), which is the only place the link survives: the broker's
   * session list reports identity and liveness, not lineage. Rows without it are
   * roots, and the rail leaves them top-level.
   */
  parentId?: string;
  pinned: boolean;
  unread: boolean;
  accent: string;
  phase?: string;
  /** GJC is waiting to retry a model call that failed. Read only while running. */
  retry?: SessionRetry;
  /** Tool approvals wait for a decision here instead of being refused (GJC's approval channel). */
  approvalChannel?: boolean;
  /**
   * What the person allowed "for this session" on an approval card, as Peacock recorded the
   * answer (omp). The runtime keeps the grant itself and has no call to take it back, so
   * this lists the answers given, not what the runtime holds, and it empties when the
   * runtime's process ends.
   */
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
  /** Paired remote mesh machine id when this session runs on another computer. */
  machineId?: string;
  /** Display name of the paired remote machine. */
  machineName?: string;
  /** Remote herdr-core terminal address when attached to a remote terminal. */
  terminalAddress?: string;
  /**
   * Set only on the answer to a create call, never on a row the runtime lists: what the new
   * worktree's setup (copied files, setup script) reported when it did not finish cleanly.
   */
  worktreeSetup?: WorktreeSetupReport;
  workLink?: SessionWorkLink;
  runtimeState?: EffectiveRuntimeState;
  /** The agent the session runs; absent on rows from before agents were named. */
  agentKind?: AgentKindId;
  /** The screens the session can be shown on; absent means its runtime decides. */
  surfaces?: SessionSurface[];
  /**
   * What the session reports it can do now, over its runtime's default. Read it
   * through `capabilitiesOf`.
   */
  capabilities?: Partial<SessionCapabilities>;
  /** What the running turn is doing, for the status line above the composer (omp's chat). */
  liveStatus?: SessionLiveStatus;
}

/** A turn's state as a status line shows it. */
export interface SessionLiveStatus {
  /** When the running turn began (epoch ms); unset while idle. */
  turnStartedAtMs?: number;
  /** What it does now: the running tool's description, or that it thinks or writes. */
  activity?: string;
  /** The agent's todo list, in phases. */
  todo?: TodoSnapshotPhase[];
  /** How much of the context window the conversation uses (percent). */
  contextPercent?: number;
  /** The tokens that share is of, and the window's size. */
  contextTokens?: number;
  contextWindow?: number;
  /** Messages the runtime holds for the running turn: steering first, then follow-ups. */
  queued?: QueuedMessage[];
  /** The runtime's switches and where each stands. */
  modes?: RuntimeModeState[];
}

/** omp's switches: fast (priority) and slow (flex/low-priority) service, auto-compaction, auto-retry. */
export type RuntimeModeId = "fast" | "slow" | "autoCompaction" | "autoRetry";

export interface RuntimeModeState {
  id: RuntimeModeId;
  enabled: boolean;
  /** On but not in effect, as fast mode on a model that has none. */
  inactive?: boolean;
  /** The runtime does not report it; this is its default or the window's last choice. */
  assumed?: boolean;
}

/** One message of a subagent's conversation, as the subagents panel lists it. */
export interface SubagentMessage {
  role: "user" | "assistant" | "tool";
  text: string;
  /** The tool a call or a result belongs to. */
  tool?: string;
  /** A tool result that failed. */
  error?: boolean;
}

/** What a session has used so far (omp's `get_session_stats`). */
export interface SessionUsageStats {
  costUsd: number;
  tokens: { input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number; total: number };
  /** Model calls: assistant messages. */
  requests: number;
  userMessages: number;
  toolCalls: number;
  /** Requests a provider counts against a premium allowance (Copilot). */
  premiumRequests: number;
}

/** The kinds of content omp counts in a context window. */
export type ContextCategoryId =
  | "systemPrompt"
  | "systemTools"
  | "systemContext"
  | "instructionFiles"
  | "skills"
  | "messages"
  | "other";

/**
 * What fills a session's context window, by category, as omp's `/context` counts it.
 * Token counts are omp's estimates; categories with nothing in them read 0.
 */
export interface ContextBreakdown {
  /** The model the window belongs to, as the session names it. */
  model?: string;
  contextWindow: number;
  usedTokens: number;
  categories: { id: ContextCategoryId; label: string; tokens: number }[];
  /** Room kept free so auto-compaction can run before the window fills. */
  autoCompactBufferTokens: number;
  freeTokens: number;
  /** Where auto-compaction starts (tokens); unset while it is off. */
  autoCompactAtTokens?: number;
  /** omp's further lines, such as snapcompact's estimated savings, as it wrote them. */
  notes: string[];
}

export interface SessionRetry {
  attempt: number;
  /** Absent when GJC retries without a limit. */
  maxAttempts?: number;
  /** Epoch ms when GJC sends the call again. */
  retryAt: number;
  error?: string;
}

/**
 * The workspace a session counts as a member of.
 *
 * A managed worktree is a checkout of the source repository, so it belongs to the
 * source project instead of becoming a second one: the same repository would
 * otherwise fill the selector once per worktree, each copy holding only the session
 * that runs in it.
 */
export function projectPathOf(
  session: Pick<AgentSession, "workspace" | "worktree">,
): string {
  const worktree = session.worktree;
  return worktree?.managed === true
    ? worktree.sourceWorkspace
    : session.workspace;
}

/**
 * A past session on disk, whether or not it is still running.
 *
 * Discovery deliberately drops sessions the broker no longer reports as live, so
 * they cannot be listed as rows. They are still resumable -- this is what
 * `gjc --resume <id>` opens -- so they are offered separately.
 */
export interface HistorySession {
  id: string;
  title: string;
  workspace: string;
  updatedAt: string;
  messageCount: number;
  live: boolean;
  /**
   * The session this one was forked from, when its transcript recorded one.
   *
   * Same envelope field the rail reads. The picker is a recency list, so a fork is
   * marked in place rather than reordered under its source; a source older than the
   * picker's window still names where the fork came from.
   */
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
  /** A concrete `provider/id` model rather than a model profile. */
  kind?: "model";
  /** What a model catalog knows about this model, for a picker that shows it (omp's chat). */
  catalog?: ModelCatalogFacts;
}

/** One model's catalog facts: the roles it holds and what it costs and offers. */
export interface ModelCatalogFacts {
  provider: string;
  /** Roles this model is assigned to (omp: smol, slow, plan, advisor …). */
  roles?: { role: string; label: string }[];
  /** In the agent's recently used block. */
  recent?: boolean;
  /** An intelligence score the catalog keeps (omp's `int`). */
  intelligence?: number;
  /** Output speed in tokens per second. */
  tokensPerSecond?: number;
  contextWindow?: number;
  /** Dollars per million input and output tokens; zero both ways is free. */
  cost?: { input: number; output: number };
}

export interface AgentConfigOption {
  id: string;
  name: string;
  category?: string;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options?: AgentConfigOptionValue[];
  /**
   * What a choice can be set for (omp's model roles). Only enabled scopes take a choice; the
   * rest are shown with the model they hold.
   */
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
  /**
   * The workspace-relative path of a file attached by an `@` mention, which is
   * what its chip shows. Display only: the send boundary drops it, because the
   * attachment name must stay a bare file name.
   */
  label?: string;
}

/** The files an `@` mention can name in one session workspace. */
export interface WorkspaceFileIndex {
  /** Workspace-relative paths with `/` separators. */
  files: string[];
  /** The listing stopped at its cap, so a query can miss a file past it. */
  truncated: boolean;
  /** `git` honours `.gitignore`; `scan` is the bounded walk outside a repository. */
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
  /**
   * Images the runtime kept but this row cannot render (omp stores them as blob
   * references). Delivery matching only needs their presence; optimistic rows
   * carry the bytes while the window shows them.
   */
  imageCount?: number;
  createdAt: string;
  streaming?: boolean;
}

/** What one model call used, as the runtime recorded it for that reply. */
export interface MessageUsage {
  tokens: number;
  /** Absent when the runtime does not price the call (a local model, an unlisted provider). */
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
    // GJC distinguishes a call that is queued from one that is executing, and sends
    // both: a tool arrives `pending` and can sit there for seconds before it
    // reports `in_progress`. Collapsing them showed a spinner and 작업 중 for work
    // that had not started.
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
  /** A project command rule decided this call without asking. */
  autoDecision?: CommandRuleMatch;
  diff?: string;
  targetPath?: string;
  images?: ToolImage[];
  subagents?: SubagentSnapshot[];
  /** How long the call ran, when the runtime says (omp: the bash tool's `wallTimeMs`, else start to end). */
  durationMs?: number;
  /** A shell command the user ran from the composer (omp's `!`/`!!`), not the agent's call. */
  userShell?: { excludedFromContext?: boolean };
  /** The running call can be stopped on its own (omp's `abort_bash` for a user shell command). */
  stoppable?: boolean;
}

export interface ToolImage {
  mimeType: string;
  /** Empty until a content-addressed blob is resolved into an inline data URL. */
  dataUrl: string;
  blobId?: string;
}

export type PermissionOptionKind =
  "allow_once" | "allow_session" | "allow_always" | "reject_once" | "reject_always";

export interface PermissionOption {
  optionId: string;
  kind: PermissionOptionKind;
  name: string;
  /**
   * What an approval beyond this call covers, where the runtime grants by target (omp's
   * `always-ask-cached`): the folder around the call, or its exact targets. Absent for a
   * grant of the whole tool ("이 세션 동안 허용").
   */
  grant?: { scope: "folder" | "target"; target?: string; files?: boolean };
}

/** One "이 세션 동안 허용" answer: what it covers, so the window can say what is allowed. */
export interface SessionAllowance {
  /** Same covered thing, same id: answering it twice lists it once. */
  id: string;
  /** The whole tool, a folder (`target` is its path) or the call's own targets. */
  scope: "tool" | "folder" | "target";
  /** The tool the card was asking about. */
  tool: string;
  target?: string;
  /** A target grant that covers files. */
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
  /** What `files` is: everything, or only the latest turn's. Absent means everything. */
  scope?: DiffScope;
  /**
   * Whether the latest turn can be read alone. Absent where the host cannot (a remote device), which
   * is also where the panel offers no choice.
   */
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
  /** Draw the check and content without a title (the away recap has no label). */
  hideTitle?: boolean;
}

export interface ThoughtActivity {
  id: string;
  kind: "thought";
  sessionId: string;
  content: string;
  createdAt: string;
  streaming: boolean;
  /** How long the agent thought, when it was watched as it streamed. */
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

/**
 * Lifecycle of one gjc ask question.
 *
 * `rejected` stays open: the host refused the body, and the same card takes
 * another answer. `closed` means the public pending list no longer contains a
 * CLI interaction, without claiming it was answered or cancelled elsewhere.
 * Quarantined and accepted diagnostic rows are not answerable.
 */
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
  /** gjc marks the recommended choice with `description: "recommended"`. */
  recommended?: boolean;
}

/** One interaction from the session-owned `ask.requests.list` public surface. */
export interface CliQuestionState {
  requestId: string;
  /** Local completed-rejection counter; unchanged pending reads cannot unlock a send. */
  rejectionRevision?: number;
  interaction: "selector" | "custom_editor" | "clarification_editor";
  selectedOptions: string[];
  controls: { id: string; label: string; enabled: boolean }[];
  editor?: { title: string; prefill?: string };
}

export type CliQuestionAnswer =
  | { kind: "value"; value: string }
  | { kind: "control"; controlId: string };

/**
 * What the user sends. Workflow selections use the gate answer schema; ordinary
 * CLI questions carry an exact request-bound typed interaction in `cli`.
 *
 * `clarify` is the third schema shape. A non-blank `custom` is the free-text
 * path. Otherwise `selected` is the chosen labels.
 */
export interface QuestionSubmission {
  selected: string[];
  custom?: string;
  clarify?: string;
  /** Bind a CLI answer to the exact interaction the user saw, never a newer one. */
  cli?: { requestId: string; answer: CliQuestionAnswer };
}

export interface QuestionActivity {
  /** Workflow gate ID, or `cli-ask:<questionId>` for one logical CLI question. */
  id: string;
  kind: "question";
  sessionId: string;
  /** One line, from `context.title` or `context.prompt`. */
  question: string;
  options: QuestionOption[];
  multi: boolean;
  status: QuestionStatus;
  createdAt: string;
  /** False for quarantined and accepted diagnostic rows. */
  answerable: boolean;
  tag: QuestionGateTag;
  /** Sent back as `expectedSessionId` on `workflow.gate_answer`. */
  expectedSessionId: string;
  /** A ralplan final-plan approval gate. It is answered like a question. */
  approval?: true;
  /** Chosen labels or free text, once this window has an answer to show. */
  answerSummary?: string;
  /** Schema rejection. The card stays open. */
  error?: string;
  runtimeTurnId?: string;
  /** Present only for ordinary CLI questions; workflow gates use their existing schema. */
  cli?: CliQuestionState;
}

/**
 * One item of a todo snapshot, as the runtime's `todo.list` returned it.
 *
 * The status stays a plain string. The runtime's vocabulary is wider than this window
 * knows, so an unrecognized value has to reach the card as the runtime wrote it rather
 * than being folded into one of the statuses the app renders.
 */
export interface TodoSnapshotTask {
  content: string;
  status?: string;
  notes?: string[];
}

/** A named group of items in a todo snapshot. */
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
  /**
   * Where the row's content came from: a recorded custom message's `customType`,
   * or the runtime query an app-owned snapshot row was read through.
   *
   * An unrecognized value stays exactly as recorded rather than being classified
   * into a known kind of activity.
   */
  sourceType?: string;
  /**
   * The runtime recorded this activity as `display: false`.
   *
   * The app's visibility policy keeps recorded activity readable, so such a row is
   * still shown as system material; this flag is retained so the card can say the
   * runtime marked it hidden instead of presenting it as something it meant to show.
   */
  runtimeHidden?: boolean;
  /**
   * The skill a `skill-prompt` row expanded, from the record's own `details.name`.
   * The expanded body's text says nothing reliable about which skill it is: its first
   * heading can be a template line the skill fills in later.
   */
  skillName?: string;
  /**
   * The phases behind an app-owned todo snapshot (`sourceType: "todo.list"`), kept in
   * the shape the runtime returned them so the card can render the list itself instead
   * of the snapshot's raw JSON.
   *
   * Presence means the store answered, which is why a read that failed has to leave this
   * out: the card renders a row with no phases as prose, and an empty list as a store that
   * answered with nothing. Reporting an unreadable store as `todoPhases: []` would claim
   * the work was finished or never registered.
   */
  todoPhases?: TodoSnapshotPhase[];
  /**
   * When that snapshot was read, as the runtime's own ISO timestamp. The card shows it
   * as a clock time; a value that does not parse is left out rather than guessed at.
   */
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
  /**
   * Usage of the model call that produced this row, when the runtime records it.
   * A turn's rows share it one per call; whoever sums a turn must sum each row once.
   */
  usage?: MessageUsage;
};

/**
 * A safety-net read of a transcript the caller already has.
 *
 * `full` is the current synchronization window. `patch` is only rows that
 * changed or were appended within that window, in their current order.
 */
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
  /** Remove the live rail row (also hide/retirement); not proof of history deletion. */
  | { type: "session.deleted"; sessionId: string }
  | { type: "transcript.appended"; item: TranscriptItem }
  /** Takes one row off the transcript: a transient notice the next turn retired, not history. */
  | { type: "transcript.removed"; sessionId: string; itemId: string }
  | { type: "transcript.invalidated"; sessionId: string }
  | { type: "transcript.synced"; sessionId: string; items: TranscriptItem[] }
  | {
      type: "message.delta";
      sessionId: string;
      messageId: string;
      delta: string;
      streaming: boolean;
    }
  | { type: "message.updated"; message: ChatMessage }
  | {
      type: "thought.delta";
      sessionId: string;
      thoughtId: string;
      delta: string;
      streaming: boolean;
    }
  | { type: "plan.updated"; plan: PlanActivity }
  | { type: "session.commands"; sessionId: string; commands: AgentCommand[] }
  | { type: "session.config"; sessionId: string; options: AgentConfigOption[] }
  | { type: "tool.updated"; tool: ToolActivity }
  | { type: "question.updated"; question: QuestionActivity }
  | {
      type: "session.activity";
      sessionId: string;
      /** Session title, so a notification can name the work that finished. */
      title: string;
      unread: boolean;
      category: "completed" | "failed" | "permission" | "message" | "recovered";
    }
  | {
      type: "runtime.updated";
      sessionId: string;
      runtimeState: EffectiveRuntimeState;
    };

/**
 * The session an event belongs to. Search invalidation and remote replay repair
 * must use the same rule: several events carry the id inside their row, not at
 * the envelope's top level.
 */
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
  /**
   * The worktree checks out a branch that already exists, locally or on exactly
   * one remote. Without it a missing branch is created from HEAD.
   */
  worktreeBranchExisting?: boolean;
  /**
   * A pull request from a fork: its head lives only under `pull/<number>/head` of
   * the base repository, so a missing branch is fetched from there on `remote`
   * instead of being created from HEAD.
   */
  worktreePull?: WorktreePull;
  workLink?: SessionWorkLink;
  /**
   * The model profile this session starts on instead of the configured default.
   * `session.create` takes it as an exact profile id (gjc/0.19.0 refuses one it
   * cannot resolve), so a parallel attempt runs on its own preset from its first turn.
   */
  modelPreset?: string;
  /** A herdr session's agent (`runtime: "herdr"`); a shell when unset. An omp RPC chat's is omp. */
  agentKind?: AgentKindId;
  /** The screen a herdr session opens on (the window's choice; the row keeps its `surfaces`). */
  surface?: SessionSurface;
  /** What a herdr session's agent, or an omp RPC chat's omp, starts with. */
  launch?: AgentLaunchOptions;
}

export interface WorktreePull {
  remote: string;
  number: number;
}

export interface ForkSessionInput {
  sourceSessionId: string;
  title?: string;
  /** Fork from this entry of the conversation instead of its end (omp's entry ids). */
  entryId?: string;
}

/** One entry of a conversation's tree (omp's `get_tree`), flattened in reading order. */
export interface SessionTreeEntry {
  id: string;
  role: "user" | "assistant" | "tool" | "compaction" | "branch_summary";
  /** A short preview of what it says. */
  text: string;
  /** How far it sits from the main line: one step for each branch it lies in. */
  depth: number;
  /** On the branch the conversation is on now. */
  onPath: boolean;
  /** The entry the conversation continues from. */
  current: boolean;
  /** omp's label for it, if any. */
  label?: string;
  /** A message of the user's that omp can rewrite from (`get_branch_messages`). */
  rewritable?: boolean;
  /**
   * omp's active leaf when it is not this row: a bookkeeping or notice entry the tree does not
   * show. Moving here restores the position exactly; `id` would stop before those entries.
   */
  leafId?: string;
}

export interface ToolDecision {
  optionId: string;
  /** With a rejection: what the agent should do instead. */
  comment?: string;
  /**
   * Also remember this command prefix for the call's project. The rule's decision
   * follows the chosen option: allow_* allows, reject_* rejects.
   */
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
  | { kind: "not_executed"; detail: string };

export interface GoalSnapshot {
  enabled: boolean;
  mode?: "active" | "paused" | "complete";
  objective?: string;
  completed: number;
  total: number;
  /** The todo tasks `completed`/`total` count, so the goal row can list them. */
  tasks?: TodoSnapshotTask[];
  /** Present only when the session advertises `session.progress` and a read succeeded. */
  progress?: SessionProgress;
  /** The operations the runtime takes; absent means every one (omp's goal has no "complete"). */
  operations?: GoalOperation[];
}

/**
 * The parts of gjc's `session.progress` snapshot (`gjc.project_progress.v1`)
 * this window shows: the ultragoal story ledger and the active workflow HUDs.
 */
export interface SessionProgress {
  ultragoal: UltragoalProgress | null;
  workflows: WorkflowStatus[];
  /** Active workflows the runtime left out of its bounded list. */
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
  /** The active story, else the next pending one (`activeWork.story`). */
  current: { id: string; title: string } | null;
}

export interface UltragoalStory {
  id: string;
  title: string;
  /**
   * Kept as the runtime wrote it. gjc 0.19.0 sends pending, active, complete,
   * failed, blocked, review_blocked or superseded; a newer value is shown raw.
   */
  status: string;
  verificationReceipt: boolean;
}

export type WorkflowChipSeverity = "info" | "warning" | "blocked" | "error" | "success";

export interface WorkflowChip {
  label: string;
  value: string | null;
  severity: WorkflowChipSeverity | null;
}

/** One active workflow HUD (`activeWork.workflows`), such as ralplan or autoresearch. */
export interface WorkflowStatus {
  skill: string;
  phase: string;
  summary: string | null;
  chips: WorkflowChip[];
  /** This workflow's entry in `verification.reviewVerdicts`. */
  verdict: string | null;
}

export interface SubagentSnapshot {
  id: string;
  label: string;
  status: "running" | "completed" | "failed" | "waiting";
  role?: string;
  objective?: string;
  detail?: string;
  /** What the runtime reports of its work (omp's subagent progress). */
  model?: string;
  costUsd?: number;
  /** Context tokens in use, and the window they fill. */
  contextTokens?: number;
  contextWindow?: number;
  toolCount?: number;
  /** Since it started, or how long it ran. */
  elapsedMs?: number;
  /** Its latest activity, one line. */
  recent?: string;
  /** Its own session file, which holds its transcript. */
  sessionFile?: string;
}

export type GoalOperation = "pause" | "resume" | "complete" | "drop";

export interface GjcDesktopBridge {
  getConnection(): Promise<BackendConnection>;
  listSessions(): Promise<AgentSession[]>;
  createSession(input: CreateSessionInput): Promise<AgentSession>;
  /**
   * Creates a session of another chat agent in the source's folder and sends it
   * the source's conversation as its first message. Desktop only.
   */
  handoffSession(input: HandoffSessionInput): Promise<HandoffResult>;
  forkSession(input: ForkSessionInput): Promise<AgentSession>;
  resumeSession(sessionId: string): Promise<AgentSession>;
  listHistorySessions(): Promise<HistorySession[]>;
  openHistorySession(sessionId: string): Promise<AgentSession>;
  renameSession(sessionId: string, title: string): Promise<void>;
  /** Asks the user, in the host's own dialog, before a delete or hide starts. */
  confirmSessionRemoval(sessionId: string, action: "delete" | "hide"): Promise<boolean>;
  /** Resolves what became of the session's worktree when the user asked for it to go too. */
  deleteSession(sessionId: string): Promise<SessionRemovalResult | void>;
  hideSession(sessionId: string): Promise<void>;
  getTranscript(sessionId: string): Promise<TranscriptItem[]>;
  getTranscriptPage(
    sessionId: string,
    request?: TranscriptPageRequest,
  ): Promise<TranscriptPage>;
  /**
   * Safety-net read that sends changed rows instead of the whole conversation.
   * The first read is `full`.
   */
  getTranscriptChanges(sessionId: string): Promise<TranscriptChange>;
  /** Cheap durable-file revision used by the selected-transcript safety net. */
  getTranscriptRevision(sessionId: string): Promise<string | undefined>;
  /**
   * Sessions whose transcripts a desktop replay gap may re-read. The renderer
   * reports the selected session and the transcripts it has cached.
   */
  watchTranscripts(sessionIds: readonly string[]): void;
  /**
   * Loads command/todo context when a session opens or its palette is requested.
   *
   * Repeated requests inside the reuse window are served from the loaded context;
   * this is never part of a transcript poll.
   */
  refreshSessionContext(sessionId: string): Promise<void>;
  setSessionConfig(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<void>;
  cycleThinking(sessionId: string): Promise<string | undefined>;
  /** `/btw`: GJC's answer from the session's context, kept out of the transcript. */
  askSideQuestion(sessionId: string, question: string): Promise<string>;
  /**
   * The user's likely next message, predicted from the session's context, or null.
   * Null covers the setting being off, a runtime without `btw.ask`, and a failure.
   */
  suggestNextInput(sessionId: string): Promise<string | null>;
  controlRetry(sessionId: string, action: "now" | "abort"): Promise<void>;
  compactSession(sessionId: string): Promise<void>;
  /** What fills the context window, by category; null when omp cannot tell. Only omp's chat answers. */
  getContextBreakdown(sessionId: string): Promise<ContextBreakdown | null>;
  /** Stops one of the session's subagents; false when it had already ended. Only omp's chat answers. */
  cancelSubagent(sessionId: string, subagentId: string): Promise<boolean>;
  /** Tells a running subagent more. Only omp's chat answers. */
  steerSubagent(sessionId: string, subagentId: string, message: string): Promise<void>;
  /** A subagent's conversation so far. Only omp's chat answers. */
  getSubagentMessages(sessionId: string, subagentId: string): Promise<SubagentMessage[]>;
  /** Moves a queued follow-up into steering, so the running turn reads it next. Only omp's chat answers. */
  promoteQueuedMessage(sessionId: string, text: string): Promise<boolean>;
  /** Takes a message out of the runtime's queue. Only omp's chat answers. */
  removeQueuedMessage(sessionId: string, text: string, mode: QueuedMessage["mode"]): Promise<boolean>;
  /** Flips one of the runtime's switches. Only omp's chat answers. */
  setRuntimeMode(sessionId: string, mode: RuntimeModeId, enabled: boolean): Promise<void>;
  /** Cost, tokens and requests so far. Only omp's chat answers. */
  getSessionStats(sessionId: string): Promise<SessionUsageStats>;
  /**
   * Saves the conversation as an HTML page where the user picks in a save dialog, and shows
   * it in Finder; the saved path, or null when the dialog was cancelled. Only omp's chat answers.
   */
  exportSessionHtml(sessionId: string): Promise<string | null>;
  /** The conversation's tree, flattened. Only omp's chat answers. */
  getSessionTree(sessionId: string): Promise<SessionTreeEntry[]>;
  /**
   * Moves the conversation to `entryId` in the same session file (omp's tree navigation): the
   * chat then shows that branch. A user message's own text comes back for the composer (the leaf
   * moves to before it). Only omp's chat answers.
   */
  navigateSessionTree(sessionId: string, entryId: string): Promise<string>;
  /** Stops the shell command the user ran from the composer. Only omp's chat answers. */
  abortUserShell(sessionId: string): Promise<void>;
  queueFollowUp(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  listQueuedMessages(sessionId: string): Promise<QueuedMessage[]>;
  flushQueuedNow(sessionId: string): Promise<boolean>;
  steerSession(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  sendMessage(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  cancelRun(sessionId: string): Promise<void>;
  resolveToolCall(toolId: string, decision: ToolDecision): Promise<void>;
  /**
   * Answers one pending ask gate through `workflow.gate_answer`.
   *
   * `idempotencyKey` is the gjc key for this attempt. A repeat of the same
   * attempt replays; a second client that loses the race sees the first answer.
   */
  answerQuestion(
    sessionId: string,
    gateId: string,
    submission: QuestionSubmission,
    idempotencyKey: string,
  ): Promise<void>;
  /** Pending/rejected cards from workflow gates and supported session-owned CLI asks. */
  listPendingQuestions(sessionId: string): Promise<QuestionActivity[]>;
  markSessionRead(sessionId: string): Promise<void>;
  /** The changes in the session's folder; `{ scope: "turn" }` is only what the latest turn changed. */
  getDiff(sessionId: string, options?: { scope: DiffScope }): Promise<DiffSnapshot>;
  readArtifact(sessionId: string, artifactId: string): Promise<ArtifactContent>;
  previewFile(
    sessionId: string,
    filePath: string,
  ): Promise<GeneratedFilePreview>;
  listWorkspaceFiles(sessionId: string): Promise<WorkspaceFileIndex>;
  /** Issues file attachments for workspace-relative paths of the session workspace. */
  attachWorkspaceFiles(
    sessionId: string,
    paths: string[],
  ): Promise<FileAttachment[]>;
  getGoal(sessionId: string): Promise<GoalSnapshot>;
  operateGoal(
    sessionId: string,
    operation: GoalOperation,
  ): Promise<GoalSnapshot>;
  /**
   * Ends one active workflow (deep-interview, ralplan, ...) after the host's
   * confirmation, stops the turn still working for it, and returns the fresh snapshot.
   */
  endWorkflow(sessionId: string, skill: string): Promise<GoalSnapshot>;
  listSubagents(sessionId: string): Promise<SubagentSnapshot[]>;
  refreshRuntimeState(sessionId: string): Promise<EffectiveRuntimeState>;
  reconnect(): Promise<BackendConnection>;
  getGitStatus(sessionId: string): Promise<GitStatusSnapshot>;
  stageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot>;
  unstageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot>;
  commitChanges(sessionId: string, message: string): Promise<GitStatusSnapshot>;
  pushChanges(sessionId: string): Promise<GitStatusSnapshot>;
  /** The session branch's open pull request and where a new one would go; reads only. */
  findPullRequest(sessionId: string): Promise<PullRequestQuery<PullRequestStatus>>;
  /** Opens the pull request after the host confirms it with the person. */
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
  /** Asks the user in the host's dialog, for a choice no host operation guards. */
  confirm(message: string, detail?: string): Promise<boolean>;
  /**
   * Persists the reasoning-card preference alone.
   *
   * A whole-object save would re-run the runtime-settings authorization prompt, so a
   * reading preference gets its own non-destructive channel.
   */
  setThoughtsExpanded(expanded: boolean): Promise<boolean>;
  /** Persists the conversation density alone, without a runtime reconnect. */
  setToolViewMode(mode: ToolViewMode): Promise<ToolViewMode>;
  /**
   * Persists the notification toggles and sounds alone.
   *
   * They change window behavior, not runtime wiring, so they must not trigger the
   * whole-settings confirmation or reconnect the GJC runtime.
   */
  setNotificationPreferences(
    preferences: NotificationPreferences,
  ): Promise<NotificationPreferences>;
  /** Desktop integration settings, saved without the runtime confirmation. */
  setDesktopIntegration(
    preferences: DesktopIntegrationPreferences,
  ): Promise<DesktopIntegrationPreferences>;
  /** Persists the resolved UI language used by the desktop host. */
  setLanguage(language: UiLanguage): Promise<UiLanguage>;
  /** Persists the running-turn Enter behavior alone. */
  setRunningSubmission(value: "queue" | "steer"): Promise<"queue" | "steer">;
  /** Persists what 새 세션 opens (the agent and its screen) alone; null forgets it. */
  setNewSession(value: NewSessionChoice | null): Promise<NewSessionChoice | null>;
  /** Persists one agent's executable and new-session defaults alone. */
  setAgentPreferences(agentKind: AgentKindId, value: AgentPreferences): Promise<AgentPreferencesMap>;
  /** Names the session a window is currently showing, for notification suppression. */
  setViewedSession(sessionId: string | null): Promise<void>;
  savePreferences(preferences: AgentControlPreferences): Promise<{
    preferences: AgentControlPreferences;
    runtimeReconnected: boolean;
  }>;
  checkGjcUpdate(): Promise<GjcUpdateStatus>;
  installGjcUpdate(): Promise<GjcUpdateStatus>;
  /** The last Gajae release check, without asking GitHub again. */
  getAppUpdateStatus(): Promise<AppUpdateStatus>;
  /** Asks GitHub for the latest Gajae release now. */
  checkAppUpdate(): Promise<AppUpdateStatus>;
  /** Downloads the newest release, swaps the app bundle and reopens the app. */
  installAppUpdate(): Promise<AppUpdateInstallResult>;
  /** Looks for bun, GJC, the model profile, gh and tailscale. Installs nothing. */
  checkEnvironment(): Promise<EnvironmentReport>;
  /** GJC's own boolean and number settings that apply to app sessions. */
  listGjcSettings(): Promise<GjcSetting[]>;
  /** Writes the changes with `gjc config set` after one confirmation, then lists again. */
  applyGjcSettings(changes: GjcSettingChange[]): Promise<GjcSetting[]>;
  /** The saved bash allow and reject rules of every project. Desktop only. */
  listCommandRules(): Promise<ProjectCommandRules[]>;
  /** The data folder, its move from Gajae and herdr-core, for Settings › 고급. */
  getSystemInfo(): Promise<SystemInfo>;
  /** Opens the data folder in Finder. */
  revealDataFolder(): Promise<void>;
  /** Forgets one rule and returns the rules that remain. */
  removeCommandRule(root: string, prefix: string): Promise<ProjectCommandRules[]>;
  /** The settings saved per project: new-session worktree default, setup script, files to copy. Desktop only. */
  listProjectSettings(): Promise<ProjectSettingsEntry[]>;
  /**
   * Saves one project's settings and returns every project's. A setup script that is new or
   * changed is confirmed first: it runs commands whenever a worktree is made.
   */
  setProjectSettings(projectPath: string, settings: ProjectSettings): Promise<ProjectSettingsEntry[]>;
  /** Whether the environment check should open at launch. */
  environmentCheckDue(): Promise<boolean>;
  /** Whether the quick input shortcut is registered right now. */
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
  /**
   * GJC's usage over a range of local days, cut by day, week or month and by model, project or
   * agent role. It reads GJC's call log read-only, bringing it up to date first when the last
   * synchronization is more than a minute old. A log that cannot be read comes back as
   * `{ available: false }` rather than an error.
   */
  getUsageReport(workspace: string, query: UsageReportQuery): Promise<UsageReport>;
}

/**
 * Whether a session activity is announced to the OS.
 *
 * A finished, failed, or approval-blocked turn is the outcome the user is waiting
 * for, so it is announced even while the window has focus: a long run usually
 * ends while they are reading something else on screen. Only the incidental
 * per-message ping is suppressed for a focused window.
 */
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

/**
 * Notification text for a session activity. Several sessions run at once, so the
 * body names the one that changed instead of saying "백그라운드 작업".
 */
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
