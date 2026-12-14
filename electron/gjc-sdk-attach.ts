import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import type { FSWatcher } from "node:fs";
import type { AgentCommand, AgentControlPreferences, AgentEvent, AgentSession, HistorySession, TranscriptItem } from "../shared/agent-contract.js";
import type { SessionMetadataStore } from "./session-metadata-store.js";
import { GjcSdkCli, isSessionUnreachable, SdkCliError, type SdkSessionRow } from "./gjc-sdk-cli.js";
import {
  ATTACH_RETRY_INTERVAL_MS,
  GJC_ACCENT,
  historySessionSummary,
  lifecycleUncertainError,
  parentSessionOf,
  readableSessionTitle,
  recentLabel,
  sessionCwdFromLines,
  transcriptHeadLines,
  UNWATCHED_DETACH_GRACE_MS,
} from "./gjc-sdk-foundation.js";
import path from "node:path";

export interface AttachHost {
  brokerSessions(options?: {
    scope?: "repo" | "cwd" | "worktree" | "all";
    initialDiscovery?: boolean;
    reuseUnchangedIndex?: boolean;
  }): Promise<SdkSessionRow[] | undefined>;
  readonly historySummaryCache: Map<string, { mtimeMs: number; size: number; summary: NonNullable<ReturnType<typeof historySessionSummary>>; parentId?: string; }>;
  readonly sessions: Map<string, AgentSession>;
  locateSharedTranscriptFile(
    sessionId: string,
  ): Promise<string | undefined>;
  readonly workspace: string;
  readonly sessionMetadata: SessionMetadataStore | undefined;
  readonly sessionCwds: Map<string, string>;
  readonly emitEvent: (event: AgentEvent) => void;
  readonly generation: number;
  resumeSession(sessionId: string): Promise<AgentSession>;
  readPersistedTranscript(
    sessionId: string,
  ): Promise<TranscriptItem[] | undefined>;
  readonly disposed: boolean;
  markTerminalOnly(sessionId: string): void;
  installTranscript(
    sessionId: string,
    items: TranscriptItem[],
  ): TranscriptItem[];
  discoveredRunState(
    sessionId: string,
  ): Promise<AgentSession["status"] | undefined>;
  advanceRunRevision(sessionId: string): number;
  invalidateDesktopTranscript(sessionId: string): void;
  readonly terminalOnlySessions: Set<string>;
  lastLiveFingerprint: string | undefined;
  lastDiscovered: AgentSession[];
  stopTailFollower(sessionId: string): void;
  readonly attachedSessions: Set<string>;
  readonly attachAttempts: Map<string, number>;
  ensureAttached(
    sessionId: string,
    replay: boolean,
  ): Promise<void>;
  refreshSessionSettings(sessionId: string): Promise<void>;
  startTailFollower(sessionId: string): void;
  requireCli(): Promise<GjcSdkCli>;
  repoFor(sessionId: string): string;
  readonly messageKeys: Map<string, Map<string, string>>;
  readonly modelPreset: AgentControlPreferences["modelPreset"];
  readonly windowHostedSessions: Set<string>;
  readonly sharedSessionFiles: Map<string, string>;
  applyPermissionMode(sessionId: string): Promise<void>;
  refreshSdkCommands(
    sessionId: string,
    advertised?: AgentCommand[],
  ): Promise<void>;
  refreshSessionConfigOptions(sessionId: string): Promise<void>;
  readSharedTranscript(
    sessionId: string,
  ): Promise<TranscriptItem[]>;
  finalizeAllMessages(sessionId: string): void;
  readonly watchedTranscripts: Set<string> | undefined;
  watchSharedTranscript(sessionId: string, filePath: string): void;
  refreshContextUsage(
    sessionId: string,
    options?: { force?: boolean },
  ): Promise<void>;
  readonly detachTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly activePromptSessions: Set<string>;
  readonly workingPhaseSessions: Set<string>;
  readonly sharedSessionWatchers: Map<string, FSWatcher>;
  readonly sharedSessionRefreshTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly transcripts: Map<string, TranscriptItem[]>;
  readonly toolRowIndices: Map<string, Map<string, number>>;
  readonly dirtyTranscriptRows: Map<string, Set<string>>;
  readonly desktopTranscriptBaselines: Map<string, TranscriptItem[]>;
  readonly activeAssistantMessages: Map<string, string>;
  readonly activeThoughts: Map<string, string>;
  readonly sessionSdkOperations: Map<string, Set<string>>;
  readonly contextUsageObservedAt: Map<string, number>;
  readonly transcriptAttachments: Map<string, Promise<void>>;
  readonly cli: GjcSdkCli | undefined;
  recovery: Promise<void> | undefined;
}

