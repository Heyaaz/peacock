import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";
import path from "node:path";
import { validDirectory } from "../settings-store.js";
import type {
  DiffSnapshot,
  AgentEvent,
  AgentSession,
  BackendConnection,
  CreateSessionInput,
  GitStatusSnapshot,
  MessageDelivery,
  SessionCapabilities,
  SessionStatus,
  ToolDecision,
  TranscriptChange,
  TranscriptItem,
  TranscriptPage,
  TranscriptPageRequest,
} from "../../shared/agent-contract.js";
import type { CommandRuleDecision, CommandRuleMatch } from "../../shared/command-rules.js";
import { isAgentKindId } from "../../shared/agent-contract.js";
import { agentCatalogEntry } from "../../shared/agent-catalog.js";
import { launchOptions } from "../../shared/agent-launch.js";
import type {
  AgentAvailability,
  TerminalSessionCreateInput,
  TerminalSessionRecord,
} from "../../shared/terminal-ipc.js";
import { AgentUnsupportedError, type AgentRuntimeController } from "../agent-host.js";
import type { ResolvedMessageInput } from "../gjc-sdk-model.js";
import { commitChanges, getGitStatus, pushChanges, sessionWorktreePath, stageFiles, unstageFiles, type GitScope } from "../gjc-sdk-git.js";
import type { TerminalSessionStore } from "../terminal-session-store.js";
import { terminalAgentSession } from "../terminal-session-row.js";
import type { HookChannel, HookMessage } from "./agent-hooks.js";
import { HerdrApprovals } from "./approvals.js";
import { planAgentLaunch, type LaunchPlan } from "./agent-launch.js";
import { activityOf, factsOfTerminal, sessionStatusOf, type ActivityCategory, type TerminalFacts } from "./agent-status.js";
import { claudeSessionOfPid, claudeTranscriptPath } from "./claude-session.js";
import { HcError, type Channel, type HcConnection, type HelloInfo } from "./connection.js";
import type { Terminal } from "./hc-api.generated.js";
import { newestOmpSession, ompBreadcrumb, ompSessionHeader } from "./omp-session.js";
import { SESSION_LABEL } from "./terminals.js";
import { workspaceDiff } from "./workspace-diff.js";
import { createSessionWorktree, discardSessionWorktree, type GitRunner, type PrepareWorktree } from "../worktree-service.js";
import { HerdrTranscripts, type TranscriptLocation } from "./transcript/transcripts.js";

const RESUBSCRIBE_MS = 2000;
const SEND_TIMEOUT_MS = 30_000;
const OMP_LOCATE_MS = 2000;
export const CLAUDE_APPROVAL_MIN_VERSION = "2.1.331";
export const OMP_APPROVAL_MIN_VERSION = "19.1.1";

export function versionAtLeast(version: string | undefined, minimum: string): boolean {
  const parse = (text: string) => (/(\d+)\.(\d+)\.(\d+)/u.exec(text) ?? []).slice(1).map(Number);
  const have = version ? parse(version) : [];
  const want = parse(minimum);
  if (have.length !== 3) return false;
  for (let index = 0; index < 3; index += 1) if (have[index] !== want[index]) return have[index]! > want[index]!;
  return true;
}

export interface HerdrAgentControllerOptions {
  store: TerminalSessionStore;
  core: { connection(): Promise<HcConnection>; readonly core: HelloInfo | undefined; isRunning(): boolean };
  endTerminal(record: TerminalSessionRecord): Promise<void>;
  startTerminal?(record: TerminalSessionRecord): Promise<void>;
  detect(id: TerminalSessionRecord["agentKind"] & string): Promise<AgentAvailability>;
  listAgents(): Promise<AgentAvailability[]>;
  claudeSettingsPath?: () => string | undefined;
  ompExtensionPath?: () => string | undefined;
  hooksListening?: () => boolean;
  commandRules?: {
    decide(projectPath: string, toolName: string, command: string): Promise<CommandRuleMatch | undefined>;
    add(projectPath: string, prefix: string, decision: CommandRuleDecision): Promise<void>;
  };
  emit(event: AgentEvent): void;
  claim?(sessionId: string): void;
  home: string;
  log?(message: string, error?: unknown): void;
  transcripts?: { pollMs?: number; initialBytes?: number };
  readiness?: { timeoutMs?: number; pollMs?: number };
  prepareWorktree?: PrepareWorktree;
  git?: GitRunner;
  onSessionsChanged?(): void;
}

