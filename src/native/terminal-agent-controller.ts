import type {
  AgentEvent,
  AgentKindId,
  AgentSession,
  ArtifactContent,
  CreateSessionInput,
  DiffSnapshot,
  GeneratedFilePreview,
  GitStatusSnapshot,
  MessageDelivery,
  MessageInput,
  SessionCapabilities,
  SessionDirectory,
  SessionRemovalResult,
  SessionStatus,
  TerminalStartup,
  TrustAnswer,
  TrustDecision,
  ToolActivity,
  ToolDecision,
  ToolDecisionOrigin,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
  WorkspaceFileIndex,
} from "../../shared/agent-contract";
import { agentCatalogEntry } from "../../shared/agent-catalog";
import { launchArgs } from "../../shared/agent-launch";
import {
  DELEGATION_ISSUE_TIMEOUT_MS,
  canConduct,
  claudeConductorArgs,
  claudeMcpConfig,
  codexConductorArgs,
  delegatedLaunchArgs,
  delegationOf,
  orchestratorOf,
  parseDelegationServer,
  type TerminalSessionDelegationFields,
} from "./terminal-agent-delegation";
import { parseTerminalRow, type TerminalRow } from "./terminal-agent-input";
import {
  readStartupScreen,
  readTurnScreen,
  screenQuestion,
  trustRootFromGit,
  trustTarget,
  type StartupScreen,
  type TrustScreen,
  type TrustTarget,
} from "./terminal-trust-screen";
import { parseDiffScope, type DiffScope } from "../../shared/turn-diff";
import { resolveTranscriptBodyArtifact } from "../../shared/transcript-body-preview";
import {
  checkedPullRequestInput,
  type PullRequestInput,
  type PullRequestQuery,
  type PullRequestStatus,
} from "../../shared/pull-request";
import type { GithubPullSummary } from "../../shared/repo-ipc";
import {
  isTerminalSessionId,
  type AgentAvailability,
  type TerminalSessionCreateInput,
  type TerminalSessionRecord,
} from "../../shared/terminal-ipc";
import {
  activityOf,
  sessionStatusOf,
  type ActivityCategory,
  type TerminalFacts,
} from "../../core/herdr-core/agent-status";
import { Osc7501Scanner, type Osc7501Report } from "../../core/mesh/osc-7501";
import { confirmed, type NativeConfirm } from "./native-confirm";
import { resolvePosixPath } from "./native-session-worktree";
import { NativeTurnBaselines } from "./native-turn-diff";
import {
  DEFER_TO_TERMINAL_OPTION,
  TerminalApprovals,
  type HookChannel,
  type TerminalCommandRules,
} from "./terminal-agent-approvals";
import {
  claudeCompletedAnswer,
  claudeMayLeaveWork,
  claudeStartsBackground,
  transcriptTurnState,
  type TurnState,
  codexCompletedAnswer,
  readTranscriptTail,
  TurnLedger,
  type CompletedAnswer,
} from "./terminal-agent-answers";
import {
  CODEX_SILENT_DETAIL,
  codexHookedArgv,
  codexLaunchHooks,
  codexStartupDetail,
  judgeCodexHook,
  type CodexHookLister,
} from "./terminal-agent-codex";
import {
  TerminalTranscripts,
  type NativeTranscriptSyncer,
  type TranscriptLocation,
  type TranscriptReader,
} from "./terminal-agent-transcripts";

export const CLAUDE_APPROVAL_MIN_VERSION = "2.1.331";
export const OMP_APPROVAL_MIN_VERSION = "19.1.1";
const READY_TIMEOUT_MS = 10 * 60_000;
const READY_POLL_MS = 500;
const LIST_RETRY_MAX_MS = 10_000;
const CODEX_SILENT_MS = 60_000;
const STARTUP_WINDOW_MS = 60_000;
const ARROW_UP = "\x1b[A";
const ARROW_DOWN = "\x1b[B";
const TRUST_ATTEMPTS = 3;
const TRUST_CONFIRM_MS = 3_000;
const TRUST_DECLINED_DETAIL = "폴더를 신뢰하지 않아 세션을 시작하지 않았습니다.";
const ASKING_DETAIL = "터미널에서 확인 창에 먼저 답해 주세요.";
const SCREEN_SETTLE_MS = 200;
const DIALOG_STEADY_MS = 1_500;
const INTERRUPT_KEY = "\x1b";
const INTERRUPT_CTRL_C = "\x03";
const OMP_LOCATE_MS = 2000;
const OMP_LOCATE_MAX_BACKOFF_MS = 15_000;
const OMP_LOCATE_KNOWN_MS = 10_000;
const OMP_LOCATE_ACTIVE_MS = 30_000;
const OMP_ACTIVE_WINDOW_MS = 60_000;
const EMPTY_PAGE: TranscriptPage = { items: [], hasMoreBefore: false, hasMoreAfter: false, requests: [] };

export function versionAtLeast(version: string | undefined, minimum: string): boolean {
  const parse = (text: string) => (/(\d+)\.(\d+)\.(\d+)/u.exec(text) ?? []).slice(1).map(Number);
  const have = version ? parse(version) : [];
  const want = parse(minimum);
  if (have.length !== 3) return false;
  for (let index = 0; index < 3; index += 1)
    if (have[index] !== want[index]) return have[index]! > want[index]!;
  return true;
}