export async function listHistorySessions(host: AttachHost): Promise<HistorySession[]> {
  const agentDirectory = path.resolve(
    process.env.GJC_CODING_AGENT_DIR ?? path.join(homedir(), ".gjc/agent"),
  );
  const sessionsDirectory = path.join(agentDirectory, "sessions");
  const liveIds = new Set(
    ((await host.brokerSessions()) ?? [])
      .filter((session) => session.live)
      .map((session) => session.sessionId),
  );
  const files: Array<{
    path: string;
    id: string;
    modified: number;
    size: number;
  }> = [];
  try {
    for (const bucket of await readdir(sessionsDirectory, {
      withFileTypes: true,
    })) {
      if (!bucket.isDirectory()) continue;
      const directory = path.join(sessionsDirectory, bucket.name);
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
        const id = entry.name.slice(0, -".jsonl".length).split("_").at(-1);
        if (!id) continue;
        const filePath = path.join(directory, entry.name);
        try {
          const info = await stat(filePath);
          files.push({
            path: filePath,
            id,
            modified: info.mtimeMs,
            size: info.size,
          });
        } catch {
        }
      }
    }
  } catch {
    return [];
  }
  files.sort((left, right) => right.modified - left.modified);
  const sessions: Array<HistorySession | undefined> = new Array(files.length);
  let next = 0;
  const read = async (): Promise<void> => {
    while (true) {
      const index = next;
      next += 1;
      const file = files[index];
      if (!file) return;
      try {
        const cached = host.historySummaryCache.get(file.path);
        let summary = cached?.summary;
        let parentId = cached?.parentId;
        if (!cached || cached.mtimeMs !== file.modified || cached.size !== file.size) {
          const headLines = await transcriptHeadLines(file.path);
          summary = historySessionSummary(headLines);
          if (!summary) {
            host.historySummaryCache.delete(file.path);
            continue;
          }
          parentId = parentSessionOf(headLines[0], file.id);
          host.historySummaryCache.set(file.path, {
            mtimeMs: file.modified,
            size: file.size,
            summary,
            ...(parentId ? { parentId } : {}),
          });
        }
        if (!summary) continue;
        const workspace = summary.cwd ?? "";
        sessions[index] = {
          id: file.id,
          title: summary.title ?? readableSessionTitle(file.id, undefined),
          workspace,
          updatedAt: recentLabel(new Date(file.modified).toISOString()),
          messageCount: summary.messageCount,
          live: liveIds.has(file.id),
          parentId,
        };
      } catch {
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(8, files.length) }, read),
  );
  const present = new Set(files.map((file) => file.path));
  for (const filePath of host.historySummaryCache.keys()) {
    if (!present.has(filePath)) host.historySummaryCache.delete(filePath);
  }
  return sessions.filter(
    (session): session is HistorySession => session !== undefined,
  );
}