const READY_TIMEOUT_MS = 10 * 60_000;
const READY_POLL_MS = 500;

const EMPTY_PAGE: TranscriptPage = { items: [], hasMoreBefore: false, hasMoreAfter: false, requests: [] };

export class HerdrAgentController implements AgentRuntimeController {
  private readonly facts = new Map<string, TerminalFacts>();
  private readonly statuses = new Map<string, SessionStatus>();
  private readonly unread = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private readonly ending = new Set<string>();
  private readonly addresses = new Map<string, string>();
  private readonly processes = new Map<string, { pid?: number; createdMs?: number }>();
  private readonly launchedAt = new Map<string, number>();
  private readonly ompLocations = new Map<string, { location: TranscriptLocation | undefined; at: number }>();
  private readonly transcripts: HerdrTranscripts;
  private readonly approvals: HerdrApprovals;
  private readonly approvalHooked = new Set<string>();
  private subscription: Channel | undefined;
  private subscribing: Promise<void> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;
  private readonly log: (message: string, error?: unknown) => void;

  constructor(private readonly options: HerdrAgentControllerOptions) {
    this.log = options.log ?? ((message, error) => console.error(`herdr agents: ${message}`, error ?? ""));
    this.approvals = new HerdrApprovals({
      ...(options.commandRules ? { commandRules: options.commandRules } : {}),
      workspaceOf: (sessionId) => this.options.store.get(sessionId)?.workspace,
      lastRowId: (sessionId) => this.transcripts.lastRowId(sessionId),
      changed: (sessionId) => this.transcripts.refresh(sessionId),
    });
    this.transcripts = new HerdrTranscripts({
      locate: (sessionId) => this.locateTranscript(sessionId),
      emit: (event) => options.emit(event),
      overlay: (sessionId) => this.approvals.overlay(sessionId),
      onRows: (sessionId, rows) => this.approvals.noteRows(sessionId, rows),
      ...(options.transcripts?.pollMs !== undefined ? { pollMs: options.transcripts.pollMs } : {}),
      ...(options.transcripts?.initialBytes !== undefined ? { initialBytes: options.transcripts.initialBytes } : {}),
      log: (message, error) => this.log(message, error),
    });
  }

  start(): void {
    if (this.options.core.isRunning()) void this.watch();
  }


  async getConnection(): Promise<BackendConnection> {
    const running = this.options.core.isRunning();
    return {
      state: running ? "connected" : "disconnected",
      backend: "herdr",
      label: "herdr-core",
      detail: this.options.core.core?.version ? `hc ${this.options.core.core.version}` : running ? "Running" : "Not running",
      workspace: "",
    };
  }

  reconnect(): Promise<BackendConnection> {
    this.start();
    return this.getConnection();
  }

  async listSessions(): Promise<AgentSession[]> {
    return this.rows();
  }

  rows(): AgentSession[] {
    return this.options.store.list().map((record) => this.row(record));
  }

  async createSession(input: CreateSessionInput): Promise<AgentSession> {
    return this.createTerminalSession({
      title: input.title ?? "",
      workspace: input.workspace,
      agentKind: input.agentKind ?? "shell",
      ...(input.launch ? { launch: input.launch } : {}),
      ...(input.isolation === "worktree" ? { isolation: "worktree" as const } : {}),
      ...(input.worktreeBranch ? { worktreeBranch: input.worktreeBranch } : {}),
    });
  }

