import {
  type ArtifactContent,
  type DiffSnapshot,
  type EffectiveRuntimeState,
  type GeneratedFilePreview,
  type GitStatusSnapshot,
  type GoalOperation,
  type GoalSnapshot,
  type HistorySession,
  type MessageDelivery,
  type QueuedMessage,
  type QuestionSubmission,
  type SubagentSnapshot,
  type TranscriptPage,
  type TranscriptPageRequest,
} from "../../shared/agent-contract";
import type { ForkSessionInput, WorkspaceFileIndex } from "../../shared/agent-contract";
import type { HandoffResult, HandoffSessionInput } from "../../shared/provider-handoff";
import type { ModelUsageDesktopBridge } from "../../shared/model-usage";
import type { RemoteAccessBridge, RemoteClientStatus, RemoteTerminalBridge } from "../../shared/remote-protocol";
import {
  remoteConfigOptions,
  type RemoteSessionRoot,
  type SessionDirectoryListing,
  type SessionFileContent,
} from "../../shared/remote-mobile";
import type { GlobalSearchResult } from "../../shared/productivity-ipc";
import type { SessionSearchHit } from "../../shared/session-search";
import type { AgentBackend } from "./agent-backend";
import type { BackendAction } from "./backend-actions";
import type {
  AgentEvent,
  AgentSession,
  BackendConnection,
  CreateSessionInput,
  MessageInput,
  ToolDecision,
  TranscriptChange,
  TranscriptItem,
} from "./types";
import { RemoteClient, type RemoteClientOptions } from "../remote/client";
import { openRemoteTerminal } from "../remote/terminal-connection";
import { StreamDeltaCoalescer } from "./stream-delta-coalescer";
import { t } from "../i18n";


/**
 * What the remote surface does not expose, which the window leaves out (backend-actions.ts) instead of
 * drawing a control that can only answer "desktop only". Each name is the one its controls are hidden by.
 * Offering one on the phone again means giving the host its operation, implementing the method below that
 * now throws, and deleting its name here; nothing in the window changes.
 */
export const REMOTE_UNSUPPORTED_ACTIONS: ReadonlySet<BackendAction> = new Set<BackendAction>([
  "removeSession",
  "forkSession",
  "resumeSession",
  "compactSession",
  "cycleThinking",
  "goalControl",
  "gitWrite",
]);

/**
 * The browser's real backend.
 *
 * It speaks to the host over the remote API instead of faking a runtime, which
 * is what the browser used to do. Everything the remote surface does not expose
 * (deletion, compaction, git writes, file previews) is named in
 * `unsupportedActions`, so the window draws no control for it; a call that
 * still gets here (a stale tab, a link) fails with a reason instead of an empty
 * result, so a phone never looks like it did something the host never did.
 * New sessions, titles, model and effort go to the host, which decides what a
 * phone may start and change (design M5); a local session's files, `@` names
 * and the conversation search are read through it too (M6).
 */

function desktopOnlyError(): string {
  return t("이 작업은 Peacock 데스크톱 앱에서만 할 수 있습니다.");
}

export class RemoteAgentBackend implements AgentBackend {
  readonly client: RemoteClient;
  readonly remoteAccess: RemoteAccessBridge;
  readonly unsupportedActions = REMOTE_UNSUPPORTED_ACTIONS;
  /**
   * The host reads the providers' traces; a phone has none of its own. One object for the backend's life, because
   * the usage poller shares one reading per bridge.
   */
  readonly usage: ModelUsageDesktopBridge = { read: () => this.client.usage() };
  readonly remoteTerminals: RemoteTerminalBridge;
  /**
   * Another computer's terminal rows this device last reported, by id (mobile M3). They come from their own
   * route rather than the snapshot, so a change to them is told to the shell as session events here.
   */
  private terminalRows = new Map<string, AgentSession>();
  private terminalRefresh?: Promise<void>;
  private terminalRefreshAgain = false;
  private readonly listeners = new Set<(event: AgentEvent) => void>();
  /** Same 16ms join the desktop uses, so a remote chunk does not parse on its own. */
  private readonly coalescer = new StreamDeltaCoalescer((event) => {
    this.publish(event);
  });

  private lastConnection?: BackendConnection;
  private replayRepair?: Promise<void>;
  private repairRequested = false;
  /**
   * Sessions the shell is showing or has cached. A gap reloads only these.
   * Unset until the shell reports, so a repair that races the first paint still
   * covers every session in the snapshot.
   */
  private watchedTranscriptIds?: ReadonlySet<string>;
  private watchedTranscriptKey?: string;
  /** How many configurations the stream has delivered per session; a read answered after a newer one is dropped. */
  private readonly configVersions = new Map<string, number>();