export async function openHistorySession(host: AttachHost, sessionId: string): Promise<AgentSession> {
  if (host.sessions.has(sessionId)) return openHistoryWithControl(host, sessionId);
  const filePath = await host.locateSharedTranscriptFile(sessionId);
  if (!filePath)
    throw new Error(`세션 기록을 찾지 못했습니다: ${sessionId}`);
  let cwd: string | undefined;
  try {
    cwd = sessionCwdFromLines(await transcriptHeadLines(filePath));
  } catch {
  }
  const workspace = cwd ?? host.workspace;
  const session: AgentSession = {
    id: sessionId,
    title: readableSessionTitle(sessionId, undefined),
    subtitle: path.basename(workspace) || workspace,
    workspace,
    runtime: "gjc",
    agentKind: "gjc",
    status: "idle",
    updatedAt: "now",
    updatedAtMs: Date.now(),
    pinned: false,
    unread: false,
    accent: GJC_ACCENT,
    ownership: host.sessionMetadata?.getOwnership(sessionId) ?? "external",
    attachment: "recovering",
  };
  host.sessions.set(sessionId, session);
  host.sessionCwds.set(sessionId, workspace);
  host.sessionMetadata?.setWorkspace(sessionId, workspace);
  host.emitEvent({ type: "session.created", session: { ...session } });
  return openHistoryWithControl(host, sessionId);
}

async function openHistoryWithControl(host: AttachHost, sessionId: string): Promise<AgentSession> {
  const generation = host.generation;
  try {
    return await host.resumeSession(sessionId);
  } catch (error) {
    if (!isSessionUnreachable(error)) throw error;
    const items = await host.readPersistedTranscript(sessionId);
    if (items === undefined) throw error;
    if (host.disposed || generation !== host.generation || !host.sessions.has(sessionId))
      throw new Error("GJC session history opening was cancelled");
    host.markTerminalOnly(sessionId);
    host.installTranscript(sessionId, items);
    const status = await host.discoveredRunState(sessionId);
    const opened = host.sessions.get(sessionId);
    if (
      opened &&
      status &&
      opened.status !== status &&
      opened.status !== "failed" &&
      opened.status !== "starting"
    ) {
      host.advanceRunRevision(sessionId);
      opened.status = status;
      host.emitEvent({ type: "session.updated", session: { ...opened } });
    }
    host.invalidateDesktopTranscript(sessionId);
    return { ...host.sessions.get(sessionId)! };
  }
}

export async function resumeSession(host: AttachHost, sessionId: string): Promise<AgentSession> {
  const session = host.sessions.get(sessionId);
  if (!session) throw new Error(`Unknown GJC session: ${sessionId}`);
  host.terminalOnlySessions.delete(sessionId);
  host.stopTailFollower(sessionId);
  host.attachedSessions.delete(sessionId);
  host.attachAttempts.delete(sessionId);
  try {
    await host.ensureAttached(sessionId, true);
    await host.refreshSessionSettings(sessionId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/no current Router attachment|provider_lease_conflict/iu.test(message)) {
      host.terminalOnlySessions.add(sessionId);
      session.attachment = "terminal-only";
      session.ownership = "external";
      host.emitEvent({ type: "session.updated", session: { ...session } });
      throw new Error(
        "다른 터미널이 이 세션을 잡고 있어 이어서 진행할 수 없습니다. 해당 GJC를 종료한 뒤 다시 시도하세요.",
      );
    }
    if (!lifecycleUncertainError(error)) throw error;
    host.attachedSessions.delete(sessionId);
    session.attachment = "recovering";
    host.emitEvent({ type: "session.updated", session: { ...session } });
  }
  const resumed = host.sessions.get(sessionId);
  if (!resumed) throw new Error(`Unknown GJC session: ${sessionId}`);
  host.invalidateDesktopTranscript(sessionId);
  return { ...resumed };
}