  async createTerminalSession(input: TerminalSessionCreateInput): Promise<AgentSession> {
    const agentKind = input.agentKind ?? "shell";
    if (!isAgentKindId(agentKind) || agentKind === "gjc") throw new Error("Terminal agent is invalid");
    if (!validDirectory(input.workspace)) throw new Error("Workspace must be an existing folder");
    const launch = launchOptions(agentKind, input.launch);
    if (agentKind !== "shell") {
      const agent = await this.options.detect(agentKind);
      if (!agent.installed) throw new Error(`${agent.name}: ${agent.reason ?? "not installed"}`);
    }
    const made =
      input.isolation === "worktree"
        ? await createSessionWorktree({
            workspace: input.workspace,
            ...(input.worktreeBranch ? { branch: input.worktreeBranch } : {}),
            ...(this.options.prepareWorktree ? { prepare: this.options.prepareWorktree } : {}),
            ...(this.options.git ? { git: this.options.git } : {}),
          })
        : undefined;
    let record: TerminalSessionRecord;
    try {
      record = this.options.store.create({
        title: input.title.trim() || agentKind,
        workspace: made?.worktree.path ?? input.workspace,
        agentKind,
        ...(launch ? { launch } : {}),
        ...(agentKind === "claude" ? { agentSessionRef: randomUUID() } : {}),
        ...(made ? { worktree: made.worktree } : {}),
      });
    } catch (error) {
      if (made) await discardSessionWorktree(made, this.options.git);
      throw error;
    }
    this.options.claim?.(record.id);
    const session = this.row(record);
    this.options.emit({ type: "session.created", session });
    return made?.setup ? { ...session, worktreeSetup: made.setup } : session;
  }

  listAgents(): Promise<AgentAvailability[]> {
    return this.options.listAgents();
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    this.options.store.rename(sessionId, title);
    this.emitUpdated(sessionId);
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
    this.ending.add(sessionId);
    try {
      await this.options.endTerminal(record);
    } finally {
      this.options.store.delete(sessionId);
      this.forget(sessionId);
      this.options.onSessionsChanged?.();
    }
    this.options.emit({ type: "session.deleted", sessionId });
  }

