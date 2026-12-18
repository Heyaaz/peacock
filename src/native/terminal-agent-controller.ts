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
  ToolActivity,
  ToolDecision,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
  WorkspaceFileIndex,
} from "../../shared/agent-contract";
import { agentCatalogEntry } from "../../shared/agent-catalog";
import { launchArgs } from "../../shared/agent-launch";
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
  TerminalApprovals,
  type HookChannel,
  type TerminalCommandRules,
} from "./terminal-agent-approvals";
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
const INTERRUPT_KEY = "\x1b";
const INTERRUPT_CTRL_C = "\x03";
const OMP_LOCATE_MS = 2000;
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

export interface TerminalAgentControllerOptions {
  get(sessionId: string): TerminalSessionRecord | undefined;
  list(): readonly TerminalSessionRecord[];
  reportAgentSession(sessionId: string, patch: { agentSessionRef?: string; transcriptPath?: string }): void;
  reportStatus?(sessionId: string, status: SessionStatus): void;
  detect(kind: AgentKindId): Promise<AgentAvailability>;
  writeTerminal(sessionId: string, data: string): Promise<void>;
  sendTerminal(sessionId: string, text: string): Promise<void>;
  startTerminal?(record: TerminalSessionRecord): Promise<void>;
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
  createSession?(input: TerminalSessionCreateInput): Promise<AgentSession>;
  renameSession?(sessionId: string, title: string): Promise<void>;
  deleteSession?(sessionId: string): Promise<SessionRemovalResult | void>;
  confirmSessionRemoval?(sessionId: string): Promise<boolean>;
  previewFile?(workspace: string, filePath: string): Promise<GeneratedFilePreview>;
  listWorkspaceFiles?(workspace: string): Promise<WorkspaceFileIndex>;
  locateOmpSession?(request: OmpLocateRequest): Promise<OmpLocateResult | undefined>;
  recoverClaudeSession?(pid: number, workspace: string): Promise<ClaudeRecoveredSession | undefined>;
  turnBaselines?: NativeTurnBaselines;
  commandRules?: TerminalCommandRules;
  readiness?: { timeoutMs?: number; pollMs?: number };
  transcripts?: { pollMs?: number; initialBytes?: number };
  now?: () => number;
  newRef?: () => string;
  log?(message: string, error?: unknown): void;
}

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
      return { state: "blocked", kind: "permission", ...(report.msg ? { msg: report.msg } : {}) };
    case "working":
      return { state: "working" };
    case "done":
      return { state: "done" };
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

export class TerminalAgentController {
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
  private readonly ompLocations = new Map<string, { location: TranscriptLocation | undefined; sessionId?: string; at: number }>();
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
  private readonly options: TerminalAgentControllerOptions;

  constructor(options: TerminalAgentControllerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((message, error) => console.error(`terminal agents: ${message}`, error ?? ""));
    this.turnBaselines = options.turnBaselines ?? new NativeTurnBaselines();
    this.approvals = new TerminalApprovals({
      ...(options.commandRules ? { commandRules: options.commandRules } : {}),
      workspaceOf: (sessionId) => this.options.get(sessionId)?.workspace,
      lastRowId: (sessionId) => this.transcripts.lastRowId(sessionId),
      changed: (sessionId) => this.transcripts.refresh(sessionId),
      now: this.now,
    });
    this.transcripts = new TerminalTranscripts({
      locate: async (sessionId) => this.transcriptLocation(sessionId),
      read: options.readTranscript,
      ...(options.syncTranscript ? { syncNative: options.syncTranscript } : {}),
      ...(options.forgetTranscript ? { forgetNative: options.forgetTranscript } : {}),
      emit: (event) => this.emit(event),
      overlay: (sessionId) => this.approvals.overlay(sessionId),
      onRows: (sessionId, rows) => this.approvals.noteRows(sessionId, rows),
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
      this.turnBaselines.seed(this.options.list().map((record) => this.row(record)));
      await this.ensureHooks();
      await this.reconcile();
    })().catch((error: unknown) => this.log("could not start", error));
    return this.starting;
  }