export function timestampMs(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function recentLabel(timestamp: string, nowMs: number): string {
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return "now";
  const elapsed = Math.max(0, nowMs - parsed);
  if (elapsed < 60_000) return "now";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
  return `${Math.floor(elapsed / 86_400_000)}d`;
}

function baseName(value: string): string {
  const trimmed = value.replace(/\/+$/u, "");
  const index = trimmed.lastIndexOf("/");
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function numeric(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function backgroundedCommand(response: unknown): boolean {
  return typeof response === "object" && response !== null && "backgroundTaskId" in response;
}

function pendingWork(payload: Record<string, unknown>): boolean {
  return [payload.background_tasks, payload.session_crons].some((list) => Array.isArray(list) && list.length > 0);
}

export function sessionOfToolId(toolId: string): string | undefined {
  return /^(terminal-[A-Za-z0-9-]+)[:/]/u.exec(toolId)?.[1];
}

export function pushDestination(git: { branch: string; upstream?: string }): {
  destination: string;
  firstPush: boolean;
} {
  if (git.upstream && git.upstream.slice(git.upstream.indexOf("/") + 1) === git.branch)
    return { destination: git.upstream, firstPush: false };
  return { destination: `origin/${git.branch}`, firstPush: true };
}

export function managedWorktreePath(record: Pick<TerminalSessionRecord, "workspace" | "worktree"> | undefined): string | undefined {
  const worktree = record?.worktree;
  if (!record || !worktree?.managed || resolvePosixPath(record.workspace) !== resolvePosixPath(worktree.path))
    return undefined;
  return worktree.path;
}

export class TerminalSessionUnsupportedError extends Error {
  readonly code = "unsupported";
  readonly operation: string;
  readonly sessionId: string;

  constructor(operation: string, sessionId: string) {
    super(`This session does not support ${operation}`);
    this.name = "AgentUnsupportedError";
    this.operation = operation;
    this.sessionId = sessionId;
  }
}

export interface HookMessage {
  event: string;
  session?: string;
  payload: Record<string, unknown>;
}

export interface TerminalHookPaths {
  claudeSettingsPath: string;
  ompExtensionPath: string;
  relayPath?: string;
}

export interface TerminalLaunchPlan {
  argv: string[];
  env: Record<string, string>;
  agentSessionRef?: string;
  hooked: boolean;
}

export interface TerminalAgentGit {
  diff(sessionId: string, workspace: string): Promise<DiffSnapshot>;
  status(workspace: string): Promise<GitStatusSnapshot>;
  stage(workspace: string, paths: string[]): Promise<GitStatusSnapshot>;
  unstage(workspace: string, paths: string[]): Promise<GitStatusSnapshot>;
  commit(workspace: string, message: string): Promise<GitStatusSnapshot>;
  push(workspace: string): Promise<GitStatusSnapshot>;
  toplevel(workspace: string): Promise<string>;
  commonDir?(workspace: string): Promise<string>;
  findPull(workspace: string): Promise<unknown>;
  createPull(workspace: string, title: string, body: string, confirmed?: unknown): Promise<unknown>;
}

export interface OmpLocateRequest {
  workspace: string;
  sinceMs: number;
  pid?: number;
  knownPath?: string;
  exclude: string[];
}

export interface OmpLocateResult {
  path: string;
  id?: string;
}

export interface ClaudeRecoveredSession {
  sessionId: string;
  transcriptPath?: string;
}

export interface TerminalScreen {
  lines: string[];
  generation: number;
  outputSeq: number;
}

type DialogCard = { kind: "dialog"; pinned?: string; steady?: boolean };

interface Reattached {
  cols?: number;
  rows?: number;
  screen: "unread" | "asking" | "clear";
  attachTried?: true;
  asked: number;
  applied: number;
}

type StartupCard = { kind: "trust"; id: string; target: TrustTarget; question: string } | DialogCard;

type TrustLook =
  | { screen: TrustScreen; expect: { generation: number; seq: number; output: number } }
  | "gone"
  | "unsure";

function sameTarget(one: TrustTarget, other: TrustTarget): boolean {
  return one.path === other.path && one.repository === other.repository && one.workspace === other.workspace;
}

export interface TerminalAgentControllerOptions {
  readScreen?(sessionId: string): Promise<TerminalScreen | undefined>;
  confirmTerminal?(sessionId: string, data: string, expect: { generation: number; seq: number; output: number }): Promise<boolean>;
  coversHome?(path: string): Promise<boolean | undefined>;
  resubmitTerminal?(sessionId: string, expect: { generation: number; seq: number }): Promise<boolean>;
  screenSettleMs?: number;
  dialogSteadyMs?: number;
  startupWindowMs?: number;
  get(sessionId: string): TerminalSessionRecord | undefined;
  list(): readonly TerminalSessionRecord[];
  reportAgentSession(sessionId: string, patch: { agentSessionRef?: string; transcriptPath?: string }): void;
  reportStatus?(sessionId: string, status: SessionStatus): void;
  detect(kind: AgentKindId): Promise<AgentAvailability>;
  writeTerminal(sessionId: string, data: string): Promise<void>;
  sendTerminal(sessionId: string, text: string): Promise<void>;
  startTerminal?(record: TerminalSessionRecord): Promise<void>;
  attachTerminal?(record: TerminalSessionRecord, size: { cols?: number; rows?: number }): Promise<void>;
  killTerminal(sessionId: string): Promise<void>;
  listTerminals(): Promise<unknown>;
  startHooks(): Promise<TerminalHookPaths>;
  replyHook(channel: number, answer: string): Promise<void>;
  listenHooks(handler: (payload: unknown) => void): Promise<() => void>;
  readTranscript: TranscriptReader;
  syncTranscript?: NativeTranscriptSyncer;
  forgetTranscript?(sessionId: string): void;
  git: TerminalAgentGit;
  confirm: NativeConfirm;
  createSession?(input: TerminalSessionCreateInput & TerminalSessionDelegationFields): Promise<AgentSession>;
  sendTerminalIfUnchanged?(sessionId: string, text: string, expect: { generation: number; seq: number }): Promise<boolean>;
  issueDelegationServer?(sessionId: string): Promise<unknown>;
  ready?(): Promise<void>;
  saveDelegationConfig?(sessionId: string, content: string): Promise<unknown>;
  saveReadWorkerSettings?(sessionId: string, workspace: string): Promise<unknown>;
  renameSession?(sessionId: string, title: string): Promise<void>;
  deleteSession?(sessionId: string): Promise<SessionRemovalResult | void>;
  confirmSessionRemoval?(sessionId: string): Promise<boolean>;
  previewFile?(workspace: string, filePath: string): Promise<GeneratedFilePreview>;
  listWorkspaceFiles?(workspace: string): Promise<WorkspaceFileIndex>;
  locateOmpSession?(request: OmpLocateRequest): Promise<OmpLocateResult | undefined>;
  recoverClaudeSession?(pid: number, workspace: string): Promise<ClaudeRecoveredSession | undefined>;
  listCodexHooks?: CodexHookLister;
  turnBaselines?: NativeTurnBaselines;
  commandRules?: TerminalCommandRules;
  readiness?: { timeoutMs?: number; pollMs?: number; silentMs?: number };
  transcripts?: { pollMs?: number; initialBytes?: number };
  now?: () => number;
  newRef?: () => string;
  log?(message: string, error?: unknown): void;
}

export type TerminalAgentSignal =
  | { type: "submitted"; sessionId: string; turnId?: string; prompt?: string }
  | { type: "completed"; sessionId: string; turnId?: string; answer?: string; background?: boolean }
  | { type: "interrupted"; sessionId: string; turnId?: string }
  | { type: "error"; sessionId: string }
  | { type: "working"; sessionId: string }
  | { type: "input"; sessionId: string; key: "submit" | "escape" | "text" }
  | { type: "exited"; sessionId: string; exitCode: number; killed: boolean };

export type TerminalLaunchState =
  | { state: "missing" }
  | { state: "stopped" }
  | { state: "exited"; exitCode: number }
  | { state: "live"; reported: boolean; ready: boolean; hooked: boolean; blocked?: string; startup: boolean };

const STOP_CONFIRM_MS = 5_000;
const SCANNED_BYTES = 4 * 1024 * 1024;

class NativeHookChannel implements HookChannel {
  private done = false;
  private readonly listeners: (() => void)[] = [];
  readonly id: number;
  private readonly send: (channel: number, answer: string) => Promise<void>;

  constructor(id: number, send: (channel: number, answer: string) => Promise<void>) {
    this.id = id;
    this.send = send;
  }

  reply(answer: string): void {
    if (this.done) return;
    void this.send(this.id, answer).catch(() => undefined);
    this.close();
  }

  get closed(): boolean {
    return this.done;
  }

  onClose(listener: () => void): void {
    if (this.done) listener();
    else this.listeners.push(listener);
  }

  close(): void {
    this.done = true;
    for (const listener of this.listeners.splice(0)) listener();
  }
}

function statusOfReport(report: Osc7501Report): NonNullable<TerminalFacts["status"]> {
  switch (report.state) {
    case "needs_you":
      return {
        state: "blocked",
        kind: report.kind ?? "permission",
        ...(report.msg ? { msg: report.msg } : {}),
        ...(report.id ? { id: report.id } : {}),
      };
    case "working":
      return { state: "working" };
    case "done":
      return { state: "done" };
    case "error":
      return { state: "error" };
    default:
      return { state: "idle" };
  }
}

function statusObject(value: unknown): NonNullable<TerminalFacts["status"]> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const state = text(raw.state);
  if (!state) return undefined;
  return {
    state,
    ...(typeof raw.kind === "string" || raw.kind === null ? { kind: raw.kind } : {}),
    ...(typeof raw.msg === "string" ? { msg: raw.msg } : {}),
    ...(typeof raw.id === "string" ? { id: raw.id } : {}),
  };
}

function recoveredStatus(status: SessionStatus | undefined): NonNullable<TerminalFacts["status"]> | undefined {
  if (status === "running") return { state: "working" };
  if (status === "failed") return { state: "error" };
  if (status === "idle" || status === "waiting") return { state: "idle" };
  return undefined;
}

function sendable(facts: TerminalFacts | undefined): boolean {
  return facts?.state === "live" && facts.reported;
}

function codexLocation(record: TerminalSessionRecord): TranscriptLocation | undefined {
  const { agentSessionRef: ref, transcriptPath: path } = record;
  if (!path || (ref && !baseName(path).endsWith(`${ref}.jsonl`))) return undefined;
  return { format: "codex", path };
}

interface CodexState {
  ref?: string;
  cwd?: string;
  live: boolean;
  terminal?: NonNullable<TerminalFacts["status"]>;
  held: boolean;
  holding: number;
  completing?: boolean;
}

export class TerminalAgentController {
  private readonly codex = new Map<string, CodexState>();
  private readonly signalListeners = new Set<(signal: TerminalAgentSignal) => void>();
  private readonly firstMessages = new Map<string, (text: string) => Promise<MessageDelivery>>();
  private readonly startups = new Map<string, "launching" | "failed" | "cancelled">();
  private readonly screens = new Map<string, StartupCard>();
  private readonly carded = new Set<string>();
  private readonly answering = new Set<string>();
  private readonly inspections = new Map<string, { asked: number; applied: number }>();
  private readonly worked = new Set<string>();
  private readonly startupTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly screenTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly dialogTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly announcedDialogs = new Map<string, Set<string>>();
  private readonly permissionModes = new Map<string, string>();
  private readonly turns = new TurnLedger();
  private readonly backgroundWork = new Set<string>();
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  private readonly facts = new Map<string, TerminalFacts>();
  private readonly statuses = new Map<string, SessionStatus>();
  private readonly unread = new Set<string>();
  private readonly directories = new Map<string, SessionDirectory>();
  private readonly revisions = new Map<string, number>();
  private readonly ending = new Set<string>();
  private readonly killing = new Set<string>();
  private readonly generations = new Map<string, number>();
  private readonly scanners = new Map<string, Osc7501Scanner>();
  private readonly reportedByTerminal = new Set<string>();
  private readonly approvalHooked = new Set<string>();
  private readonly channels = new Map<number, NativeHookChannel>();
  private readonly processes = new Map<string, { pid?: number; createdMs?: number }>();
  private readonly launchedAt = new Map<string, number>();
  private readonly ompLocations = new Map<
    string,
    { location: TranscriptLocation | undefined; sessionId?: string; at: number; nextAt: number; misses: number }
  >();
  private readonly ompTranscriptUpdatedAt = new Map<string, number>();
  private readonly turnBaselines: NativeTurnBaselines;
  private readonly approvals: TerminalApprovals;
  private readonly transcripts: TerminalTranscripts;
  private readonly now: () => number;
  private readonly log: (message: string, error?: unknown) => void;
  private hooks: Promise<TerminalHookPaths | undefined> | undefined;
  private hookPaths: TerminalHookPaths | undefined;
  private starting: Promise<void> | undefined;
  private unlisten: (() => void) | undefined;
  private disposed = false;
  private terminalsKnown = false;
  private readonly reattached = new Map<string, Reattached>();
  private readonly reattachTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private markListed: () => void = () => undefined;
  private readonly listed = new Promise<void>((resolve) => {
    this.markListed = resolve;
  });
  private listRetry?: ReturnType<typeof setTimeout>;
  private readonly options: TerminalAgentControllerOptions;

  constructor(options: TerminalAgentControllerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message, error) => console.error(`terminal agents: ${message}`, error ?? ""));
    this.turnBaselines = options.turnBaselines ?? new NativeTurnBaselines();
    this.approvals = new TerminalApprovals({
      ...(options.commandRules ? { commandRules: options.commandRules } : {}),
      workspaceOf: (sessionId) => {
        const record = this.options.get(sessionId);
        const escapes = record?.agentKind === "codex" && delegationOf(record)?.access === "read";
        return escapes ? undefined : record?.workspace;
      },
      lastRowId: (sessionId) => this.transcripts.lastRowId(sessionId),
      changed: (sessionId) => {
        this.transcripts.refresh(sessionId);
        this.settleCodexHold(sessionId);
      },
      now: this.now,
    });
    this.transcripts = new TerminalTranscripts({
      locate: async (sessionId) => this.transcriptLocation(sessionId),
      read: options.readTranscript,
      ...(options.syncTranscript ? { syncNative: options.syncTranscript } : {}),
      ...(options.forgetTranscript ? { forgetNative: options.forgetTranscript } : {}),
      emit: (event) => this.emit(event),
      overlay: (sessionId) => this.approvals.overlay(sessionId),
      ended: (sessionId) => this.terminalEnded(sessionId),
      onRows: (sessionId, rows) => {
        this.approvals.noteRows(sessionId, rows);
        if (rows.length > 0) this.ompTranscriptUpdatedAt.set(sessionId, this.now());
      },
      onDirectory: (sessionId, cwd) => this.noteDirectory(sessionId, cwd),
      ...(options.transcripts?.pollMs !== undefined ? { pollMs: options.transcripts.pollMs } : {}),
      ...(options.transcripts?.initialBytes !== undefined ? { initialBytes: options.transcripts.initialBytes } : {}),
      log: (message, error) => this.log(message, error),
    });
  }

  onEvent(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  start(): Promise<void> {
    this.starting ??= (async () => {
      await this.options.ready?.();
      this.turnBaselines.seed(this.options.list().map((record) => this.row(record)));
      await this.ensureHooks();
      await this.reconcile();
    })().catch((error: unknown) => this.log("could not start", error));
    return this.starting;
  }

  async terminalsListed(): Promise<void> {
    await this.start();
    await this.listed;
  }

  async listSessions(): Promise<AgentSession[]> {
    await this.options.ready?.().catch((error: unknown) => this.log("could not load the sessions", error));
    const rows = this.options.list().map((record) => this.row(record));
    this.turnBaselines.seed(rows);
    return rows;
  }

  async sessionMissing(sessionId: string): Promise<boolean> {
    await this.options.ready?.();
    return this.options.get(sessionId) === undefined;
  }

  hiddenFromRemote(sessionId: string): boolean {
    const record = this.options.get(sessionId);
    return record !== undefined && (record.agentKind ?? "shell") === "shell";
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    if (!this.options.createSession) throw new TerminalSessionUnsupportedError("creating sessions", "");
    return this.options.createSession({
      title: input.title ?? "",
      workspace: input.workspace,
      isolation: input.isolation,
      ...(input.agentKind ? { agentKind: input.agentKind } : {}),
      ...(input.launch ? { launch: input.launch } : {}),
      ...(input.worktreeBranch ? { worktreeBranch: input.worktreeBranch } : {}),
      ...(input.delegation ? { delegation: input.delegation } : {}),
      ...(input.orchestrator ? { orchestrator: true } : {}),
    });
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    this.gitRecord(sessionId);
    if (!this.options.renameSession) throw new TerminalSessionUnsupportedError("renaming", sessionId);
    await this.options.renameSession(sessionId, title);
  }

  async deleteSession(sessionId: string): Promise<SessionRemovalResult | void> {
    this.gitRecord(sessionId);
    if (!this.options.deleteSession) throw new TerminalSessionUnsupportedError("deleting", sessionId);
    return this.options.deleteSession(sessionId);
  }

  async confirmSessionRemoval(sessionId: string): Promise<boolean> {
    this.gitRecord(sessionId);
    if (!this.options.confirmSessionRemoval) return false;
    return this.options.confirmSessionRemoval(sessionId);
  }

  hooksListening(): boolean {
    return this.hookPaths !== undefined;
  }

  row(record: TerminalSessionRecord): AgentSession {
    const agentKind = record.agentKind ?? "shell";
    const startup = this.startupOf(record);
    const card = startup === "needs-answer" ? this.screens.get(record.id) : undefined;
    const agent = agentCatalogEntry(agentKind);
    const folder = baseName(record.workspace) || record.workspace;
    const revision = this.revisions.get(record.id);
    return {
      id: record.id,
      title: record.title,
      subtitle: agentKind === "shell" ? folder : `${agent.name} · ${folder}`,
      workspace: record.workspace,
      runtime: "herdr",
      status:
        agentKind === "shell" || startup === "cancelled"
          ? "idle"
          : startup === "failed"
            ? "failed"
            : card?.kind === "trust" || card?.steady
              ? "waiting"
              : (this.statuses.get(record.id) ?? "idle"),
      ...(startup ? { terminalStartup: startup } : {}),
      ...(card?.kind === "trust" ? { trustPrompt: { id: card.id, ...card.target } } : {}),
      ...(revision !== undefined ? { runRevision: revision } : {}),
      updatedAt: recentLabel(record.createdAt, this.now()),
      updatedAtMs: timestampMs(record.createdAt),
      pinned: false,
      unread: this.unread.has(record.id),
      accent: "#56d4dd",
      ownership: "gajae",
      attachment: "attached",
      agentKind,
      ...(orchestratorOf(record) ? { orchestrator: true } : {}),
      surfaces: agent.chatRuntime ? ["terminal"] : [...agent.surfaces],
      capabilities: this.capabilities(record),
      ...(record.worktree ? { worktree: { ...record.worktree } } : {}),
      ...(this.directories.has(record.id) ? { currentDirectory: { ...this.directories.get(record.id)! } } : {}),
      ...(record.machineId ? { machineId: record.machineId } : {}),
      ...(record.machineName ? { machineName: record.machineName } : {}),
      ...(record.terminalAddress ? { terminalAddress: record.terminalAddress } : {}),
    } as AgentSession;
  }

  created(record: TerminalSessionRecord): AgentSession {
    const session = this.row(record);
    this.emit({ type: "session.created", session });
    return session;
  }

  renamed(sessionId: string): void {
    this.emitUpdated(sessionId);
  }

  deleted(sessionId: string): void {
    this.forget(sessionId);
    this.emit({ type: "session.deleted", sessionId });
  }

  noteKilling(sessionIds: readonly string[]): void {
    for (const sessionId of sessionIds) {
      this.killing.add(sessionId);
      this.ending.add(sessionId);
    }
  }

  forget(sessionId: string): void {
    this.facts.delete(sessionId);
    this.statuses.delete(sessionId);
    this.revisions.delete(sessionId);
    this.unread.delete(sessionId);
    this.directories.delete(sessionId);
    this.ending.delete(sessionId);
    this.killing.delete(sessionId);
    this.generations.delete(sessionId);
    this.scanners.delete(sessionId);
    this.reportedByTerminal.delete(sessionId);
    this.approvalHooked.delete(sessionId);
    this.processes.delete(sessionId);
    this.launchedAt.delete(sessionId);
    this.ompLocations.delete(sessionId);
    this.ompTranscriptUpdatedAt.delete(sessionId);
    this.approvals.forget(sessionId);
    this.transcripts.forget(sessionId);
    this.codex.delete(sessionId);
    this.turns.forget(sessionId);
    this.backgroundWork.delete(sessionId);
    this.firstMessages.delete(sessionId);
    this.permissionModes.delete(sessionId);
    this.startups.delete(sessionId);
    this.screens.delete(sessionId);
    this.carded.delete(sessionId);
    this.announcedDialogs.delete(sessionId);
    this.dropReattached(sessionId);
    this.answering.delete(sessionId);
    this.inspections.delete(sessionId);
    this.worked.delete(sessionId);
    this.clearStartupTimers(sessionId);
  }

  async prepareLaunch(record: TerminalSessionRecord): Promise<TerminalLaunchPlan> {
    const agentKind = record.agentKind ?? "shell";
    if (agentKind === "shell") return { argv: [], env: {}, hooked: false };
    if (agentKind === "gjc") throw new Error("GJC runs in the chat, not in a terminal session");
    const agent = await this.options.detect(agentKind);
    if (!agent.installed || !agent.binary) throw new Error(`${agent.name}: ${agent.reason ?? "not installed"}`);
    const env = { GAJAE_SESSION_ID: record.id };
    const delegation = delegationOf(record);
    const options =
      delegation && (agentKind === "claude" || agentKind === "codex")
        ? delegatedLaunchArgs(agentKind, record.launch, delegation.access)
        : launchArgs(agentKind, record.launch);
    if (agentKind === "omp") {
      const hooks = await this.ensureHooks();
      const extension =
        hooks && versionAtLeast(agent.version, OMP_APPROVAL_MIN_VERSION) ? hooks.ompExtensionPath : undefined;
      const transcript = record.transcriptPath;
      const resume =
        transcript !== undefined && (await this.transcriptExists({ format: "omp", path: transcript }, true));
      return {
        argv: [
          agent.binary,
          ...(extension ? ["-e", extension] : []),
          ...(resume ? ["--resume", transcript] : []),
          ...options,
        ],
        env,
        hooked: Boolean(extension),
      };
    }
    if (agentKind === "codex") return this.prepareCodex(record, agent.binary, options, env);
    if (agentKind !== "claude") return { argv: [agent.binary, ...options], env, hooked: false };
    const hooks = await this.ensureHooks();
    const known = record.agentSessionRef;
    const location: TranscriptLocation | undefined = known
      ? record.transcriptPath
        ? { format: "claude", path: record.transcriptPath }
        : { format: "claude", claudeCwd: record.workspace, claudeSession: known }
      : undefined;
    const resume =
      known !== undefined &&
      location !== undefined &&
      (await this.transcriptExists(location, record.transcriptPath !== undefined));
    const agentSessionRef = known ?? (this.options.newRef ?? (() => crypto.randomUUID()))();
    const settings = delegation?.access === "read" ? await this.readWorkerSettings(record) : hooks?.claudeSettingsPath;
    const conductor = await this.conductorArgs(record, "claude");
    return {
      argv: [
        agent.binary,
        ...(resume ? ["--resume", agentSessionRef] : ["--session-id", agentSessionRef]),
        ...(settings ? ["--settings", settings] : []),
        ...conductor,
        ...options,
      ],
      env,
      agentSessionRef,
      hooked: Boolean(hooks?.claudeSettingsPath) && versionAtLeast(agent.version, CLAUDE_APPROVAL_MIN_VERSION),
    };
  }

  private async prepareCodex(
    record: TerminalSessionRecord,
    binary: string,
    options: string[],
    env: Record<string, string>,
  ): Promise<TerminalLaunchPlan> {
    const relay = (await this.ensureHooks())?.relayPath;
    const flags =
      relay && this.options.listCodexHooks
        ? await codexLaunchHooks(
            this.options.listCodexHooks,
            binary,
            record.id,
            relay,
            record.workspace,
            (message, error) => this.log(message, error),
          )
        : undefined;
    const ref = record.agentSessionRef;
    const location = ref ? codexLocation(record) : undefined;
    const resume = location && (await this.transcriptExists(location, false)) ? ref : undefined;
    const conductor = await this.conductorArgs(record, "codex");
    return {
      argv: [binary, ...(resume ? ["resume", resume] : []), ...(flags?.args ?? []), ...conductor, ...options],
      env,
      hooked: Boolean(flags),
      ...(resume ? { agentSessionRef: resume } : {}),
    };
  }

  private async readWorkerSettings(record: TerminalSessionRecord): Promise<string> {
    const saved = await this.options.saveReadWorkerSettings?.(record.id, record.workspace);
    const path = saved && typeof saved === "object" ? (saved as { path?: unknown }).path : undefined;
    if (typeof path !== "string" || !path.startsWith("/")) throw new Error("읽기 전용 워커 설정을 저장하지 못했습니다");
    return path;
  }

  private async conductorArgs(record: TerminalSessionRecord, kind: "claude" | "codex"): Promise<string[]> {
    const issue = this.options.issueDelegationServer;
    if (!orchestratorOf(record) || !canConduct(record.agentKind) || !issue) return [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("The delegation server took too long")), DELEGATION_ISSUE_TIMEOUT_MS);
    });
    const prepare = async (): Promise<string[]> => {
      const server = parseDelegationServer(await issue(record.id));
      if (!server) throw new Error("The delegation server description is invalid");
      if (kind === "codex") return codexConductorArgs(server);
      const saved = await this.options.saveDelegationConfig?.(record.id, claudeMcpConfig(server));
      const path = saved && typeof saved === "object" ? (saved as { path?: unknown }).path : undefined;
      if (typeof path !== "string" || !path.startsWith("/")) throw new Error("The delegation config could not be saved");
      return claudeConductorArgs(path);
    };
    try {
      return await Promise.race([prepare(), late]);
    } catch (error) {
      this.log(`could not give ${record.id} its delegation tools`, error);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  onSignal(listener: (signal: TerminalAgentSignal) => void): () => void {
    this.signalListeners.add(listener);
    return () => {
      this.signalListeners.delete(listener);
    };
  }

  private signal(signal: TerminalAgentSignal): void {
    for (const listener of [...this.signalListeners]) {
      try {
        listener(signal);
      } catch (error) {
        this.log("delegation listener failed", error);
      }
    }
  }

  holdFirstMessage(sessionId: string, deliver: (text: string) => Promise<MessageDelivery>): () => void {
    this.firstMessages.set(sessionId, deliver);
    return () => {
      if (this.firstMessages.get(sessionId) === deliver) this.firstMessages.delete(sessionId);
    };
  }

  launchState(sessionId: string): TerminalLaunchState {
    const record = this.options.get(sessionId);
    if (!record) return { state: "missing" };
    const facts = this.facts.get(sessionId);
    if (facts?.state === "finished") return { state: "exited", exitCode: facts.exitCode ?? 0 };
    if (facts?.state !== "live") return { state: "stopped" };
    const codex = record.agentKind === "codex";
    const status = facts.status;
    const startup = codex && status?.state === "blocked" ? codexStartupDetail(status.id) : undefined;
    const blocked = status?.state === "blocked" ? startup || status.msg || status.kind || "blocked" : undefined;
    const idle = this.statuses.get(sessionId) === "idle" || (codex && status?.state === "error");
    return {
      state: "live",
      reported: facts.reported,
      ready: blocked === undefined && idle && this.capabilities(record).send,
      hooked: this.approvalHooked.has(sessionId),
      startup: Boolean(startup),
      ...(blocked !== undefined ? { blocked } : {}),
    };
  }

  async ensureTerminal(sessionId: string): Promise<void> {
    const record = this.options.get(sessionId);
    if (!record || this.facts.get(sessionId)?.state === "live") return;
    if (!this.options.startTerminal) throw new Error("The agent's terminal is not running: open its terminal first");
    await this.options.startTerminal(record);
  }

  async startInBackground(sessionId: string): Promise<void> {
    const record = this.options.get(sessionId);
    if (!record || (record.agentKind ?? "shell") === "shell") return;
    this.startups.set(sessionId, "launching");
    this.publishStartup(sessionId);
    try {
      await this.ensureTerminal(sessionId);
      this.startups.delete(sessionId);
      this.publishStartup(sessionId);
    } catch (error) {
      this.startups.set(sessionId, "failed");
      this.publishStartup(sessionId);
      this.announceActivity(sessionId, "failed");
      throw error;
    }
  }

  async answerTrust(sessionId: string, promptId: string, decision: TrustDecision): Promise<TrustAnswer> {
    const card = this.screens.get(sessionId);
    if (card?.kind !== "trust" || card.id !== promptId || this.answering.has(sessionId)) return "stale";
    this.answering.add(sessionId);
    try {
      return decision === "trust" ? await this.acceptTrust(sessionId) : await this.declineTrust(sessionId);
    } finally {
      this.answering.delete(sessionId);
      this.watchScreen(sessionId);
    }
  }

  private async acceptTrust(sessionId: string): Promise<TrustAnswer> {
    let pressed = await this.pressOnTrust(sessionId, (screen) =>
      screen.selected === "trust" ? "\r" : screen.toward === "up" ? ARROW_UP : ARROW_DOWN,
    );
    if (typeof pressed === "object" && pressed.key !== "\r") {
      const moved = await this.seeWithin(
        sessionId,
        pressed.output,
        (found) => found?.kind === "trust" && found.selected === "trust",
      );
      if (!moved) return this.leaveTrustToHost(sessionId);
      pressed = await this.pressOnTrust(sessionId, (screen) => (screen.selected === "trust" ? "\r" : undefined));
    }
    if (pressed === "gone") return this.dropTrustCard(sessionId);
    if (pressed === "unsure") return this.leaveTrustToHost(sessionId);
    if (!(await this.seeWithin(sessionId, pressed.output, (found) => found?.kind !== "trust")))
      return this.leaveTrustToHost(sessionId);
    this.closeCard(sessionId);
    return "trusted";
  }

  private async declineTrust(sessionId: string): Promise<TrustAnswer> {
    const look = await this.lookForTrust(sessionId);
    if (look === "gone") return this.dropTrustCard(sessionId);
    if (look === "unsure") return this.leaveTrustToHost(sessionId);
    const row = await this.terminalRow(sessionId);
    if (row?.generation !== look.expect.generation || row.input?.seq !== look.expect.seq) return "stale";
    this.startups.set(sessionId, "cancelled");
    this.firstMessages.delete(sessionId);
    this.screens.delete(sessionId);
    this.publishStartup(sessionId);
    try {
      await this.stopTerminal(sessionId);
    } catch (error) {
      this.startups.delete(sessionId);
      this.publishStartup(sessionId);
      throw error;
    }
    return "cancelled";
  }

  private async pressOnTrust(
    sessionId: string,
    keyFor: (screen: TrustScreen) => string | undefined,
  ): Promise<{ key: string; output: number } | "gone" | "unsure"> {
    for (let attempt = 0; attempt < TRUST_ATTEMPTS; attempt += 1) {
      const look = await this.lookForTrust(sessionId);
      if (typeof look === "string") return look;
      const key = keyFor(look.screen);
      if (!key || !this.options.confirmTerminal) return "unsure";
      if (await this.options.confirmTerminal(sessionId, key, look.expect)) return { key, output: look.expect.output };
    }
    return "unsure";
  }

  private async seeWithin(
    sessionId: string,
    after: number,
    expected: (found: StartupScreen | undefined) => boolean,
  ): Promise<boolean> {
    const kind = this.options.get(sessionId)?.agentKind;
    if (kind !== "claude" && kind !== "codex") return false;
    const deadline = this.now() + TRUST_CONFIRM_MS;
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, this.options.screenSettleMs ?? SCREEN_SETTLE_MS));
      const screen = await this.options.readScreen?.(sessionId);
      if (screen && screen.outputSeq !== after && expected(readStartupScreen(kind, screen.lines))) return true;
      if (this.disposed || this.now() >= deadline) return false;
    }
  }

  private async lookForTrust(sessionId: string): Promise<TrustLook> {
    const record = this.options.get(sessionId);
    const kind = record?.agentKind;
    if (!record || (kind !== "claude" && kind !== "codex") || !this.asksAtStartup(sessionId)) return "gone";
    const row = await this.terminalRow(sessionId);
    if (!row?.running) return "gone";
    const screen = await this.options.readScreen?.(sessionId);
    if (!screen || !row.input || screen.generation !== row.generation) return "unsure";
    const found = readStartupScreen(kind, screen.lines);
    if (!found) return "gone";
    if (found.kind !== "trust") return "unsure";
    const target = await this.trustTargetOf(sessionId, found);
    const card = this.screens.get(sessionId);
    if (!target || card?.kind !== "trust" || !sameTarget(card.target, target) || !this.codexAsksTrust(sessionId))
      return "unsure";
    return { screen: found, expect: { generation: row.generation, seq: row.input.seq, output: screen.outputSeq } };
  }

  private async trustTargetOf(sessionId: string, screen: TrustScreen): Promise<TrustTarget | undefined> {
    const record = this.options.get(sessionId);
    if (!record) return undefined;
    const repositoryRoot = screen.repository ? await this.repositoryRootOf(record.workspace) : undefined;
    const target = trustTarget(screen, { workspace: record.workspace, ...(repositoryRoot ? { repositoryRoot } : {}) });
    return target && (await this.sparesHome(target.path)) ? target : undefined;
  }

  private async sparesHome(path: string): Promise<boolean> {
    try {
      return (await this.options.coversHome?.(path)) === false;
    } catch {
      return false;
    }
  }

  private async repositoryRootOf(workspace: string): Promise<string | undefined> {
    try {
      const commonDir = await this.options.git.commonDir?.(workspace);
      return commonDir === undefined ? undefined : trustRootFromGit(commonDir);
    } catch {
      return undefined;
    }
  }

  private codexAsksTrust(sessionId: string): boolean {
    if (this.options.get(sessionId)?.agentKind !== "codex") return true;
    const facts = this.facts.get(sessionId);
    return !facts?.reported || facts.status?.id === "startup/trust";
  }

  private leaveTrustToHost(sessionId: string): TrustAnswer {
    const card = this.screens.get(sessionId);
    this.screens.set(sessionId, { kind: "dialog", steady: true, ...(card?.kind === "trust" ? { pinned: card.question } : {}) });
    this.publishStartup(sessionId);
    return "answer-on-host";
  }

  private dropTrustCard(sessionId: string): TrustAnswer {
    this.closeCard(sessionId);
    return "stale";
  }

  private removeCard(sessionId: string): boolean {
    this.disarmDialog(sessionId);
    return this.screens.delete(sessionId);
  }

  private closeCard(sessionId: string): void {
    const card = this.screens.get(sessionId);
    if (!card) return;
    this.removeCard(sessionId);
    if (card.kind === "trust") {
      this.launchedAt.set(sessionId, this.now());
      this.armStartupWindow(sessionId);
    }
    this.publishStartup(sessionId);
  }

  private startupOf(record: TerminalSessionRecord): TerminalStartup | undefined {
    if ((record.agentKind ?? "shell") === "shell") return undefined;
    const started = this.startups.get(record.id);
    if (started === "failed" || started === "cancelled") return started;
    const facts = this.facts.get(record.id);
    if (!facts) return started === "launching" ? "starting" : undefined;
    if (facts.state === "finished")
      return this.launchedAt.has(record.id) && !facts.reported && sessionStatusOf(facts) === "failed" ? "failed" : undefined;
    if (facts.state !== "live") return undefined;
    if (this.reattached.get(record.id)?.screen === "asking") return "needs-answer";
    if (!this.worked.has(record.id) && this.screens.has(record.id)) return "needs-answer";
    if (facts.reported) {
      if (facts.status?.state !== "blocked" || !codexStartupDetail(facts.status.id)) return undefined;
      const answered = facts.status.id === "startup/trust" && this.carded.has(record.id);
      return answered && this.withinStartupWindow(record.id) ? "starting" : "needs-answer";
    }
    return started === "launching" || this.withinStartupWindow(record.id) ? "starting" : undefined;
  }

  private withinStartupWindow(sessionId: string): boolean {
    const since = this.launchedAt.get(sessionId);
    return since !== undefined && this.now() - since < (this.options.startupWindowMs ?? STARTUP_WINDOW_MS);
  }

  private publishStartup(sessionId: string): void {
    this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 0) + 1);
    this.emitUpdated(sessionId);
  }

  private announceActivity(sessionId: string, category: ActivityCategory): void {
    const record = this.options.get(sessionId);
    if (!record) return;
    this.unread.add(sessionId);
    this.emitUpdated(sessionId);
    this.emit({ type: "session.activity", sessionId, title: record.title, unread: true, category });
  }

  private asksAtStartup(sessionId: string): boolean {
    const kind = this.options.get(sessionId)?.agentKind;
    const facts = this.facts.get(sessionId);
    return (
      (kind === "claude" || kind === "codex") &&
      facts?.state === "live" &&
      this.startups.get(sessionId) !== "cancelled" &&
      !this.worked.has(sessionId) &&
      (!facts.reported || facts.status?.state === "blocked")
    );
  }

  private watchScreen(sessionId: string): void {
    if (!this.options.readScreen) return;
    if (!this.asksAtStartup(sessionId)) {
      if (this.removeCard(sessionId)) this.publishStartup(sessionId);
      return;
    }
    if (this.screenTimers.has(sessionId)) return;
    this.screenTimers.set(
      sessionId,
      setTimeout(() => {
        this.screenTimers.delete(sessionId);
        void this.inspectScreen(sessionId).catch((error: unknown) => this.log("could not read the startup screen", error));
      }, this.options.screenSettleMs ?? SCREEN_SETTLE_MS),
    );
  }

  private async inspectScreen(sessionId: string): Promise<void> {
    const kind = this.options.get(sessionId)?.agentKind;
    const turns = this.inspections.get(sessionId) ?? { asked: 0, applied: 0 };
    this.inspections.set(sessionId, turns);
    const turn = (turns.asked += 1);
    const screen = await this.options.readScreen?.(sessionId);
    if (!kind || !screen) return;
    const found = readStartupScreen(kind, screen.lines);
    const target = found?.kind === "trust" ? await this.trustTargetOf(sessionId, found) : undefined;
    if (turn < turns.applied || this.disposed || this.answering.has(sessionId) || !this.asksAtStartup(sessionId)) return;
    turns.applied = turn;
    this.noteScreen(sessionId, found, target, screenQuestion(screen.lines));
  }

  private noteScreen(
    sessionId: string,
    found: StartupScreen | undefined,
    target: TrustTarget | undefined,
    question: string,
  ): void {
    if (!found) {
      this.closeCard(sessionId);
      return;
    }
    const current = this.screens.get(sessionId);
    if (current?.kind === "dialog" && current.pinned === question) return;
    const trust =
      this.options.confirmTerminal !== undefined && target !== undefined && this.codexAsksTrust(sessionId)
        ? target
        : undefined;
    if (!trust) {
      const card: DialogCard = current?.kind === "dialog" ? current : { kind: "dialog" };
      delete card.pinned;
      if (card !== current) {
        this.screens.set(sessionId, card);
        this.publishStartup(sessionId);
      }
      if (!card.steady || !this.announcedDialogs.get(sessionId)?.has(question)) this.armDialog(sessionId);
      return;
    }
    if (current?.kind === "trust" && sameTarget(current.target, trust)) return;
    this.removeCard(sessionId);
    this.screens.set(sessionId, { kind: "trust", id: crypto.randomUUID(), target: trust, question });
    this.publishStartup(sessionId);
    this.carded.add(sessionId);
    if (this.markAnnounced(sessionId, question)) this.announceAnswerNeeded(sessionId);
  }

  private armDialog(sessionId: string): void {
    if (this.dialogTimers.has(sessionId)) return;
    this.dialogTimers.set(
      sessionId,
      setTimeout(() => {
        this.dialogTimers.delete(sessionId);
        void this.settleDialog(sessionId).catch((error: unknown) => this.log("could not read the startup screen", error));
      }, this.options.dialogSteadyMs ?? DIALOG_STEADY_MS),
    );
  }

  private disarmDialog(sessionId: string): void {
    clearTimeout(this.dialogTimers.get(sessionId));
    this.dialogTimers.delete(sessionId);
  }

  private async settleDialog(sessionId: string): Promise<void> {
    const kind = this.options.get(sessionId)?.agentKind;
    const card = this.screens.get(sessionId);
    const screen = await this.options.readScreen?.(sessionId);
    if (card?.kind !== "dialog" || !kind || !screen || !readStartupScreen(kind, screen.lines)) return;
    if (this.disposed || this.screens.get(sessionId) !== card || !this.asksAtStartup(sessionId)) return;
    if (!card.steady) {
      card.steady = true;
      this.publishStartup(sessionId);
    }
    if (this.markAnnounced(sessionId, screenQuestion(screen.lines))) this.announceAnswerNeeded(sessionId);
  }

  private markAnnounced(sessionId: string, question: string): boolean {
    const announced = this.announcedDialogs.get(sessionId) ?? new Set<string>();
    this.announcedDialogs.set(sessionId, announced);
    if (announced.has(question)) return false;
    announced.add(question);
    return true;
  }

  private announceAnswerNeeded(sessionId: string): void {
    if (this.statuses.get(sessionId) === "waiting" || this.approvals.hasPending(sessionId)) return;
    this.announceActivity(sessionId, "permission");
  }

  private armStartupWindow(sessionId: string): void {
    clearTimeout(this.startupTimers.get(sessionId));
    this.startupTimers.set(
      sessionId,
      setTimeout(() => {
        this.startupTimers.delete(sessionId);
        const facts = this.facts.get(sessionId);
        if (facts?.state === "live" && (!facts.reported || facts.status?.state === "blocked")) this.publishStartup(sessionId);
      }, this.options.startupWindowMs ?? STARTUP_WINDOW_MS),
    );
  }

  private clearStartupTimers(sessionId: string): void {
    clearTimeout(this.startupTimers.get(sessionId));
    this.startupTimers.delete(sessionId);
    clearTimeout(this.screenTimers.get(sessionId));
    this.screenTimers.delete(sessionId);
    this.disarmDialog(sessionId);
  }

  private terminalEnded(sessionId: string): boolean {
    const facts = this.facts.get(sessionId);
    return facts ? facts.state === "finished" : this.terminalsKnown;
  }

  private holdsChat(sessionId: string): boolean {
    const held = this.reattached.get(sessionId);
    return held !== undefined && held.screen !== "clear";
  }

  private async mayBeAsking(record: TerminalSessionRecord): Promise<boolean> {
    if (record.agentKind !== "claude" && record.agentKind !== "codex") return false;
    if (record.agentStatus === "waiting" || record.agentStatus === "running") return true;
    const turn = await this.turnState(record.id).catch((error: unknown) => {
      this.log(`could not read the transcript of ${record.id}`, error);
      return "none";
    });
    return turn === "open";
  }

  private watchReattached(sessionId: string): void {
    if (!this.reattached.has(sessionId) || this.reattachTimers.has(sessionId) || this.disposed) return;
    this.reattachTimers.set(
      sessionId,
      setTimeout(() => {
        this.reattachTimers.delete(sessionId);
        void this.inspectReattached(sessionId).catch((error: unknown) =>
          this.log(`could not read the screen of ${sessionId}`, error),
        );
      }, this.options.screenSettleMs ?? SCREEN_SETTLE_MS),
    );
  }

  private dropReattached(sessionId: string): void {
    this.reattached.delete(sessionId);
    clearTimeout(this.reattachTimers.get(sessionId));
    this.reattachTimers.delete(sessionId);
  }

  private async inspectReattached(sessionId: string): Promise<void> {
    const held = this.reattached.get(sessionId);
    const record = this.options.get(sessionId);
    const kind = record?.agentKind;
    if (!held || !record || (kind !== "claude" && kind !== "codex")) return;
    const look = (held.asked += 1);
    const stale = () => this.disposed || this.reattached.get(sessionId) !== held || look < held.applied;
    let screen = await this.options.readScreen?.(sessionId);
    if (!screen && this.options.attachTerminal && !held.attachTried && !stale()) {
      held.attachTried = true;
      await this.options.attachTerminal(record, {
        ...(held.cols !== undefined ? { cols: held.cols } : {}),
        ...(held.rows !== undefined ? { rows: held.rows } : {}),
      });
      screen = await this.options.readScreen?.(sessionId);
    }
    if (stale()) return;
    const found = screen ? readTurnScreen(kind, screen.lines) : "unclear";
    if (found !== "clear") held.applied = look;
    if (found === "unclear") {
      if (held.screen === "clear") held.screen = "unread";
      return;
    }
    if (found === "asking") {
      if (held.screen === "asking") return;
      held.screen = "asking";
      const waitingBefore = this.statuses.get(sessionId) === "waiting";
      this.update(sessionId, {
        state: "live",
        reported: true,
        status: { state: "blocked", kind: "permission", msg: ASKING_DETAIL },
      });
      if (waitingBefore) this.announceActivity(sessionId, "permission");
      return;
    }
    const turn = await this.turnState(sessionId);
    if (stale()) return;
    held.applied = look;
    held.screen = "clear";
    if (turn !== "open") this.dropReattached(sessionId);
    this.update(sessionId, { state: "live", reported: true, status: { state: turn === "open" ? "working" : "idle" } });
  }

  async terminalRow(sessionId: string): Promise<TerminalRow | undefined> {
    const rows = await this.options.listTerminals();
    if (!Array.isArray(rows)) throw new Error("The terminals could not be listed");
    return parseTerminalRow(rows, sessionId);
  }

  async stopTerminal(sessionId: string): Promise<void> {
    const generation = this.generations.get(sessionId);
    let row = await this.terminalRow(sessionId);
    if (row?.running) {
      this.noteKilling([sessionId]);
      await this.options.killTerminal(sessionId);
      const deadline = this.now() + STOP_CONFIRM_MS;
      while ((row = await this.terminalRow(sessionId))?.running) {
        if (this.now() >= deadline) throw new Error("The agent's process could not be ended");
        await new Promise((resolve) => setTimeout(resolve, this.options.readiness?.pollMs ?? READY_POLL_MS));
      }
    }
    this.noteEnded(sessionId, generation, row);
  }

  private noteEnded(sessionId: string, generation: number | undefined, row: TerminalRow | undefined): void {
    const facts = this.facts.get(sessionId);
    if (facts?.state !== "live" || this.generations.get(sessionId) !== generation) return;
    if (this.options.get(sessionId)?.machineId) return;
    this.update(
      sessionId,
      { ...facts, state: "finished", exitCode: row?.exitCode ?? 0, signal: null, reason: row ? null : "killed" },
      false,
    );
  }

  sessionRecord(sessionId: string): TerminalSessionRecord | undefined {
    return this.options.get(sessionId);
  }

  async transcriptSize(sessionId: string): Promise<number | undefined> {
    const location = await this.transcriptLocation(sessionId);
    return location ? (await this.options.readTranscript(location, 0, 0))?.size : undefined;
  }

  async transcriptTail(sessionId: string, bytes?: number): Promise<string | undefined> {
    const location = await this.transcriptLocation(sessionId);
    return location ? readTranscriptTail(this.options.readTranscript, location, bytes) : undefined;
  }

  async mayLeaveWork(sessionId: string): Promise<boolean> {
    if (this.options.get(sessionId)?.agentKind !== "claude") return false;
    if (this.backgroundWork.has(sessionId)) return true;
    try {
      const size = await this.transcriptSize(sessionId);
      if (size === undefined || size > SCANNED_BYTES) return true;
      const tail = await this.transcriptTail(sessionId, SCANNED_BYTES);
      return tail === undefined || claudeMayLeaveWork(tail) || this.backgroundWork.has(sessionId);
    } catch (error) {
      this.log(`could not tell what ${sessionId} left running`, error);
      return true;
    }
  }

  async turnState(sessionId: string): Promise<TurnState> {
    const kind = this.options.get(sessionId)?.agentKind;
    if (kind !== "claude" && kind !== "codex") return "none";
    const tail = await this.transcriptTail(sessionId);
    return tail === undefined ? "none" : transcriptTurnState(kind, tail);
  }

  reportsStatus(sessionId: string): boolean {
    return this.reportedByTerminal.has(sessionId);
  }

  guessesStatus(sessionId: string): boolean {
    return this.reattached.has(sessionId);
  }

  permissionMode(sessionId: string): string | undefined {
    return this.permissionModes.get(sessionId) ?? this.options.get(sessionId)?.launch?.permissionMode;
  }

  hasPendingApproval(sessionId: string): boolean {
    return this.approvals.hasPending(sessionId);
  }

  noteTurnStopped(sessionId: string, outcome: "idle" | "error"): void {
    if (this.statuses.get(sessionId) !== "running") return;
    this.approvals.releaseSession(sessionId, "stopped");
    this.hookStatus(sessionId, { state: outcome });
  }

  async sendIfUnchanged(sessionId: string, text: string, expect: { generation: number; seq: number }): Promise<boolean> {
    if (!this.options.sendTerminalIfUnchanged || this.holdsChat(sessionId)) return false;
    return this.options.sendTerminalIfUnchanged(sessionId, text.replaceAll("\x1b", ""), expect);
  }

  async resubmitIfUnchanged(sessionId: string, expect: { generation: number; seq: number }): Promise<boolean> {
    if (!this.options.resubmitTerminal || this.holdsChat(sessionId) || this.facts.get(sessionId)?.state !== "live") return false;
    return this.options.resubmitTerminal(sessionId, expect);
  }

  observeStart(sessionId: string, response: Record<string, unknown>, plan?: TerminalLaunchPlan): void {
    const record = this.options.get(sessionId);
    if (!record) return;
    const generation = numeric(response.generation);
    const known = this.generations.get(sessionId);
    const attached = response.attached === true;
    const spawned =
      plan !== undefined &&
      !attached &&
      (response.attached === false || generation === undefined || known === undefined || generation !== known);
    if (generation !== undefined) this.generations.set(sessionId, generation);
    if (attached && this.hookPaths && Array.isArray(response.argv)) {
      const argv = response.argv.filter((item): item is string => typeof item === "string");
      if (this.hookedArgv(argv)) this.approvalHooked.add(sessionId);
    }
    if (spawned && plan) {
      this.dropReattached(sessionId);
      this.launchedAt.set(sessionId, this.now());
      this.worked.delete(sessionId);
      this.removeCard(sessionId);
      this.carded.delete(sessionId);
      this.announcedDialogs.delete(sessionId);
      const earlier = this.startups.get(sessionId);
      if (earlier === "failed" || earlier === "cancelled") this.startups.delete(sessionId);
      this.armStartupWindow(sessionId);
      this.ompLocations.delete(sessionId);
    this.ompTranscriptUpdatedAt.delete(sessionId);
      if (plan.hooked) this.approvalHooked.add(sessionId);
      else this.approvalHooked.delete(sessionId);
      if (plan.agentSessionRef && plan.agentSessionRef !== record.agentSessionRef)
        this.options.reportAgentSession(sessionId, { agentSessionRef: plan.agentSessionRef });
      this.facts.delete(sessionId);
      this.ending.delete(sessionId);
      this.killing.delete(sessionId);
      this.reportedByTerminal.delete(sessionId);
      this.scanners.delete(sessionId);
      this.codex.delete(sessionId);
      if (record.agentKind === "codex") {
        this.codex.set(sessionId, {
          ...(plan.agentSessionRef ? { ref: plan.agentSessionRef } : {}),
          live: false,
          held: false,
          holding: 0,
        });
        if (!plan.agentSessionRef) this.turns.reset(sessionId);
      }
      const turn = this.turns.get(sessionId);
      if (turn?.state === "running") this.turns.interrupt(sessionId, turn.turnId);
    }
    const exitCode = numeric(response.exitCode);
    if (exitCode !== undefined) {
      const signal = numeric(response.signal);
      this.update(
        sessionId,
        { state: "finished", reported: false, status: null, exitCode, reason: null, signal: signal ?? null },
        false,
      );
      return;
    }
    if (this.startups.get(sessionId) === "failed") {
      this.startups.delete(sessionId);
      this.publishStartup(sessionId);
    }
    const replay = typeof response.replay === "string" ? response.replay : "";
    let replayedStatus: NonNullable<TerminalFacts["status"]> | undefined;
    if (replay) {
      let scanner = this.scanners.get(sessionId);
      if (!scanner) {
        scanner = new Osc7501Scanner();
        this.scanners.set(sessionId, scanner);
      }
      let latest: Osc7501Report | undefined;
      for (const report of scanner.feed(replay)) latest = report;
      if (latest) replayedStatus = statusOfReport(latest);
    }
    const observedStatus =
      response.reported === true ? statusObject(response.status) : undefined;
    const previous = this.facts.get(sessionId);
    const restoredStatus = observedStatus ?? (previous?.reported ? undefined : replayedStatus);
    if (restoredStatus) {
      this.dropReattached(sessionId);
      this.reportedByTerminal.add(sessionId);
      if (record.agentKind === "codex") this.codexState(record).terminal = restoredStatus;
      this.update(sessionId, { state: "live", reported: true, status: restoredStatus }, false);
      return;
    }
    if (spawned || previous?.state !== "live")
      this.update(sessionId, { state: "live", reported: false, status: null }, false);
  }

  observeTerminalEvent(value: Record<string, unknown>): void {
    const sessionId = typeof value.id === "string" ? value.id : undefined;
    if (!sessionId || !isTerminalSessionId(sessionId) || !this.options.get(sessionId)) return;
    const generation = numeric(value.generation);
    const known = this.generations.get(sessionId);
    if (generation !== undefined) {
      if (known !== undefined && generation < known) return;
      if (known !== generation) this.generations.set(sessionId, generation);
    }
    if (value.kind === "output" && typeof value.data === "string") {
      this.resetOmpLocateBackoff(sessionId);
      if (!this.facts.has(sessionId)) this.update(sessionId, { state: "live", reported: false, status: null }, false);
      let scanner = this.scanners.get(sessionId);
      if (!scanner) {
        scanner = new Osc7501Scanner();
        this.scanners.set(sessionId, scanner);
      }
      for (const report of scanner.feed(value.data)) this.applyReport(sessionId, report);
      this.watchScreen(sessionId);
      this.watchReattached(sessionId);
      return;
    }
    if (value.kind === "input") {
      this.resetOmpLocateBackoff(sessionId);
      const key = value.key === "submit" || value.key === "escape" ? value.key : "text";
      this.signal({ type: "input", sessionId, key });
      this.watchScreen(sessionId);
      this.watchReattached(sessionId);
      return;
    }
    if (value.kind === "exit") {
      const previous = this.facts.get(sessionId) ?? { state: "live", reported: false, status: null };
      const killed = this.killing.delete(sessionId);
      this.update(sessionId, {
        ...previous,
        state: "finished",
        exitCode: numeric(value.exitCode) ?? 0,
        signal: numeric(value.signal) ?? null,
        reason: killed ? "killed" : null,
      });
      this.backgroundWork.delete(sessionId);
      this.signal({ type: "exited", sessionId, exitCode: numeric(value.exitCode) ?? 0, killed });
    }
  }

  onHook(message: HookMessage, channel?: HookChannel): void {
    const record = this.recordOfHook(message);
    if (!record) {
      channel?.reply("");
      return;
    }
    if (record.agentKind === "codex") {
      this.onCodexHook(record, message, channel);
      return;
    }
    const payload = message.payload;
    const mode = text(payload.permission_mode);
    if (mode) this.permissionModes.set(record.id, mode);
    if (message.event === "PreToolUse" || message.event === "PermissionRequest") this.noteApprovalHook(record.id);
    if (message.event === "UserPromptSubmit") {
      this.turns.begin(record.id);
      const prompt = text(payload.prompt);
      this.signal({ type: "submitted", sessionId: record.id, ...(prompt ? { prompt } : {}) });
    }
    if (message.event === "Stop") {
      const answer = text(payload.last_assistant_message);
      const background = pendingWork(payload);
      if (background) this.backgroundWork.add(record.id);
      else if (Array.isArray(payload.background_tasks)) this.backgroundWork.delete(record.id);
      if (!background || !delegationOf(record)) this.turns.complete(record.id, answer);
      this.signal({
        type: "completed",
        sessionId: record.id,
        ...(answer ? { answer } : {}),
        ...(background ? { background } : {}),
      });
    }
    if (message.event === "PermissionRequest") {
      const tool = text(payload.tool_name);
      const block = () =>
        this.hookStatus(record.id, { state: "blocked", kind: "permission", ...(tool ? { msg: `approve ${tool}` } : {}) });
      if (channel)
        void this.approvals.request(record.id, payload, channel, "claude", block).catch((error: unknown) => {
          this.log(`could not hold the approval of ${record.id}`, error);
          channel.reply("");
        });
      else block();
      return;
    }
    if (message.event === "PreToolUse") {
      if (claudeStartsBackground(payload.tool_name, payload.tool_input)) this.backgroundWork.add(record.id);
      this.approvals.notePreToolUse(record.id, payload);
      this.hookStatus(record.id, { state: "working" });
      this.signal({ type: "working", sessionId: record.id });
      return;
    }
    if (message.event === "PostToolUse") {
      if (backgroundedCommand(payload.tool_response)) this.backgroundWork.add(record.id);
      this.approvals.notePostToolUse(record.id, payload);
      this.hookStatus(record.id, { state: "working" });
      this.signal({ type: "working", sessionId: record.id });
      return;
    }
    if (message.event === "Stop") this.approvals.releaseSession(record.id, "stopped");
    if (message.event === "SessionEnd") this.approvals.releaseSession(record.id, "ended");
    if (message.event === "SessionStart") {
      const ref = text(payload.session_id);
      const transcriptPath = text(payload.transcript_path);
      if (ref && ref !== record.agentSessionRef) this.turns.reset(record.id);
      if (ref || transcriptPath)
        this.options.reportAgentSession(record.id, {
          ...(ref ? { agentSessionRef: ref } : {}),
          ...(transcriptPath ? { transcriptPath } : {}),
        });
      if (payload.source !== "compact") this.hookStatus(record.id, { state: "idle" });
      return;
    }
    if (message.event === "UserPromptSubmit") this.hookStatus(record.id, { state: "working" });
    else if (message.event === "Stop") this.hookStatus(record.id, { state: "done" });
    else if (message.event === "Notification" && payload.notification_type === "permission_prompt") {
      const detail = text(payload.message);
      this.hookStatus(record.id, { state: "blocked", kind: "permission", ...(detail ? { msg: detail } : {}) });
    }
  }

  private codexState(record: TerminalSessionRecord): CodexState {
    let state = this.codex.get(record.id);
    if (!state) {
      state = {
        ...(record.agentSessionRef ? { ref: record.agentSessionRef } : {}),
        live: false,
        held: false,
        holding: 0,
      };
      this.codex.set(record.id, state);
    }
    return state;
  }

  private onCodexHook(record: TerminalSessionRecord, message: HookMessage, channel?: HookChannel): void {
    const { event, payload } = message;
    const state = this.codexState(record);
    const verdict = judgeCodexHook(event, payload, state, record.workspace);
    if (verdict === "ignore") {
      channel?.reply("");
      return;
    }
    const ref = text(payload.session_id);
    const transcriptPath = text(payload.transcript_path);
    const main = verdict !== "subagent";
    if (main && ref && transcriptPath && (verdict === "adopt" || state.ref === ref)) {
      if (state.ref !== undefined && state.ref !== ref) this.turns.reset(record.id);
      state.ref = ref;
      state.live = true;
      const cwd = text(payload.cwd);
      if (cwd) state.cwd = cwd;
      if (ref !== record.agentSessionRef || transcriptPath !== record.transcriptPath)
        this.options.reportAgentSession(record.id, { agentSessionRef: ref, transcriptPath });
    }
    if (event === "PermissionRequest") {
      this.holdCodexApproval(record.id, state, payload, channel);
      return;
    }
    if (event === "PreToolUse" || event === "PostToolUse") {
      if (event === "PreToolUse") {
        this.noteApprovalHook(record.id);
        this.approvals.notePreToolUse(record.id, payload);
      } else this.approvals.notePostToolUse(record.id, payload);
      if (main) this.hookStatus(record.id, { state: "working" });
      return;
    }
    channel?.reply("");
    if (!main) return;
    const turnId = text(payload.turn_id);
    const named = { sessionId: record.id, ...(turnId ? { turnId } : {}) };
    const mode = text(payload.permission_mode);
    if (mode) this.permissionModes.set(record.id, mode);
    if (event === "UserPromptSubmit") {
      state.completing = false;
      this.turns.begin(record.id, turnId);
      this.hookStatus(record.id, { state: "working" });
      const prompt = text(payload.prompt);
      this.signal({ type: "submitted", ...named, ...(prompt ? { prompt } : {}) });
    } else if (event === "Stop") {
      state.completing = true;
      this.approvals.releaseSession(record.id, "stopped");
      const answer = text(payload.last_assistant_message);
      this.turns.complete(record.id, answer, turnId);
      this.hookStatus(record.id, { state: "done" });
      this.signal({ type: "completed", ...named, ...(answer ? { answer } : {}) });
    } else if (event === "Interrupt") {
      state.completing = false;
      this.approvals.releaseSession(record.id, "stopped");
      this.turns.interrupt(record.id, turnId);
      this.hookStatus(record.id, { state: "idle" });
      this.signal({ type: "interrupted", ...named });
    }
  }

  private holdCodexApproval(
    sessionId: string,
    state: CodexState,
    payload: Record<string, unknown>,
    channel?: HookChannel,
  ): void {
    this.noteApprovalHook(sessionId);
    if (!channel) return;
    const tool = text(payload.tool_name);
    state.holding += 1;
    const block = () => {
      state.held = true;
      const facts = this.facts.get(sessionId);
      if (!facts || facts.state === "live")
        this.update(sessionId, {
          state: "live",
          reported: true,
          status: { state: "blocked", kind: "permission", ...(tool ? { msg: `approve ${tool}` } : {}) },
        });
    };
    void this.approvals
      .request(sessionId, payload, channel, "codex", block)
      .catch((error: unknown) => {
        this.log(`could not hold the approval of ${sessionId}`, error);
        channel.reply("");
      })
      .finally(() => {
        state.holding -= 1;
        this.settleCodexHold(sessionId);
      });
  }

  private settleCodexHold(sessionId: string): void {
    const state = this.codex.get(sessionId);
    if (!state?.held || state.holding > 0 || this.approvals.hasPending(sessionId)) return;
    state.held = false;
    const facts = this.facts.get(sessionId);
    if (facts?.state !== "live" || facts.status?.state !== "blocked") return;
    this.update(sessionId, { ...facts, status: state.terminal ?? { state: "working" } });
  }

  private heldBack(sessionId: string, status: NonNullable<TerminalFacts["status"]>): boolean {
    const state = this.codex.get(sessionId);
    if (!state || (status.state !== "working" && status.state !== "blocked")) return false;
    return (state.held && state.holding > 0) || this.approvals.hasPending(sessionId);
  }

  turnSequence(sessionId: string): number {
    return this.turns.sequence(sessionId);
  }

  async lastCompletedAnswer(sessionId: string, options?: { after?: number }): Promise<CompletedAnswer | undefined> {
    const kind = this.options.get(sessionId)?.agentKind;
    if (kind !== "claude" && kind !== "codex") return undefined;
    const turn = this.turns.get(sessionId);
    const sequence = turn?.sequence ?? 0;
    if (options?.after !== undefined && sequence <= options.after) return undefined;
    if (turn?.state === "interrupted") return undefined;
    if (turn?.state === "completed" && turn.answer)
      return { text: turn.answer, ...(turn.turnId ? { turnId: turn.turnId } : {}), sequence, source: "hook" };
    if (turn?.state === "running" && !turn.turnId) return undefined;
    const location = await this.transcriptLocation(sessionId);
    if (!location) return undefined;
    const tail = await readTranscriptTail(this.options.readTranscript, location);
    if (tail === undefined || this.turns.get(sessionId) !== turn) return undefined;
    const found: { text: string; turnId?: string } | undefined =
      kind === "codex" ? codexCompletedAnswer(tail) : claudeCompletedAnswer(tail);
    if (!found || (turn?.turnId && found.turnId !== turn.turnId)) return undefined;
    return {
      text: found.text,
      ...(found.turnId ? { turnId: found.turnId } : {}),
      sequence,
      source: "transcript",
    };
  }

  async getTranscript(sessionId: string): Promise<TranscriptItem[]> {
    return this.hasChat(sessionId) ? this.transcripts.items(sessionId) : [];
  }

  async getTranscriptPage(sessionId: string, request?: TranscriptPageRequest): Promise<TranscriptPage> {
    return this.hasChat(sessionId) ? this.transcripts.page(sessionId, request) : EMPTY_PAGE;
  }

  async getTranscriptChanges(sessionId: string): Promise<TranscriptChange> {
    return this.hasChat(sessionId) ? this.transcripts.changes(sessionId) : { kind: "full", items: [] };
  }

  async getTranscriptRevision(sessionId: string): Promise<string | undefined> {
    return this.hasChat(sessionId) ? this.transcripts.revision(sessionId) : undefined;
  }

  async readArtifact(sessionId: string, artifactId: string): Promise<ArtifactContent> {
    if (!/^[A-Za-z0-9._-]+$/u.test(artifactId)) throw new Error("Invalid artifact id");
    const record = this.options.get(sessionId);
    if (!record) throw new TerminalSessionUnsupportedError("reading artifacts", sessionId);
    const items = this.hasChat(sessionId) ? await this.transcripts.items(sessionId) : [];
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
    const record = this.gitRecord(sessionId);
    if (!this.options.previewFile) throw new TerminalSessionUnsupportedError("previewing files", sessionId);
    return this.options.previewFile(record.workspace, filePath);
  }

  async listWorkspaceFiles(sessionId: string): Promise<WorkspaceFileIndex> {
    const record = this.gitRecord(sessionId);
    if (!this.options.listWorkspaceFiles) throw new TerminalSessionUnsupportedError("listing workspace files", sessionId);
    return this.options.listWorkspaceFiles(record.workspace);
  }

  watchTranscripts(sessionIds: readonly string[]): void {
    this.transcripts.watch(sessionIds.filter((sessionId) => this.hasChat(sessionId)));
  }

  async sendMessage(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    const record = this.options.get(sessionId);
    if (!record || !this.hasChat(sessionId)) throw new TerminalSessionUnsupportedError("sending messages", sessionId);
    if ((input?.images?.length ?? 0) > 0 || (input?.files?.length ?? 0) > 0)
      throw new Error("A terminal agent takes text only: attach files in its terminal");
    const message = typeof input?.text === "string" ? input.text.trim() : "";
    if (!message) throw new Error("The message is empty");
    const held = this.firstMessages.get(sessionId);
    if (held) {
      this.firstMessages.delete(sessionId);
      return held(message);
    }
    if (!this.capabilities(record).send)
      throw new TerminalSessionUnsupportedError("sending messages until the agent reports its state", sessionId);
    const facts = this.facts.get(sessionId);
    if (facts?.state !== "live") throw new Error("The agent's terminal is not running: open its terminal first");
    if (this.holdsChat(sessionId)) return { kind: "not_executed", detail: ASKING_DETAIL };
    if (facts.status?.state === "blocked") {
      const startup = record.agentKind === "codex" ? codexStartupDetail(facts.status.id) : undefined;
      return { kind: "not_executed", detail: startup || facts.status.msg || facts.status.kind || "blocked" };
    }
    await this.options.sendTerminal(sessionId, message.replaceAll("\x1b", ""));
    return "prompt";
  }

  async sendWhenReady(sessionId: string, message: string, options?: { timeoutMs?: number }): Promise<MessageDelivery> {
    const record = this.options.get(sessionId);
    if (!record || !this.hasChat(sessionId)) throw new TerminalSessionUnsupportedError("sending messages", sessionId);
    if (this.facts.get(sessionId)?.state !== "live") {
      if (!this.options.startTerminal) throw new Error("The agent's terminal is not running: open its terminal first");
      await this.options.startTerminal(record);
    }
    const deadline = this.now() + (options?.timeoutMs ?? this.options.readiness?.timeoutMs ?? READY_TIMEOUT_MS);
    const pollMs = this.options.readiness?.pollMs ?? READY_POLL_MS;
    const codex = record.agentKind === "codex";
    const silentMs = this.options.readiness?.silentMs ?? CODEX_SILENT_MS;
    let silentAt = this.now() + silentMs;
    let unreadTrust = 0;
    let refused: MessageDelivery | undefined;
    for (;;) {
      const current = this.options.get(sessionId);
      if (this.disposed || !current) throw new Error("The session ended before its request was sent");
      if (this.startups.get(sessionId) === "cancelled") return { kind: "not_executed", detail: TRUST_DECLINED_DETAIL };
      const facts = this.facts.get(sessionId);
      if (this.screens.get(sessionId)?.kind === "trust") silentAt = this.now() + silentMs;
      if (codex && facts?.state === "live") {
        const startup = facts.status?.state === "blocked" ? codexStartupDetail(facts.status.id) : undefined;
        if (startup) {
          if (facts.status?.id !== "startup/trust" || !this.options.readScreen)
            return { kind: "not_executed", detail: startup };
          if (!this.carded.has(sessionId)) {
            await this.inspectScreen(sessionId);
            if (!this.carded.has(sessionId) && (unreadTrust += 1) > 1) return { kind: "not_executed", detail: startup };
          }
        }
        if (!facts.reported && this.now() >= silentAt) return { kind: "not_executed", detail: CODEX_SILENT_DETAIL };
      }
      const ready = this.statuses.get(sessionId) === "idle" || (codex && facts?.status?.state === "error");
      if (ready && this.capabilities(current).send && facts?.state === "live") {
        let delivery: MessageDelivery;
        try {
          delivery = await this.sendMessage(sessionId, { text: message, images: [], files: [] });
        } catch (error) {
          return { kind: "not_executed", detail: error instanceof Error ? error.message : String(error), uncertain: true };
        }
        if (delivery === "prompt") return delivery;
        refused = delivery;
      }
      if (this.now() >= deadline) {
        const status = facts?.status;
        return (
          refused ?? {
            kind: "not_executed",
            detail: `The agent was not ready for the request: ${status?.msg || status?.kind || this.statuses.get(sessionId) || "no state reported"}`,
          }
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  async cancelRun(sessionId: string): Promise<void> {
    const facts = this.facts.get(sessionId);
    if (facts?.state !== "live") return;
    const codex = this.options.get(sessionId)?.agentKind === "codex";
    const key = facts.reported || codex ? INTERRUPT_KEY : INTERRUPT_CTRL_C;
    await this.options.writeTerminal(sessionId, key);
  }

  async markSessionRead(sessionId: string): Promise<void> {
    if (this.unread.delete(sessionId)) this.emitUpdated(sessionId);
  }

  sessionOfTool(toolId: string): string | undefined {
    const sessionId = sessionOfToolId(toolId);
    return sessionId !== undefined && this.options.get(sessionId) !== undefined ? sessionId : undefined;
  }

  toolDecisionInfo(toolId: string, decision: ToolDecision): { name: string; requiresConfirmation: boolean } {
    if (decision.optionId === DEFER_TO_TERMINAL_OPTION)
      return { name: "터미널에서 답하기", requiresConfirmation: false };
    return this.approvals.decisionInfo(toolId, decision);
  }

  async resolveToolCall(toolId: string, decision: ToolDecision, origin?: ToolDecisionOrigin): Promise<void> {
    if (decision.optionId === DEFER_TO_TERMINAL_OPTION) {
      this.approvals.defer(toolId);
      return;
    }
    const info = this.approvals.decisionInfo(toolId, decision);
    const asks = info.requiresConfirmation && !(origin === "remote" && info.once);
    if (asks && !(await confirmed(this.options.confirm, "이 도구 실행을 허용할까요?", info.name)))
      throw new Error("Operation cancelled");
    await this.approvals.resolve(toolId, decision);
  }

  async getDiff(sessionId: string, options?: { scope?: DiffScope }): Promise<DiffSnapshot> {
    const record = this.options.get(sessionId);
    if (!record) throw new TerminalSessionUnsupportedError("reading changes", sessionId);
    const scope = parseDiffScope(options?.scope ?? "all");
    if (scope === "turn") return this.turnBaselines.diff(sessionId);
    const turn = this.turnBaselines.state(sessionId);
    try {
      return { ...(await this.options.git.diff(sessionId, record.workspace)), scope: "all", turn };
    } catch (error) {
      return {
        sessionId,
        workspace: record.workspace,
        files: [],
        refreshedAt: new Date(this.now()).toISOString(),
        scope: "all",
        turn,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async getGitStatus(sessionId: string): Promise<GitStatusSnapshot> {
    return this.options.git.status(this.gitRecord(sessionId).workspace);
  }

  async stageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    return this.options.git.stage(await this.managedRoot(sessionId), paths);
  }

  async unstageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    return this.options.git.unstage(await this.managedRoot(sessionId), paths);
  }

  async commitChanges(sessionId: string, message: string): Promise<GitStatusSnapshot> {
    if (typeof message !== "string" || !message.trim()) throw new Error("Commit message is required");
    const root = await this.managedRoot(sessionId);
    if (!(await confirmed(this.options.confirm, "스테이징된 변경을 커밋할까요?", message)))
      throw new Error("Operation cancelled");
    return this.options.git.commit(root, message);
  }

  async pushChanges(sessionId: string): Promise<GitStatusSnapshot> {
    const root = await this.managedRoot(sessionId);
    const git = await this.options.git.status(root).then(
      (status) => status,
      () => undefined,
    );
    const target = git?.branch ? pushDestination(git) : undefined;
    const detail = target?.firstPush ? `${target.destination}에 push하고 upstream으로 연결합니다` : git?.upstream;
    if (!(await confirmed(this.options.confirm, "커밋을 push할까요?", detail))) throw new Error("Operation cancelled");
    return this.options.git.push(root);
  }

  async sessionWorktreePath(sessionId: string): Promise<string | undefined> {
    return managedWorktreePath(this.gitRecord(sessionId));
  }

  async findPullRequest(sessionId: string): Promise<PullRequestQuery<PullRequestStatus>> {
    const worktree = this.pullRequestWorktree(sessionId);
    return (await this.options.git.findPull(worktree)) as PullRequestQuery<PullRequestStatus>;
  }

  async createPullRequest(
    sessionId: string,
    input: PullRequestInput,
  ): Promise<PullRequestQuery<GithubPullSummary>> {
    const checked = checkedPullRequestInput(input);
    const worktree = this.pullRequestWorktree(sessionId);
    const found = (await this.options.git.findPull(worktree)) as PullRequestQuery<PullRequestStatus>;
    if (found.state !== "ok") return found;
    const { target, pull, pushed } = found.value;
    if (pull) return { state: "ok", value: pull };
    if (!pushed) return { state: "not-pushed", branch: target.branch };
    const detail = [
      target.repo,
      `${target.base} \u2190 ${target.head}`,
      ...(target.fork ? ["포크의 상위 저장소에 올립니다"] : []),
      "",
      checked.title,
    ].join("\n");
    if (!(await confirmed(this.options.confirm, "Pull request를 만들까요?", detail)))
      throw new Error("Operation cancelled");
    return (await this.options.git.createPull(worktree, checked.title, checked.body, target)) as PullRequestQuery<GithubPullSummary>;
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.listRetry);
    for (const sessionId of [...this.reattached.keys()]) this.dropReattached(sessionId);
    for (const sessionId of [...this.startupTimers.keys(), ...this.screenTimers.keys(), ...this.dialogTimers.keys()])
      this.clearStartupTimers(sessionId);
    this.approvals.dispose();
    this.transcripts.dispose();
    this.unlisten?.();
    this.unlisten = undefined;
    for (const channel of this.channels.values()) channel.reply("");
    this.channels.clear();
  }

  private emit(event: AgentEvent): void {
    this.turnBaselines.observe(event);
    for (const listener of [...this.listeners]) listener(event);
  }

  private ensureHooks(): Promise<TerminalHookPaths | undefined> {
    this.hooks ??= (async () => {
      try {
        this.unlisten = await this.options.listenHooks((payload) => this.onHookPayload(payload));
      } catch (error) {
        this.log("could not listen to agent hooks", error);
        return undefined;
      }
      try {
        const paths = await this.options.startHooks();
        if (!text(paths?.claudeSettingsPath) || !text(paths?.ompExtensionPath))
          throw new Error("the hook channel returned no settings");
        this.hookPaths = paths;
        return paths;
      } catch (error) {
        this.log("the agent hook channel could not start", error);
        return undefined;
      }
    })();
    return this.hooks;
  }

  private onHookPayload(raw: unknown): void {
    if (!raw || typeof raw !== "object") return;
    const value = raw as Record<string, unknown>;
    const channelId = numeric(value.channel);
    if (value.kind === "hook-closed") {
      if (channelId === undefined) return;
      this.channels.get(channelId)?.close();
      this.channels.delete(channelId);
      return;
    }
    if (value.kind !== "hook" || typeof value.event !== "string") return;
    const payload =
      value.payload && typeof value.payload === "object" && !Array.isArray(value.payload)
        ? (value.payload as Record<string, unknown>)
        : {};
    let channel: NativeHookChannel | undefined;
    if (channelId !== undefined) {
      channel = new NativeHookChannel(channelId, (id, answer) => this.options.replyHook(id, answer));
      this.channels.set(channelId, channel);
      channel.onClose(() => {
        if (this.channels.get(channelId) === channel) this.channels.delete(channelId);
      });
    }
    try {
      this.onHook(
        { event: value.event, ...(typeof value.session === "string" ? { session: value.session } : {}), payload },
        channel,
      );
    } catch (error) {
      this.log("agent hook handling failed", error);
      channel?.reply("");
    }
  }

  private async reconcile(attempt = 0): Promise<void> {
    let rows: unknown;
    try {
      rows = await this.options.listTerminals();
      if (!Array.isArray(rows)) throw new Error("The terminals could not be listed");
    } catch (error) {
      this.log("could not list terminals", error);
      this.retryReconcile(attempt);
      return;
    }
    let orphans = 0;
    for (const raw of rows as unknown[]) {
      if (!raw || typeof raw !== "object") continue;
      const row = raw as Record<string, unknown>;
      const id = typeof row.id === "string" ? row.id : undefined;
      if (!id || !isTerminalSessionId(id)) continue;
      const record = this.options.get(id);
      if (!record) {
        orphans += 1;
        await this.options.killTerminal(id).catch((error: unknown) => this.log(`could not end orphan ${id}`, error));
        continue;
      }
      const argv = Array.isArray(row.argv) ? row.argv.filter((item): item is string => typeof item === "string") : [];
      if (this.hookedArgv(argv)) this.approvalHooked.add(id);
      const generation = numeric(row.generation);
      if (generation !== undefined && !this.generations.has(id)) this.generations.set(id, generation);
      const pid = numeric(row.pid);
      const createdMs = numeric(row.created_ms) ?? numeric(row.createdMs);
      if (pid !== undefined || createdMs !== undefined)
        this.processes.set(id, {
          ...(pid !== undefined ? { pid } : {}),
          ...(createdMs !== undefined ? { createdMs } : {}),
        });
      if (
        row.running === true &&
        record.agentKind === "claude" &&
        pid !== undefined &&
        pid > 1 &&
        this.options.recoverClaudeSession
      ) {
        try {
          const found = await this.options.recoverClaudeSession(pid, record.workspace);
          const patch: { agentSessionRef?: string; transcriptPath?: string } = {};
          if (found && found.sessionId !== record.agentSessionRef) patch.agentSessionRef = found.sessionId;
          if (found?.transcriptPath && found.transcriptPath !== record.transcriptPath)
            patch.transcriptPath = found.transcriptPath;
          if (Object.keys(patch).length > 0) this.options.reportAgentSession(id, patch);
        } catch (error) {
          this.log(`could not recover the Claude session of ${id}`, error);
        }
      }
      const reportedStatus =
        row.reported === true ? statusObject(row.status) : undefined;
      const unknown = row.running === true && !reportedStatus && (await this.mayBeAsking(record));
      const existing = this.facts.get(id);
      if (existing && (existing.state !== "live" || existing.reported)) continue;
      if (row.running === false)
        this.update(
          id,
          {
            state: "finished",
            reported: false,
            status: null,
            exitCode: numeric(row.exitCode) ?? 0,
            signal: numeric(row.signal) ?? null,
            reason: null,
          },
          false,
        );
      else if (reportedStatus) {
        this.reportedByTerminal.add(id);
        if (record.agentKind === "codex") this.codexState(record).terminal = reportedStatus;
        this.update(id, { state: "live", reported: true, status: reportedStatus }, false);
      } else if (unknown) {
        const cols = numeric(row.cols);
        const rows = numeric(row.rows);
        this.reattached.set(id, {
          ...(cols !== undefined ? { cols } : {}),
          ...(rows !== undefined ? { rows } : {}),
          screen: "unread",
          asked: 0,
          applied: 0,
        });
        const status =
          record.agentStatus === "waiting"
            ? { state: "blocked", kind: "permission", msg: ASKING_DETAIL }
            : { state: "working" };
        this.update(id, { state: "live", reported: true, status }, false);
      } else if (recoveredStatus(record.agentStatus)) {
        this.update(id, { state: "live", reported: true, status: recoveredStatus(record.agentStatus)! }, false);
      } else if (row.running === true && record.agentKind === "claude" && this.approvalHooked.has(id)) {
        this.facts.set(id, { state: "live", reported: false, status: null });
        this.applyStatus(id, "idle");
      } else this.update(id, { state: "live", reported: false, status: null }, false);
    }
    if (orphans > 0) console.info(`terminal agents: ended ${orphans} orphan terminal(s)`);
    this.terminalsKnown = true;
    this.markListed();
    for (const id of this.reattached.keys()) this.watchReattached(id);
  }

  private retryReconcile(attempt: number): void {
    if (this.disposed) return;
    const base = this.options.readiness?.pollMs ?? READY_POLL_MS;
    this.listRetry = setTimeout(
      () => void this.reconcile(attempt + 1).catch((error: unknown) => this.log("could not reconcile", error)),
      Math.min(base * 2 ** attempt, LIST_RETRY_MAX_MS),
    );
  }

  private hookedArgv(started: readonly string[]): boolean {
    const paths = this.hookPaths;
    if (!paths) return false;
    const argv = started.map((arg) => arg.replaceAll("/dev.peacock.native/", "/dev.themis.native/"));
    const readSettings = `${paths.claudeSettingsPath.slice(0, paths.claudeSettingsPath.lastIndexOf("/") + 1)}claude-read-`;
    return (
      argv.some((arg) => arg.startsWith(readSettings)) ||
      argv.includes(paths.claudeSettingsPath) ||
      argv.includes(paths.ompExtensionPath) ||
      codexHookedArgv(argv, paths.relayPath)
    );
  }

  private async transcriptExists(location: TranscriptLocation, fallback: boolean): Promise<boolean> {
    try {
      return (await this.options.readTranscript(location, 0, 0)) !== undefined;
    } catch (error) {
      this.log("could not check the transcript", error);
      return fallback;
    }
  }

  private recordOfHook(message: HookMessage): TerminalSessionRecord | undefined {
    if (message.session) {
      const record = this.options.get(message.session);
      if (record) return record;
    }
    const ref = text(message.payload.session_id);
    return ref ? this.options.list().find((record) => record.agentSessionRef === ref) : undefined;
  }

  private applyReport(sessionId: string, report: Osc7501Report): void {
    const previous = this.facts.get(sessionId);
    if (previous && previous.state !== "live") return;
    this.reportedByTerminal.add(sessionId);
    let status = statusOfReport(report);
    const record = this.options.get(sessionId);
    if (record?.agentKind === "codex") {
      const state = this.codexState(record);
      if (state.completing && status.state === "idle" && previous?.status?.state === "working") status = { state: "done" };
      if (status.state !== "working" && status.state !== "blocked") state.completing = false;
      state.terminal = status;
      if (this.heldBack(sessionId, status)) return;
    }
    this.dropReattached(sessionId);
    this.update(sessionId, {
      ...(previous ?? { state: "live", reported: false, status: null }),
      state: "live",
      reported: true,
      status,
    });
    if (status.state === "error" && previous?.status?.state !== "error") this.signal({ type: "error", sessionId });
  }

  private hookStatus(sessionId: string, status: NonNullable<TerminalFacts["status"]>): void {
    if (this.reportedByTerminal.has(sessionId) || this.heldBack(sessionId, status)) return;
    const previous = this.facts.get(sessionId);
    if (previous && previous.state !== "live") return;
    this.dropReattached(sessionId);
    this.update(sessionId, { state: "live", reported: true, status });
  }

  private update(sessionId: string, next: TerminalFacts, announce = true): void {
    const previous = this.facts.get(sessionId);
    const record = this.options.get(sessionId);
    const startup = record ? this.startupOf(record) : undefined;
    this.facts.set(sessionId, next);
    if (next.state !== "live") this.dropReattached(sessionId);
    if (previous && previous.state !== next.state && this.transcripts.lastRowId(sessionId) !== undefined)
      this.transcripts.refresh(sessionId);
    if (next.state === "live" && next.reported && this.startups.get(sessionId) === "failed") this.startups.delete(sessionId);
    if (next.status?.state === "working" || next.status?.state === "done") this.worked.add(sessionId);
    const wasBlocked = previous?.state === "live" && previous.status?.state === "blocked";
    if (next.state !== "live") this.approvals.releaseSession(sessionId, "ended");
    else if (wasBlocked && next.status?.state !== "blocked")
      this.approvals.releaseSession(sessionId, "answered", this.now());
    const status = sessionStatusOf(next, this.statuses.get(sessionId) ?? "idle");
    const told = announce && !this.ending.has(sessionId);
    let activity = told ? activityOf(previous, next) : undefined;
    const dialogId = next.status?.state === "blocked" && codexStartupDetail(next.status.id) ? next.status.id : undefined;
    if (dialogId !== undefined && this.markAnnounced(sessionId, dialogId) && told && wasBlocked && previous?.status?.id !== dialogId)
      activity = "permission";
    const restarted = record !== undefined && startup !== this.startupOf(record);
    this.applyStatus(sessionId, status, activity, sendable(previous) !== sendable(next) || restarted);
    this.watchScreen(sessionId);
  }

  private hasChat(sessionId: string): boolean {
    const record = this.options.get(sessionId);
    return record !== undefined && agentCatalogEntry(record.agentKind ?? "shell").transcript;
  }

  private capabilities(record: TerminalSessionRecord): SessionCapabilities {
    const ceiling = agentCatalogEntry(record.agentKind ?? "shell").capabilities;
    return {
      ...ceiling,
      send:
        ceiling.send &&
        sendable(this.facts.get(record.id)) &&
        this.screens.get(record.id)?.kind !== "trust" &&
        this.startups.get(record.id) !== "cancelled",
      approvals: ceiling.approvals && this.approvalHooked.has(record.id) && this.hooksListening(),
    };
  }

  private noteApprovalHook(sessionId: string): void {
    if (this.approvalHooked.has(sessionId)) return;
    this.approvalHooked.add(sessionId);
    this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 0) + 1);
    this.emitUpdated(sessionId);
  }

  async transcriptLocation(sessionId: string): Promise<TranscriptLocation | undefined> {
    const record = this.options.get(sessionId);
    if (record?.agentKind === "claude") {
      const ref = record.agentSessionRef;
      const reported =
        record.transcriptPath && (!ref || baseName(record.transcriptPath) === `${ref}.jsonl`)
          ? record.transcriptPath
          : undefined;
      if (reported) return { format: "claude", path: reported };
      return ref ? { format: "claude", claudeCwd: record.workspace, claudeSession: ref } : undefined;
    }
    if (record?.agentKind === "codex") return codexLocation(record);
    if (record?.agentKind === "omp") return this.locateOmp(record);
    return undefined;
  }

  private resetOmpLocateBackoff(sessionId: string): void {
    const known = this.ompLocations.get(sessionId);
    if (!known || known.location !== undefined || known.misses === 0) return;
    known.misses = 0;
    known.nextAt = Math.min(known.nextAt, known.at + OMP_LOCATE_MS);
  }

  private async locateOmp(record: TerminalSessionRecord): Promise<TranscriptLocation | undefined> {
    const now = this.now();
    const known = this.ompLocations.get(record.id);
    if (known) {
      let nextAt = known.nextAt;
      if (known.location) {
        const updatedAt = this.ompTranscriptUpdatedAt.get(record.id);
        const active = updatedAt !== undefined && now - updatedAt < OMP_ACTIVE_WINDOW_MS;
        if (active) nextAt = Math.max(nextAt, known.at + OMP_LOCATE_ACTIVE_MS);
      }
      if (now < nextAt) {
        if (known.location && !record.agentSessionRef && known.sessionId)
          this.options.reportAgentSession(record.id, { agentSessionRef: known.sessionId });
        return known.location;
      }
    }
    let found: OmpLocateResult | undefined;
    if (this.options.locateOmpSession) {
      const running = this.processes.get(record.id);
      const live = this.facts.get(record.id)?.state === "live";
      const sinceMs =
        running?.createdMs ?? this.launchedAt.get(record.id) ?? timestampMs(record.createdAt) ?? this.now();
      const exclude = this.options
        .list()
        .flatMap((other) =>
          other.id !== record.id && other.transcriptPath ? [other.transcriptPath] : [],
        );
      try {
        found = await this.options.locateOmpSession({
          workspace: record.workspace,
          sinceMs,
          ...(live && running?.pid !== undefined ? { pid: running.pid } : {}),
          ...(record.transcriptPath ? { knownPath: record.transcriptPath } : {}),
          exclude,
        });
      } catch (error) {
        this.log(`could not locate the omp transcript of ${record.id}`, error);
      }
    }
    if (!found && record.transcriptPath) found = { path: record.transcriptPath };
    if (found && (found.path !== record.transcriptPath || (found.id && !record.agentSessionRef))) {
      this.options.reportAgentSession(record.id, {
        transcriptPath: found.path,
        ...(found.id ? { agentSessionRef: found.id } : {}),
      });
    }
    const location: TranscriptLocation | undefined = found ? { format: "omp", path: found.path } : undefined;
    const finishedAt = this.now();
    if (location) {
      const updatedAt = this.ompTranscriptUpdatedAt.get(record.id);
      const active = updatedAt !== undefined && finishedAt - updatedAt < OMP_ACTIVE_WINDOW_MS;
      const ttl = active ? OMP_LOCATE_ACTIVE_MS : OMP_LOCATE_KNOWN_MS;
      this.ompLocations.set(record.id, {
        location,
        ...(found?.id ? { sessionId: found.id } : {}),
        at: finishedAt,
        nextAt: finishedAt + ttl,
        misses: 0,
      });
    } else {
      const misses = (known?.misses ?? 0) + 1;
      const delay = Math.min(OMP_LOCATE_MAX_BACKOFF_MS, OMP_LOCATE_MS * 2 ** (misses - 1));
      this.ompLocations.set(record.id, {
        location: undefined,
        at: finishedAt,
        nextAt: finishedAt + delay,
        misses,
      });
    }
    return location;
  }

  private gitRecord(sessionId: string): TerminalSessionRecord {
    const record = this.options.get(sessionId);
    if (!record) throw new TerminalSessionUnsupportedError("git", sessionId);
    return record;
  }

  private async managedRoot(sessionId: string): Promise<string> {
    const worktreePath = managedWorktreePath(this.gitRecord(sessionId));
    if (!worktreePath) throw new Error("Git mutation requires a managed Themis worktree");
    const root = (await this.options.git.toplevel(worktreePath)).trim();
    if (resolvePosixPath(root) !== resolvePosixPath(worktreePath))
      throw new Error("Managed worktree path verification failed");
    return worktreePath;
  }

  private pullRequestWorktree(sessionId: string): string {
    const worktree = managedWorktreePath(this.gitRecord(sessionId));
    if (!worktree) throw new Error("Pull requests require a managed Themis worktree");
    return worktree;
  }

  private applyStatus(
    sessionId: string,
    status: SessionStatus,
    activity?: ActivityCategory,
    offerChanged = false,
  ): void {
    const record = this.options.get(sessionId);
    if (!record) return;
    const previousStatus = this.statuses.get(sessionId);
    const changed = previousStatus !== status || offerChanged;
    this.statuses.set(sessionId, status);
    if (previousStatus !== status) {
      this.options.reportStatus?.(sessionId, status);
      void this.refreshDirectoryBranch(sessionId);
    }
    if (changed) this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 0) + 1);
    if (activity) this.unread.add(sessionId);
    if (changed || activity) this.emitUpdated(sessionId);
    if (activity)
      this.emit({
        type: "session.activity",
        sessionId,
        title: record.title,
        unread: true,
        category: activity,
      });
  }

  private noteDirectory(sessionId: string, cwd: string): void {
    const record = this.options.get(sessionId);
    if (!record) return;
    const path = resolvePosixPath(cwd);
    if (path === resolvePosixPath(record.workspace)) {
      if (this.directories.delete(sessionId)) this.emitUpdated(sessionId);
      return;
    }
    if (this.directories.get(sessionId)?.path === path) return;
    this.directories.set(sessionId, { path });
    this.emitUpdated(sessionId);
    void this.refreshDirectoryBranch(sessionId);
  }

  private async refreshDirectoryBranch(sessionId: string): Promise<void> {
    const known = this.directories.get(sessionId);
    if (!known) return;
    const branch = await this.options.git.status(known.path).then(
      (status) => status.branch || undefined,
      () => undefined,
    );
    const current = this.directories.get(sessionId);
    if (current?.path !== known.path || current.branch === branch) return;
    this.directories.set(sessionId, { path: known.path, ...(branch ? { branch } : {}) });
    this.emitUpdated(sessionId);
  }

  private emitUpdated(sessionId: string): void {
    const record = this.options.get(sessionId);
    if (record) this.emit({ type: "session.updated", session: this.row(record) });
  }
}