  forget(sessionId: string): void {
    this.facts.delete(sessionId);
    this.statuses.delete(sessionId);
    this.revisions.delete(sessionId);
    this.unread.delete(sessionId);
    this.ending.delete(sessionId);
    this.processes.delete(sessionId);
    this.launchedAt.delete(sessionId);
    this.ompLocations.delete(sessionId);
    this.approvalHooked.delete(sessionId);
    this.approvals.forget(sessionId);
    this.transcripts.forget(sessionId);
    for (const [address, owner] of this.addresses) if (owner === sessionId) this.addresses.delete(address);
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

  watchTranscripts(sessionIds: readonly string[]): void {
    this.transcripts.watch(sessionIds.filter((sessionId) => this.hasChat(sessionId)));
  }

  async refreshSessionContext(): Promise<void> {}

  async sendMessage(sessionId: string, input: ResolvedMessageInput): Promise<MessageDelivery> {
    const record = this.options.store.get(sessionId);
    if (!record || !this.hasChat(sessionId)) throw new AgentUnsupportedError("sending messages", sessionId);
    if (input.images.length > 0 || input.files.length > 0)
      throw new Error("A terminal agent takes text only: attach files in its terminal");
    const text = input.text.trim();
    if (!text) throw new Error("The message is empty");
    if (!this.capabilities(record).send) throw new AgentUnsupportedError("sending messages until the agent reports its state", sessionId);
    const address = this.addressOf(sessionId);
    if (!address) throw new Error("The agent's terminal is not running: open its terminal first");
    const hc = await this.options.core.connection();
    try {
      await hc.call("terminal.send", { terminal: address, text }, SEND_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof HcError && error.kind === "blocked") {
        const status = this.facts.get(sessionId)?.status;
        return { kind: "not_executed", detail: status?.msg || status?.kind || "blocked" };
      }
      throw error;
    }
    return "prompt";
  }

  async sendWhenReady(
    sessionId: string,
    text: string,
    options?: { timeoutMs?: number },
  ): Promise<MessageDelivery> {
    const record = this.options.store.get(sessionId);
    if (!record || !this.hasChat(sessionId)) throw new AgentUnsupportedError("sending messages", sessionId);
    if (!this.addressOf(sessionId)) {
      if (!this.options.startTerminal) throw new Error("The agent's terminal is not running: open its terminal first");
      await this.options.startTerminal(record);
    }
    const deadline =
      Date.now() +
      (options?.timeoutMs ?? this.options.readiness?.timeoutMs ?? READY_TIMEOUT_MS);
    const pollMs = this.options.readiness?.pollMs ?? READY_POLL_MS;
    let refused: MessageDelivery | undefined;
    for (;;) {
      if (this.disposed || !this.options.store.get(sessionId)) throw new Error("The session ended before its request was sent");
      const current = this.options.store.get(sessionId)!;
      if (this.statuses.get(sessionId) === "idle" && this.capabilities(current).send && this.addressOf(sessionId)) {
        const delivery = await this.sendMessage(sessionId, { text, images: [], files: [] });
        if (delivery === "prompt") return delivery;
        refused = delivery;
      }
      if (Date.now() >= deadline) {
        const status = this.facts.get(sessionId)?.status;
        return refused ?? { kind: "not_executed", detail: `The agent was not ready for the request: ${status?.msg || status?.kind || this.statuses.get(sessionId) || "no state reported"}` };
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  async getDiff(sessionId: string): Promise<DiffSnapshot> {
    const record = this.options.store.get(sessionId);
    if (!record) throw new AgentUnsupportedError("reading changes", sessionId);
    return workspaceDiff(sessionId, record.workspace);
  }

  private gitScope(sessionId: string): GitScope {
    const record = this.options.store.get(sessionId);
    if (!record) throw new AgentUnsupportedError("git", sessionId);
    return { workspace: record.workspace, sessions: new Map([[sessionId, this.row(record)]]), sessionCwds: new Map([[sessionId, record.workspace]]) };
  }

  async getGitStatus(sessionId: string): Promise<GitStatusSnapshot> {
    return getGitStatus(this.gitScope(sessionId), sessionId);
  }

  async stageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    return stageFiles(this.gitScope(sessionId), sessionId, paths);
  }

  async unstageFiles(sessionId: string, paths: string[]): Promise<GitStatusSnapshot> {
    return unstageFiles(this.gitScope(sessionId), sessionId, paths);
  }

  async commitChanges(sessionId: string, message: string): Promise<GitStatusSnapshot> {
    return commitChanges(this.gitScope(sessionId), sessionId, message);
  }

  async pushChanges(sessionId: string): Promise<GitStatusSnapshot> {
    return pushChanges(this.gitScope(sessionId), sessionId);
  }

  async sessionWorktreePath(sessionId: string): Promise<string | undefined> {
    return sessionWorktreePath(this.gitScope(sessionId), sessionId);
  }


  sessionOfTool(toolId: string): string | undefined {
    const sessionId = sessionOfToolId(toolId);
    return sessionId !== undefined && this.options.store.get(sessionId) !== undefined ? sessionId : undefined;
  }

  toolDecisionInfo(toolId: string, decision: ToolDecision): { name: string; requiresConfirmation: boolean } {
    return this.approvals.decisionInfo(toolId, decision);
  }

  resolveToolCall(toolId: string, decision: ToolDecision): Promise<void> {
    return this.approvals.resolve(toolId, decision);
  }

  async cancelRun(sessionId: string): Promise<void> {
    const address = this.addressOf(sessionId);
    if (!address) return;
    const hc = await this.options.core.connection();
    await hc.call("terminal.interrupt", { terminal: address });
  }

  async markSessionRead(sessionId: string): Promise<void> {
    if (this.unread.delete(sessionId)) this.emitUpdated(sessionId);
  }

  hiddenFromRemote(sessionId: string): boolean {
    const record = this.options.store.get(sessionId);
    return record !== undefined && (record.agentKind ?? "shell") === "shell";
  }

  dispose(): void {
    this.disposed = true;
    this.approvals.dispose();
    this.transcripts.dispose();
    clearTimeout(this.retry);
    void this.subscription?.close();
    this.subscription = undefined;
  }


  async launchPlan(record: TerminalSessionRecord): Promise<LaunchPlan> {
    const agent = record.agentKind === "claude" || record.agentKind === "omp" ? await this.options.detect(record.agentKind) : undefined;
    const settings = this.options.claudeSettingsPath?.();
    const extension = record.agentKind === "omp" && versionAtLeast(agent?.version, OMP_APPROVAL_MIN_VERSION) ? this.options.ompExtensionPath?.() : undefined;
    const plan = await planAgentLaunch(record, {
      detect: (id) => this.options.detect(id),
      claudeSettingsPath: settings,
      ...(extension ? { ompExtensionPath: extension } : {}),
      home: this.options.home,
    });
    const hooked =
      record.agentKind === "claude" ? Boolean(settings) && versionAtLeast(agent?.version, CLAUDE_APPROVAL_MIN_VERSION) : Boolean(extension);
    if (hooked) this.approvalHooked.add(record.id);
    else this.approvalHooked.delete(record.id);
    if (plan.agentSessionRef && plan.agentSessionRef !== record.agentSessionRef)
      this.options.store.reportAgentSession(record.id, { agentSessionRef: plan.agentSessionRef });
    this.launchedAt.set(record.id, Date.now());
    this.ompLocations.delete(record.id);
    this.facts.delete(record.id);
    this.ending.delete(record.id);
    void this.watch();
    return plan;
  }


  onHook(message: HookMessage, channel?: HookChannel): void {
    if (process.env.GAJAE_DEBUG_HERDR)
      console.log(`[herdr hook] ${new Date().toISOString().slice(11, 23)} ${message.event} ${message.session ?? "-"} ${String(message.payload.tool_name ?? "")} ${String(message.payload.tool_use_id ?? "")} ${message.event === "Notification" ? String(message.payload.notification_type ?? message.payload.message ?? "") : ""}`);
    const record = this.recordOfHook(message);
    if (!record) {
      channel?.reply("");
      return;
    }
    const payload = message.payload;
    if (message.event === "PreToolUse" || message.event === "PermissionRequest") this.noteApprovalHook(record.id);
    if (message.event === "PermissionRequest") {
      if (channel) void this.approvals.request(record.id, payload, channel).catch((error: unknown) => {
        this.log(`could not hold the approval of ${record.id}`, error);
        channel.reply("");
      });
      return;
    }
    if (message.event === "PreToolUse") {
      this.approvals.notePreToolUse(record.id, payload);
      return;
    }
    if (message.event === "PostToolUse") {
      this.approvals.notePostToolUse(record.id, payload);
      return;
    }
    if (message.event === "Stop") this.approvals.releaseSession(record.id, "stopped");
    if (message.event === "SessionEnd") this.approvals.releaseSession(record.id, "ended");
    if (message.event === "SessionStart") {
      const ref = typeof payload.session_id === "string" ? payload.session_id : undefined;
      const transcriptPath = typeof payload.transcript_path === "string" ? payload.transcript_path : undefined;
      this.options.store.reportAgentSession(record.id, {
        ...(ref ? { agentSessionRef: ref } : {}),
        ...(transcriptPath ? { transcriptPath } : {}),
      });
      return;
    }
    if (this.facts.get(record.id)?.reported) return;
    if (message.event === "UserPromptSubmit") this.applyStatus(record.id, "running");
    else if (message.event === "Stop") this.applyStatus(record.id, "idle", "completed");
    else if (message.event === "Notification" && payload.notification_type === "permission_prompt")
      this.applyStatus(record.id, "waiting", "permission");
  }

  private recordOfHook(message: HookMessage): TerminalSessionRecord | undefined {
    if (message.session) {
      const record = this.options.store.get(message.session);
      if (record) return record;
    }
    const ref = typeof message.payload.session_id === "string" ? message.payload.session_id : undefined;
    return ref ? this.options.store.list().find((record) => record.agentSessionRef === ref) : undefined;
  }


  private watch(): Promise<void> {
    if (this.disposed || this.subscription) return Promise.resolve();
    this.subscribing ??= this.subscribe()
      .catch((error: unknown) => {
        this.log("could not follow herdr-core events", error);
        this.scheduleResubscribe();
      })
      .finally(() => {
        this.subscribing = undefined;
      });
    return this.subscribing;
  }

  private scheduleResubscribe(): void {
    if (this.disposed || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.options.core.isRunning()) void this.watch();
    }, RESUBSCRIBE_MS);
    this.retry.unref?.();
  }

  private async subscribe(): Promise<void> {
    const hc = await this.options.core.connection();
    const decoder = new TextDecoder();
    let pending = "";
    const { result, channel } = await hc.open(
      "events.subscribe",
      {},
      {
        onData: (payload) => {
          pending += decoder.decode(payload, { stream: true });
          let end = pending.indexOf("\n");
          while (end !== -1) {
            const line = pending.slice(0, end).trim();
            pending = pending.slice(end + 1);
            if (line) this.onEventLine(line);
            end = pending.indexOf("\n");
          }
        },
        onClose: () => {
          if (this.subscription === channel) this.subscription = undefined;
          this.scheduleResubscribe();
        },
      },
    );
    if (this.disposed) {
      void channel.close();
      return;
    }
    this.subscription = channel;
    this.applySnapshot(result.terminals as Terminal[]);
  }

  private applySnapshot(terminals: Terminal[]): void {
    const seen = new Set<string>();
    for (const terminal of terminals) {
      const sessionId = this.sessionOfTerminal(terminal);
      if (!sessionId) continue;
      seen.add(sessionId);
      this.noteProcess(sessionId, terminal);
      const extension = this.options.ompExtensionPath?.();
      if (extension && terminal.argv?.includes(extension)) this.approvalHooked.add(sessionId);
      this.update(sessionId, factsOfTerminal(terminal), false);
      void this.recoverAgentSession(sessionId, terminal);
    }
    for (const record of this.options.store.list())
      if (!seen.has(record.id) && this.statuses.has(record.id)) this.applyStatus(record.id, "idle");
  }

  private onEventLine(line: string): void {
    if (process.env.GAJAE_DEBUG_HERDR) console.log(`[herdr event] ${line.slice(0, 400)}`);
    let message: { method?: string; params?: { type?: string; terminal?: string; data?: Record<string, unknown> } };
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.method !== "event" || !message.params?.terminal) return;
    const { type, terminal: address, data = {} } = message.params;
    if (type === "created") {
      const sessionId = this.sessionOfTerminal({ ...(data as Partial<Terminal>), address } as Terminal);
      if (sessionId) {
        this.noteProcess(sessionId, data as Partial<Terminal>);
        this.update(sessionId, factsOfTerminal(data as Partial<Terminal>), true);
      }
      return;
    }
    const sessionId = this.addresses.get(address) ?? this.sessionOfAddress(address);
    if (!sessionId) return;
    const previous = this.facts.get(sessionId) ?? { state: "live", reported: false, status: null };
    if (type === "status") {
      this.update(sessionId, {
        ...previous,
        state: "live",
        reported: data.reported === true,
        status: (data.status as TerminalFacts["status"]) ?? null,
      });
    } else if (type === "finished") {
      this.update(sessionId, {
        ...previous,
        state: "finished",
        exitCode: typeof data.exit_code === "number" ? data.exit_code : null,
        reason: typeof data.reason === "string" ? data.reason : null,
        signal: typeof data.signal === "number" ? data.signal : null,
      });
    } else if (type === "restarted") {
      this.processes.set(sessionId, { createdMs: Date.now() });
      this.noteProcess(sessionId, data as Partial<Terminal>);
      this.ompLocations.delete(sessionId);
      this.update(sessionId, { state: "live", reported: false, status: null });
    } else if (type === "removed") {
      this.addresses.delete(address);
      this.facts.delete(sessionId);
      this.applyStatus(sessionId, "idle");
    }
  }