export async function ensureAttached(
  host: AttachHost,
  sessionId: string,
  replay: boolean,
): Promise<void> {
  if (host.attachedSessions.has(sessionId)) {
    host.startTailFollower(sessionId);
    return;
  }
  const cli = await host.requireCli();
  const generation = host.generation;
  const wasListed = host.sessions.has(sessionId);
  const requireCurrentAttachment = (): void => {
    if (host.disposed || generation !== host.generation || (wasListed && !host.sessions.has(sessionId)))
      throw new Error("GJC session attachment was cancelled");
  };
  requireCurrentAttachment();
  const cwd = host.repoFor(sessionId);
  if (replay) {
    host.installTranscript(sessionId, []);
    host.messageKeys.set(sessionId, new Map());
  }
  const row = await cli.inspectSession(sessionId, { repo: cwd });
  requireCurrentAttachment();
  if (row?.deleted)
    throw new SdkCliError(
      "session_deleted",
      `Session ${sessionId} was deleted.`,
    );
  if (row?.live === true)
    await cli.queryItems(sessionId, "session.metadata", {}, { repo: cwd });
  let rehosted = false;
  if (!row?.live) {
    const sessionPath = await host.locateSharedTranscriptFile(sessionId);
    requireCurrentAttachment();
    if (!sessionPath)
      throw new SdkCliError(
        "session_not_found",
        `Session ${sessionId} has no saved transcript.`,
      );
    await cli.rawGlobal(
      "session.resume",
      { sessionId, cwd, sessionPath, modelPreset: host.modelPreset },
      { repo: cwd },
    );
    rehosted = true;
    host.windowHostedSessions.add(sessionId);
    host.sharedSessionFiles.delete(sessionId);
  }
  const owned = rehosted || host.sessions.get(sessionId)?.ownership === "gajae";
  requireCurrentAttachment();
  if (owned) await host.applyPermissionMode(sessionId);
  void host.refreshSdkCommands(sessionId);
  await host.refreshSessionConfigOptions(sessionId);
  requireCurrentAttachment();
  if (replay) {
    const restored = await host.readSharedTranscript(sessionId).catch(() => []);
    if (restored.length > 0) host.installTranscript(sessionId, restored);
    host.finalizeAllMessages(sessionId);
  }
  host.attachedSessions.add(sessionId);
  host.terminalOnlySessions.delete(sessionId);
  host.startTailFollower(sessionId);
  if (
    host.watchedTranscripts !== undefined &&
    !host.watchedTranscripts.has(sessionId)
  )
    scheduleDetach(host, sessionId);
  const watched = await host.locateSharedTranscriptFile(sessionId);
  if (watched) host.watchSharedTranscript(sessionId, watched);
  const session = host.sessions.get(sessionId);
  if (session) {
    if (rehosted) {
      session.ownership = "gajae";
      host.sessionMetadata?.setOwnership(sessionId, "gajae");
    }
    session.attachment = "attached";
    if (session.status === "failed")
      session.status = (await host.discoveredRunState(sessionId)) ?? "idle";
    host.emitEvent({ type: "session.updated", session: { ...session } });
  }
  void host.refreshContextUsage(sessionId, { force: true });
}

export function scheduleDetach(host: AttachHost, sessionId: string): void {
  if (
    host.disposed ||
    host.detachTimers.has(sessionId) ||
    host.watchedTranscripts?.has(sessionId)
  )
    return;
  const timer = setTimeout(() => {
    host.detachTimers.delete(sessionId);
    if (host.disposed || host.watchedTranscripts?.has(sessionId)) return;
    if (!host.attachedSessions.has(sessionId)) return;
    const session = host.sessions.get(sessionId);
    if (
      host.activePromptSessions.has(sessionId) ||
      host.workingPhaseSessions.has(sessionId) ||
      session?.status === "running"
    ) {
      scheduleDetach(host, sessionId);
      return;
    }
    detachSession(host, sessionId);
  }, UNWATCHED_DETACH_GRACE_MS);
  timer.unref?.();
  host.detachTimers.set(sessionId, timer);
}

function detachSession(host: AttachHost, sessionId: string): void {
  if (!host.attachedSessions.has(sessionId)) return;
  const session = host.sessions.get(sessionId);
  if (
    host.activePromptSessions.has(sessionId) ||
    host.workingPhaseSessions.has(sessionId) ||
    session?.status === "running"
  )
    return;
  host.stopTailFollower(sessionId);
  host.attachedSessions.delete(sessionId);
  const watcher = host.sharedSessionWatchers.get(sessionId);
  watcher?.close();
  host.sharedSessionWatchers.delete(sessionId);
  const refreshTimer = host.sharedSessionRefreshTimers.get(sessionId);
  if (refreshTimer) clearTimeout(refreshTimer);
  host.sharedSessionRefreshTimers.delete(sessionId);
  host.transcripts.delete(sessionId);
  host.toolRowIndices.delete(sessionId);
  host.dirtyTranscriptRows.delete(sessionId);
  host.desktopTranscriptBaselines.delete(sessionId);
  host.messageKeys.delete(sessionId);
  host.activeAssistantMessages.delete(sessionId);
  host.activeThoughts.delete(sessionId);
  host.sessionSdkOperations.delete(sessionId);
  host.contextUsageObservedAt.delete(sessionId);
  if (session) {
    session.attachment = "attachable";
    host.emitEvent({ type: "session.updated", session: { ...session } });
  }
}