  constructor(options: RemoteClientOptions = {}) {
    this.client = new RemoteClient({
      ...options,
      onEvent: (event) => this.ingest(event),
      onResync: () => this.requestReplayRepair(),
      onTerminalsChanged: () => this.refreshTerminalRows(),
    });
    this.remoteTerminals = {
      readScreen: (sessionId, lines) => this.client.terminalScreen(sessionId, lines),
      open: (sessionId, handlers) => openRemoteTerminal(this.client, sessionId, handlers),
    };
    this.remoteAccess = {
      getStatus: async () => this.client.getStatus(),
      subscribe: (listener: (status: RemoteClientStatus) => void) =>
        this.client.subscribe(listener),
      pair: async (code: string) => {
        await this.client.pair(code);
        await this.refreshSnapshot();
        this.client.startRealtime();
      },
      forget: () => {
        this.client.forget();
      },
      refresh: async () => {
        await this.refreshSnapshot();
        this.client.startRealtime();
      },
    };
    this.client.startRealtime();
  }

  /** Publishes text on the frame clock while keeping other events immediate. */
  private ingest(event: AgentEvent): void {
    if (event.type === "session.config") {
      this.configVersions.set(event.sessionId, (this.configVersions.get(event.sessionId) ?? 0) + 1);
      // The host refuses a mode change from a phone, so a phone is not offered the mode menu at all.
      this.coalescer.receive({ ...event, options: remoteConfigOptions(event.options) });
      return;
    }
    this.coalescer.receive(event);
  }

  private publish(event: AgentEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private async refreshSnapshot(): Promise<void> {
    await this.client.snapshot().catch(() => undefined);
  }

  /**
   * Repairs replay gaps one at a time.
   *
   * A gap that arrives while a repair is already reading marks another round
   * instead of being ignored, and a failed round is retried before the incomplete
   * cache is reported: a host that is merely busy should not look disconnected.
   */
  private requestReplayRepair(): void {
    this.repairRequested = true;
    if (this.replayRepair) return;
    this.replayRepair = this.reconcileReplayGap().finally(() => {
      this.replayRepair = undefined;
      if (this.repairRequested) this.requestReplayRepair();
    });
  }

  private async reconcileReplayGap(): Promise<void> {
    while (this.repairRequested) {
      this.repairRequested = false;
      if (await this.repairReplayOnce()) continue;
      // The live stream may still be delivering events, but the cache cannot be
      // trusted to contain the missed window. Say so instead of reporting success.
      this.reportIncompleteRepair();
      return;
    }
  }

  private async repairReplayOnce(): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const snapshot = await this.client.snapshot().catch(() => undefined);
      if (snapshot) {
        this.lastConnection = snapshot.connection;
        const watched = this.watchedTranscriptIds;
        const sessions = watched
          ? snapshot.sessions.filter((session) => watched.has(session.id))
          : snapshot.sessions;
        for (const session of sessions)
          this.ingest({ type: "transcript.invalidated", sessionId: session.id });
        return true;
      }
      if (attempt < 2)
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
    return false;
  }

  private reportIncompleteRepair(): void {
    const connection = this.lastConnection;
    if (!connection) return;
    this.ingest({
      type: "connection.updated",
      connection: {
        ...connection,
        state: "error",
        detail:
          t("원격 대화 동기화에 실패했습니다. 다시 연결한 뒤 대화를 확인해 주세요."),
      },
    });
  }