  private sessionOfTerminal(terminal: Pick<Terminal, "address" | "labels">): string | undefined {
    const sessionId = terminal.labels?.[SESSION_LABEL];
    if (!sessionId || !this.options.store.get(sessionId)) return undefined;
    this.addresses.set(terminal.address, sessionId);
    return sessionId;
  }

  private sessionOfAddress(address: string): string | undefined {
    const coreId = this.options.core.core?.core.id;
    const record = this.options.store
      .list()
      .find((candidate) => candidate.terminalAddress === address && candidate.coreId === coreId);
    if (record) this.addresses.set(address, record.id);
    return record?.id;
  }

  private addressOf(sessionId: string): string | undefined {
    for (const [address, owner] of this.addresses) if (owner === sessionId) return address;
    const record = this.options.store.get(sessionId);
    return record?.coreId === this.options.core.core?.core.id ? record?.terminalAddress : undefined;
  }

  private async recoverAgentSession(sessionId: string, terminal: Terminal): Promise<void> {
    const record = this.options.store.get(sessionId);
    const pid = terminal.foreground?.pid ?? terminal.pid;
    if (record?.agentKind !== "claude" || terminal.state !== "live" || !pid) return;
    const found = await claudeSessionOfPid(pid, this.options.home);
    if (!found || found.sessionId === record.agentSessionRef) return;
    this.options.store.reportAgentSession(sessionId, {
      agentSessionRef: found.sessionId,
      transcriptPath: claudeTranscriptPath(found.cwd ?? record.workspace, found.sessionId, this.options.home),
    });
  }