export function refreshTranscriptAttachment(host: AttachHost, sessionId: string): void {
  if (
    !host.disposed &&
    host.sessions.get(sessionId)?.attachment === "attachable" &&
    !host.terminalOnlySessions.has(sessionId) &&
    !host.attachedSessions.has(sessionId) &&
    !host.transcriptAttachments.has(sessionId)
  ) {
    const lastAttempt = host.attachAttempts.get(sessionId) ?? 0;
    if (Date.now() - lastAttempt > ATTACH_RETRY_INTERVAL_MS) {
      host.attachAttempts.set(sessionId, Date.now());
      const generation = host.generation;
      const refresh = (async () => {
        try {
          await host.ensureAttached(sessionId, false);
          if (!host.disposed && generation === host.generation && host.sessions.has(sessionId))
            await host.refreshSessionSettings(sessionId);
        } catch {
        }
      })().finally(() => {
        if (host.transcriptAttachments.get(sessionId) === refresh)
          host.transcriptAttachments.delete(sessionId);
      });
      host.transcriptAttachments.set(sessionId, refresh);
    }
  }
}

export function recoverOwnedSessions(host: AttachHost): Promise<void> {
  if (!host.cli) return Promise.resolve();
  if (host.recovery) return host.recovery;
  const pass = recoverOwnedSessionsOnce(host).finally(() => {
    if (host.recovery === pass) host.recovery = undefined;
  });
  host.recovery = pass;
  return pass;
}

async function recoverOwnedSessionsOnce(host: AttachHost): Promise<void> {
  const watched = host.watchedTranscripts;
  const candidates = [...host.sessions.values()]
    .filter((session) => {
      if (
        session.ownership !== "gajae" ||
        host.attachedSessions.has(session.id) ||
        !host.sessionCwds.get(session.id)
      )
        return false;
      if (!watched) return true;
      return (
        watched.has(session.id) ||
        session.status === "running" ||
        host.activePromptSessions.has(session.id) ||
        host.workingPhaseSessions.has(session.id)
      );
    })
    .sort(
      (left, right) =>
        Number(right.status === "running") -
        Number(left.status === "running"),
    );
  let next = 0;
  const recoverOne = async (): Promise<void> => {
    while (true) {
      const session = candidates[next];
      next += 1;
      if (!session) return;
      try {
        await host.ensureAttached(session.id, false);
        session.attachment = "attached";
        session.status = (await host.discoveredRunState(session.id)) ?? "idle";
        session.unread = true;
        host.sessionMetadata?.setUnread(session.id, true);
        host.emitEvent({ type: "session.updated", session: { ...session } });
        host.emitEvent({
          type: "session.activity",
          sessionId: session.id,
          title: session.title,
          unread: true,
          category: "recovered",
        });
      } catch {
        session.attachment = "recovering";
        session.status = "failed";
        host.emitEvent({ type: "session.updated", session: { ...session } });
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(2, candidates.length) },
      () => recoverOne(),
    ),
  );
}

export function markTerminalOnly(host: AttachHost, sessionId: string): void {
  host.terminalOnlySessions.add(sessionId);
  host.attachedSessions.delete(sessionId);
  host.stopTailFollower(sessionId);
  host.lastLiveFingerprint = undefined;
  const session = host.sessions.get(sessionId);
  if (!session) return;
  session.attachment = "terminal-only";
  session.ownership = "external";
  host.lastDiscovered = host.lastDiscovered.map((row) =>
    row.id === sessionId ? { ...session } : row,
  );
  host.emitEvent({ type: "session.updated", session: { ...session } });
}