  async listSessions(): Promise<AgentSession[]> {
    const rows = this.options.list().map((record) => this.row(record));
    this.turnBaselines.seed(rows);
    return rows;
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
    const agent = agentCatalogEntry(agentKind);
    const folder = baseName(record.workspace) || record.workspace;
    const revision = this.revisions.get(record.id);
    return {
      id: record.id,
      title: record.title,
      subtitle: agentKind === "shell" ? folder : `${agent.name} · ${folder}`,
      workspace: record.workspace,
      runtime: "herdr",
      status: agentKind === "shell" ? "idle" : (this.statuses.get(record.id) ?? "idle"),
      ...(revision !== undefined ? { runRevision: revision } : {}),
      updatedAt: recentLabel(record.createdAt, this.now()),
      updatedAtMs: timestampMs(record.createdAt),
      pinned: false,
      unread: this.unread.has(record.id),
      accent: "#56d4dd",
      ownership: "gajae",
      attachment: "attached",
      agentKind,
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
    this.approvals.forget(sessionId);
    this.transcripts.forget(sessionId);
  }

  async prepareLaunch(record: TerminalSessionRecord): Promise<TerminalLaunchPlan> {
    const agentKind = record.agentKind ?? "shell";
    if (agentKind === "shell") return { argv: [], env: {}, hooked: false };
    if (agentKind === "gjc") throw new Error("GJC runs in the chat, not in a terminal session");
    const agent = await this.options.detect(agentKind);
    if (!agent.installed || !agent.binary) throw new Error(`${agent.name}: ${agent.reason ?? "not installed"}`);
    const env = { GAJAE_SESSION_ID: record.id };
    const options = launchArgs(agentKind, record.launch);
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
    const settings = hooks?.claudeSettingsPath;
    return {
      argv: [
        agent.binary,
        ...(resume ? ["--resume", agentSessionRef] : ["--session-id", agentSessionRef]),
        ...(settings ? ["--settings", settings] : []),
        ...options,
      ],
      env,
      agentSessionRef,
      hooked: Boolean(settings) && versionAtLeast(agent.version, CLAUDE_APPROVAL_MIN_VERSION),
    };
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
      if (
        argv.includes(this.hookPaths.claudeSettingsPath) ||
        argv.includes(this.hookPaths.ompExtensionPath)
      )
        this.approvalHooked.add(sessionId);
    }
    if (spawned && plan) {
      this.launchedAt.set(sessionId, this.now());
      this.ompLocations.delete(sessionId);
      if (plan.hooked) this.approvalHooked.add(sessionId);
      else this.approvalHooked.delete(sessionId);
      if (plan.agentSessionRef && plan.agentSessionRef !== record.agentSessionRef)
        this.options.reportAgentSession(sessionId, { agentSessionRef: plan.agentSessionRef });
      this.facts.delete(sessionId);
      this.ending.delete(sessionId);
      this.killing.delete(sessionId);
      this.reportedByTerminal.delete(sessionId);
      this.scanners.delete(sessionId);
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
      this.reportedByTerminal.add(sessionId);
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
      if (!this.facts.has(sessionId)) this.update(sessionId, { state: "live", reported: false, status: null }, false);
      let scanner = this.scanners.get(sessionId);
      if (!scanner) {
        scanner = new Osc7501Scanner();
        this.scanners.set(sessionId, scanner);
      }
      for (const report of scanner.feed(value.data)) this.applyReport(sessionId, report);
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
    }
  }