  private update(sessionId: string, next: TerminalFacts, announce = true): void {
    const previous = this.facts.get(sessionId);
    this.facts.set(sessionId, next);
    const wasBlocked = previous?.state === "live" && previous.status?.state === "blocked";
    if (next.state !== "live") this.approvals.releaseSession(sessionId, "ended");
    else if (wasBlocked && next.status?.state !== "blocked") this.approvals.releaseSession(sessionId, "answered", Date.now());
    const status = sessionStatusOf(next, this.statuses.get(sessionId) ?? "idle");
    const activity = announce && !this.ending.has(sessionId) ? activityOf(previous, next) : undefined;
    this.applyStatus(sessionId, status, activity, sendable(previous) !== sendable(next));
  }

  private noteProcess(sessionId: string, terminal: Partial<Pick<Terminal, "pid" | "created_ms" | "foreground">>): void {
    const pid = terminal.pid ?? terminal.foreground?.pid ?? undefined;
    const known = this.processes.get(sessionId);
    this.processes.set(sessionId, {
      ...known,
      ...(pid ? { pid } : {}),
      ...(typeof terminal.created_ms === "number" ? { createdMs: terminal.created_ms } : {}),
    });
  }


  private hasChat(sessionId: string): boolean {
    const record = this.options.store.get(sessionId);
    return record !== undefined && agentCatalogEntry(record.agentKind ?? "shell").transcript;
  }