  async getConnection(): Promise<BackendConnection> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const snapshot = await this.client.snapshot();
        this.lastConnection = snapshot.connection;
        return snapshot.connection;
      } catch (error) {
        if (attempt === 1) throw error;
      }
    }
    throw new Error(t("호스트에 연결할 수 없습니다."));
  }

  async listSessions(): Promise<AgentSession[]> {
    const [snapshot, terminals] = await Promise.all([this.client.snapshot(), this.client.terminals()]);
    this.lastConnection = snapshot.connection;
    // an unreadable terminal list keeps the rows already shown: a dropped request is not a revoked one
    if (terminals) this.terminalRows = new Map(terminals.map((row) => [row.id, row]));
    const listed = new Set(snapshot.sessions.map((session) => session.id));
    return [...snapshot.sessions, ...[...this.terminalRows.values()].filter((row) => !listed.has(row.id))];
  }

  /** Rereads the terminal rows and tells the shell which came, changed or went. One read at a time. */
  private refreshTerminalRows(): void {
    this.terminalRefreshAgain = true;
    if (this.terminalRefresh) return;
    this.terminalRefresh = (async () => {
      while (this.terminalRefreshAgain) {
        this.terminalRefreshAgain = false;
        const terminals = await this.client.terminals();
        if (!terminals) continue;
        const previous = this.terminalRows;
        this.terminalRows = new Map(terminals.map((row) => [row.id, row]));
        for (const row of terminals) {
          const before = previous.get(row.id);
          if (!before) this.ingest({ type: "session.created", session: row });
          else if (JSON.stringify(before) !== JSON.stringify(row)) this.ingest({ type: "session.updated", session: row });
        }
        for (const id of previous.keys())
          if (!this.terminalRows.has(id)) this.ingest({ type: "session.deleted", sessionId: id });
      }
    })().finally(() => {
      this.terminalRefresh = undefined;
    });
  }

  getTranscript(sessionId: string): Promise<TranscriptItem[]> {
    return this.client.transcript(sessionId) as Promise<TranscriptItem[]>;
  }

  getTranscriptPage(
    sessionId: string,
    request?: TranscriptPageRequest,
  ): Promise<TranscriptPage> {
    return this.client.transcriptPage(sessionId, request);
  }

  getTranscriptChanges(sessionId: string): Promise<TranscriptChange> {
    return this.client.transcriptChanges(sessionId);
  }

  getTranscriptRevision(sessionId: string): Promise<string | undefined> {
    return this.client.transcriptRevision(sessionId);
  }

  watchTranscripts(sessionIds: readonly string[]): void {
    const key = sessionIds.join("\0");
    if (key === this.watchedTranscriptKey) return;
    this.watchedTranscriptKey = key;
    this.watchedTranscriptIds = new Set(sessionIds);
  }

  async refreshSessionContext(sessionId: string): Promise<void> {
    const config = this.loadSessionConfig(sessionId);
    await this.client.context(sessionId);
    await config;
  }

  /**
   * The model and effort lists the host last published for a session.
   *
   * GJC publishes them when a session attaches, which is usually before this phone connected, and a
   * stream starts at the present, so the composer's menus would hold only the current model. The
   * host keeps the last list; it is used unless the stream delivered a newer one meanwhile.
   */
  private async loadSessionConfig(sessionId: string): Promise<void> {
    const seen = this.configVersions.get(sessionId) ?? 0;
    const options = await this.client.sessionConfigOptions(sessionId).catch(() => undefined);
    if (!options?.length || (this.configVersions.get(sessionId) ?? 0) !== seen) return;
    this.ingest({ type: "session.config", sessionId, options });
  }

  async listHistorySessions(): Promise<HistorySession[]> {
    return (await this.client.historySessions()) as HistorySession[];
  }

  async listQueuedMessages(sessionId: string): Promise<QueuedMessage[]> {
    return (await this.client.queued(sessionId)) as QueuedMessage[];
  }

  async getGoal(sessionId: string): Promise<GoalSnapshot> {
    return (await this.client.goal(sessionId)) as GoalSnapshot;
  }

  async listSubagents(sessionId: string): Promise<SubagentSnapshot[]> {
    return (await this.client.subagents(sessionId)) as SubagentSnapshot[];
  }

  async getGitStatus(sessionId: string): Promise<GitStatusSnapshot> {
    return (await this.client.gitStatus(sessionId)) as GitStatusSnapshot;
  }

  async getDiff(sessionId: string): Promise<DiffSnapshot> {
    return (await this.client.diff(sessionId)) as DiffSnapshot;
  }

  async readArtifact(sessionId: string, artifactId: string): Promise<ArtifactContent> {
    return (await this.client.artifact(sessionId, artifactId)) as ArtifactContent;
  }

  async sendMessage(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    return this.client.sendMessage(sessionId, input);
  }

  steerSession(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    return this.client.steer(sessionId, input);
  }

  queueFollowUp(sessionId: string, input: MessageInput): Promise<MessageDelivery> {
    return this.client.queueFollowUp(sessionId, input);
  }

  async flushQueuedNow(sessionId: string): Promise<boolean> {
    return this.client.flushFollowUps(sessionId);
  }

  suggestNextInput(sessionId: string): Promise<string | null> {
    return this.client.suggestNextInput(sessionId);
  }

  async cancelRun(sessionId: string): Promise<void> {
    await this.client.cancelRun(sessionId);
  }

  async resolveToolCall(toolId: string, decision: ToolDecision): Promise<void> {
    await this.client.resolveToolCall(toolId, decision);
  }

  async answerQuestion(
    sessionId: string,
    gateId: string,
    submission: QuestionSubmission,
    idempotencyKey: string,
  ): Promise<void> {
    await this.client.answerQuestion(sessionId, gateId, submission, idempotencyKey);
  }

  async markSessionRead(sessionId: string): Promise<void> {
    await this.client.markRead(sessionId);
  }

  async reconnect(): Promise<BackendConnection> {
    await this.client.resume();
    return this.getConnection();
  }

  subscribe(listener: (event: AgentEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.coalescer.dispose();
    this.client.dispose();
    this.listeners.clear();
  }

  private async desktopOnly<T>(): Promise<T> {
    throw new Error(desktopOnlyError());
  }

  // Session management (design M5): what a phone names, and nothing the host would drop anyway.

  listSessionRoots(): Promise<RemoteSessionRoot[]> {
    return this.client.sessionRoots();
  }

  createSession(input: CreateSessionInput): Promise<AgentSession> {
    return this.client.createSession({
      workspace: input.workspace,
      runtime: input.runtime,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.agentKind !== undefined ? { agentKind: input.agentKind } : {}),
      ...(input.modelPreset !== undefined ? { modelPreset: input.modelPreset } : {}),
    });
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.client.renameSession(sessionId, title);
  }

  async setSessionConfig(sessionId: string, configId: string, value: string): Promise<void> {
    await this.client.setSessionConfig(sessionId, configId, value);
  }

  // Files and search (design M6): read-only, by paths relative to a local session's folder; the
  // host resolves and checks every path and keeps hidden sessions out of search.

  listSessionFiles(sessionId: string, directory: string): Promise<SessionDirectoryListing> {
    return this.client.sessionFiles(sessionId, directory);
  }

  readSessionFile(sessionId: string, path: string): Promise<SessionFileContent> {
    return this.client.sessionFile(sessionId, path);
  }

  listMentionFiles(sessionId: string): Promise<WorkspaceFileIndex> {
    return this.client.workspaceFiles(sessionId);
  }

  searchTranscripts(query: string, limit?: number): Promise<GlobalSearchResult[]> {
    return this.client.searchTranscripts(query, limit);
  }

  searchSessions(query: string, limit?: number): Promise<SessionSearchHit[]> {
    return this.client.searchSessions(query, limit);
  }

  handoffSession(_input: HandoffSessionInput): Promise<HandoffResult> {
    return this.desktopOnly();
  }

  forkSession(_input: ForkSessionInput): Promise<AgentSession> {
    return this.desktopOnly();
  }

  resumeSession(_sessionId: string): Promise<AgentSession> {
    return this.desktopOnly();
  }

  openHistorySession(_sessionId: string): Promise<AgentSession> {
    return this.desktopOnly();
  }

  confirmSessionRemoval(_sessionId: string, _action: "delete" | "hide"): Promise<boolean> {
    return this.desktopOnly();
  }

  deleteSession(_sessionId: string): Promise<void> {
    return this.desktopOnly();
  }

  hideSession(_sessionId: string): Promise<void> {
    return this.desktopOnly();
  }

  cycleThinking(_sessionId: string): Promise<string | undefined> {
    return this.desktopOnly();
  }

  compactSession(_sessionId: string): Promise<void> {
    return this.desktopOnly();
  }

  previewFile(_sessionId: string, _filePath: string): Promise<GeneratedFilePreview> {
    return this.desktopOnly();
  }

  operateGoal(_sessionId: string, _operation: GoalOperation): Promise<GoalSnapshot> {
    return this.desktopOnly();
  }

  endWorkflow(_sessionId: string, _skill: string): Promise<GoalSnapshot> {
    return this.desktopOnly();
  }

  refreshRuntimeState(_sessionId: string): Promise<EffectiveRuntimeState> {
    return this.desktopOnly();
  }

  stageFiles(_sessionId: string, _paths: string[]): Promise<GitStatusSnapshot> {
    return this.desktopOnly();
  }

  unstageFiles(_sessionId: string, _paths: string[]): Promise<GitStatusSnapshot> {
    return this.desktopOnly();
  }

  commitChanges(_sessionId: string, _message: string): Promise<GitStatusSnapshot> {
    return this.desktopOnly();
  }

  pushChanges(_sessionId: string): Promise<GitStatusSnapshot> {
    return this.desktopOnly();
  }
}