  onHook(message: HookMessage, channel?: HookChannel): void {
    const record = this.recordOfHook(message);
    if (!record) {
      channel?.reply("");
      return;
    }
    const payload = message.payload;
    if (message.event === "PreToolUse" || message.event === "PermissionRequest") this.noteApprovalHook(record.id);
    if (message.event === "PermissionRequest") {
      const tool = text(payload.tool_name);
      this.hookStatus(record.id, { state: "blocked", kind: "permission", ...(tool ? { msg: `approve ${tool}` } : {}) });
      if (channel)
        void this.approvals.request(record.id, payload, channel).catch((error: unknown) => {
          this.log(`could not hold the approval of ${record.id}`, error);
          channel.reply("");
        });
      return;
    }
    if (message.event === "PreToolUse") {
      this.approvals.notePreToolUse(record.id, payload);
      this.hookStatus(record.id, { state: "working" });
      return;
    }
    if (message.event === "PostToolUse") {
      this.approvals.notePostToolUse(record.id, payload);
      this.hookStatus(record.id, { state: "working" });
      return;
    }
    if (message.event === "Stop") this.approvals.releaseSession(record.id, "stopped");
    if (message.event === "SessionEnd") this.approvals.releaseSession(record.id, "ended");
    if (message.event === "SessionStart") {
      const ref = text(payload.session_id);
      const transcriptPath = text(payload.transcript_path);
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
    if (!this.capabilities(record).send)
      throw new TerminalSessionUnsupportedError("sending messages until the agent reports its state", sessionId);
    const facts = this.facts.get(sessionId);
    if (facts?.state !== "live") throw new Error("The agent's terminal is not running: open its terminal first");
    if (facts.status?.state === "blocked")
      return { kind: "not_executed", detail: facts.status.msg || facts.status.kind || "blocked" };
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
    let refused: MessageDelivery | undefined;
    for (;;) {
      const current = this.options.get(sessionId);
      if (this.disposed || !current) throw new Error("The session ended before its request was sent");
      const facts = this.facts.get(sessionId);
      if (this.statuses.get(sessionId) === "idle" && this.capabilities(current).send && facts?.state === "live") {
        const delivery = await this.sendMessage(sessionId, { text: message, images: [], files: [] });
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
    const key = facts.reported ? INTERRUPT_KEY : INTERRUPT_CTRL_C;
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
    return this.approvals.decisionInfo(toolId, decision);
  }

  async resolveToolCall(toolId: string, decision: ToolDecision): Promise<void> {
    const info = this.approvals.decisionInfo(toolId, decision);
    if (info.requiresConfirmation && !(await confirmed(this.options.confirm, "이 도구 실행을 허용할까요?", info.name)))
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

  private async reconcile(): Promise<void> {
    let rows: unknown;
    try {
      rows = await this.options.listTerminals();
    } catch (error) {
      this.log("could not list terminals", error);
      return;
    }
    if (!Array.isArray(rows)) return;
    let orphans = 0;
    for (const raw of rows) {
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
      if (
        this.hookPaths &&
        (argv.includes(this.hookPaths.claudeSettingsPath) || argv.includes(this.hookPaths.ompExtensionPath))
      )
        this.approvalHooked.add(id);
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
      const existing = this.facts.get(id);
      if (existing && (existing.state !== "live" || existing.reported)) continue;
      const reportedStatus =
        row.reported === true ? statusObject(row.status) : undefined;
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
        this.update(id, { state: "live", reported: true, status: reportedStatus }, false);
      } else if (recoveredStatus(record.agentStatus)) {
        this.update(id, { state: "live", reported: true, status: recoveredStatus(record.agentStatus)! }, false);
      } else if (row.running === true && record.agentKind === "claude" && this.approvalHooked.has(id)) {
        this.facts.set(id, { state: "live", reported: false, status: null });
        this.applyStatus(id, "idle");
      } else this.update(id, { state: "live", reported: false, status: null }, false);
    }
    if (orphans > 0) console.info(`terminal agents: ended ${orphans} orphan terminal(s)`);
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
    this.update(sessionId, {
      ...(previous ?? { state: "live", reported: false, status: null }),
      state: "live",
      reported: true,
      status: statusOfReport(report),
    });
  }

  private hookStatus(sessionId: string, status: NonNullable<TerminalFacts["status"]>): void {
    if (this.reportedByTerminal.has(sessionId)) return;
    const previous = this.facts.get(sessionId);
    if (previous && previous.state !== "live") return;
    this.update(sessionId, { state: "live", reported: true, status });
  }

  private update(sessionId: string, next: TerminalFacts, announce = true): void {
    const previous = this.facts.get(sessionId);
    this.facts.set(sessionId, next);
    const wasBlocked = previous?.state === "live" && previous.status?.state === "blocked";
    if (next.state !== "live") this.approvals.releaseSession(sessionId, "ended");
    else if (wasBlocked && next.status?.state !== "blocked")
      this.approvals.releaseSession(sessionId, "answered", this.now());
    const status = sessionStatusOf(next, this.statuses.get(sessionId) ?? "idle");
    const activity = announce && !this.ending.has(sessionId) ? activityOf(previous, next) : undefined;
    this.applyStatus(sessionId, status, activity, sendable(previous) !== sendable(next));
  }

  private hasChat(sessionId: string): boolean {
    const record = this.options.get(sessionId);
    return record !== undefined && agentCatalogEntry(record.agentKind ?? "shell").transcript;
  }

  private capabilities(record: TerminalSessionRecord): SessionCapabilities {
    const ceiling = agentCatalogEntry(record.agentKind ?? "shell").capabilities;
    return {
      ...ceiling,
      send: ceiling.send && sendable(this.facts.get(record.id)),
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
    if (record?.agentKind === "omp") return this.locateOmp(record);
    return undefined;
  }

  private async locateOmp(record: TerminalSessionRecord): Promise<TranscriptLocation | undefined> {
    const known = this.ompLocations.get(record.id);
    if (known && this.now() - known.at < OMP_LOCATE_MS) {
      if (known.location && !record.agentSessionRef && known.sessionId)
        this.options.reportAgentSession(record.id, { agentSessionRef: known.sessionId });
      return known.location;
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
    this.ompLocations.set(record.id, {
      location,
      ...(found?.id ? { sessionId: found.id } : {}),
      at: this.now(),
    });
    return location;
  }

  private gitRecord(sessionId: string): TerminalSessionRecord {
    const record = this.options.get(sessionId);
    if (!record) throw new TerminalSessionUnsupportedError("git", sessionId);
    return record;
  }

  private async managedRoot(sessionId: string): Promise<string> {
    const worktreePath = managedWorktreePath(this.gitRecord(sessionId));
    if (!worktreePath) throw new Error("Git mutation requires a managed Peacock worktree");
    const root = (await this.options.git.toplevel(worktreePath)).trim();
    if (resolvePosixPath(root) !== resolvePosixPath(worktreePath))
      throw new Error("Managed worktree path verification failed");
    return worktreePath;
  }

  private pullRequestWorktree(sessionId: string): string {
    const worktree = managedWorktreePath(this.gitRecord(sessionId));
    if (!worktree) throw new Error("Pull requests require a managed Peacock worktree");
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