  private capabilities(record: TerminalSessionRecord): SessionCapabilities {
    const ceiling = agentCatalogEntry(record.agentKind ?? "shell").capabilities;
    return {
      ...ceiling,
      send: ceiling.send && sendable(this.facts.get(record.id)),
      approvals: ceiling.approvals && this.approvalHooked.has(record.id) && this.options.hooksListening?.() === true,
    };
  }

  private noteApprovalHook(sessionId: string): void {
    if (this.approvalHooked.has(sessionId)) return;
    this.approvalHooked.add(sessionId);
    this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 0) + 1);
    this.emitUpdated(sessionId);
  }

  private async locateTranscript(sessionId: string): Promise<TranscriptLocation | undefined> {
    const record = this.options.store.get(sessionId);
    if (record?.agentKind === "claude") {
      const ref = record.agentSessionRef;
      const reported = record.transcriptPath && (!ref || path.basename(record.transcriptPath) === `${ref}.jsonl`) ? record.transcriptPath : undefined;
      const file = reported ?? (ref ? claudeTranscriptPath(record.workspace, ref, this.options.home) : undefined);
      return file ? { path: file, format: "claude" } : undefined;
    }
    if (record?.agentKind === "omp") return this.locateOmp(record);
    return undefined;
  }

  private async locateOmp(record: TerminalSessionRecord): Promise<TranscriptLocation | undefined> {
    const known = this.ompLocations.get(record.id);
    if (known && Date.now() - known.at < OMP_LOCATE_MS) {
      if (known.location && !record.agentSessionRef) {
        const header = await ompSessionHeader(known.location.path);
        if (header) this.options.store.reportAgentSession(record.id, { agentSessionRef: header.id });
      }
      return known.location;
    }
    const running = this.processes.get(record.id);
    const since = running?.createdMs ?? this.launchedAt.get(record.id) ?? Date.parse(record.createdAt);
    const home = this.options.home;
    let file: string | undefined;
    let source = "breadcrumb";
    if (running?.pid && this.facts.get(record.id)?.state === "live")
      file = await ompBreadcrumb(running.pid, { home, cwd: record.workspace, since });
    if (!file && record.transcriptPath && (await exists(record.transcriptPath))) {
      file = record.transcriptPath;
      source = "record";
    }
    if (!file) {
      const followed = new Set(
        this.options.store
          .list()
          .flatMap((other) => (other.id !== record.id && other.transcriptPath ? [other.transcriptPath] : [])),
      );
      file = (await newestOmpSession(record.workspace, { home, since, exclude: followed }))?.path;
      source = "folder";
    }
    if (file && (file !== record.transcriptPath || !record.agentSessionRef)) {
      const header = await ompSessionHeader(file);
      this.options.store.reportAgentSession(record.id, { transcriptPath: file, ...(header ? { agentSessionRef: header.id } : {}) });
    }
    if (process.env.GAJAE_DEBUG_HERDR && file !== known?.location?.path)
      console.log(`[herdr transcript] ${record.id} omp ${file ? `${source} ${file}` : "not found"}`);
    const location: TranscriptLocation | undefined = file ? { path: file, format: "omp" } : undefined;
    this.ompLocations.set(record.id, { location, at: Date.now() });
    return location;
  }

  private applyStatus(sessionId: string, status: SessionStatus, activity?: ActivityCategory, offerChanged = false): void {
    const record = this.options.store.get(sessionId);
    if (!record) return;
    const changed = this.statuses.get(sessionId) !== status || offerChanged;
    this.statuses.set(sessionId, status);
    if (changed) this.revisions.set(sessionId, (this.revisions.get(sessionId) ?? 0) + 1);
    if (activity) this.unread.add(sessionId);
    if (changed || activity) this.emitUpdated(sessionId);
    if (activity)
      this.options.emit({
        type: "session.activity",
        sessionId,
        title: record.title,
        unread: true,
        category: activity,
      });
  }

  private row(record: TerminalSessionRecord): AgentSession {
    return terminalAgentSession(record, {
      status: this.statuses.get(record.id) ?? "idle",
      unread: this.unread.has(record.id),
      ...(this.revisions.has(record.id) ? { runRevision: this.revisions.get(record.id) } : {}),
      capabilities: this.capabilities(record),
    });
  }

  private emitUpdated(sessionId: string): void {
    const record = this.options.store.get(sessionId);
    if (process.env.GAJAE_DEBUG_HERDR) console.log(`[herdr status] ${new Date().toISOString().slice(11, 23)} ${sessionId} ${this.statuses.get(sessionId)}`);
    if (record) this.options.emit({ type: "session.updated", session: this.row(record) });
  }
}

function sendable(facts: TerminalFacts | undefined): boolean {
  return facts?.state === "live" && facts.reported;
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

export function sessionOfToolId(toolId: string): string | undefined {
  const match = /^(terminal-[A-Za-z0-9-]+)[:/]/u.exec(toolId);
  return match?.[1];
}
