import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import type { AgentEvent, AgentSession } from "../shared/agent-contract.js";
import type { SessionMetadataStore } from "./session-metadata-store.js";
import { GjcSdkCli, isSessionUnreachable, type SdkSessionRow } from "./gjc-sdk-cli.js";
import {
  ATTACH_RETRY_INTERVAL_MS,
  historySessionSummary,
  parentSessionOf,
  SessionInfo,
  sessionInfoToAgentSession,
  transcriptHeadLines,
} from "./gjc-sdk-foundation.js";
import { statsRevision } from "./gjc-sdk-files.js";
import path from "node:path";

export function codingAgentDir(): string {
  return path.resolve(
    process.env.GJC_CODING_AGENT_DIR ?? path.join(homedir(), ".gjc/agent"),
  );
}

export function brokerSessionIndexPath(): string {
  return path.join(codingAgentDir(), "sdk", "sessions", "index.jsonl");
}

export function brokerSessionSnapshotPath(): string {
  return path.join(codingAgentDir(), "sdk", "sessions", "index.snapshot.json");
}

export interface DiscoveryHost {
  brokerSessions(options?: {
    scope?: "repo" | "cwd" | "worktree" | "all";
    initialDiscovery?: boolean;
    reuseUnchangedIndex?: boolean;
  }): Promise<SdkSessionRow[] | undefined>;
  lastDiscovered: AgentSession[];
  readonly discoveredLiveSessions: Set<string>;
  readonly emitEvent: (event: AgentEvent) => void;
  readonly sessionMetadata: SessionMetadataStore | undefined;
  liveRouteReachable(row: SdkSessionRow): Promise<boolean>;
  readonly terminalOnlySessions: Set<string>;
  readonly sessions: Map<string, AgentSession>;
  lastLiveFingerprint: string | undefined;
  readonly workspace: string;
  readonly activePromptSessions: Set<string>;
  readonly liveRunningSessions: Set<string>;
  readonly pendingAsyncWorkSessions: Map<string, string[]>;
  syncRunStateWatchers(sessionIds: readonly string[]): Promise<void>;
  discoveredRunState(
    sessionId: string,
  ): Promise<AgentSession["status"] | undefined>;
  readonly workingPhaseSessions: Set<string>;
  liveEvidenceQuiet(sessionId: string): boolean;
  locateSharedTranscriptFile(
    sessionId: string,
  ): Promise<string | undefined>;
  readonly attachedSessions: Set<string>;
  currentRunRevision(sessionId: string): number;
  settleQuietRunningRow(
    sessionId: string,
    transcriptStatus: AgentSession["status"] | undefined,
    currentSession: AgentSession | undefined,
  ): boolean;
  readonly runtimeIdleSessions: Set<string>;
  readonly locallyAbortedSessions: Set<string>;
  sessionParentId(
    sessionId: string,
  ): Promise<string | undefined>;
  advanceRunRevision(sessionId: string): number;
  readonly sessionCwds: Map<string, string>;
  readonly routeProbes: Map<string, { at: number; reachable: boolean }>;
  requireCli(): Promise<GjcSdkCli>;
  readonly disposed: boolean;
  startupSessionRows: SdkSessionRow[] | undefined;
  cachedBrokerRows: SdkSessionRow[] | undefined;
  cachedBrokerRevision: string | undefined;
  readonly sessionParents: Map<string, string | null>;
}

export async function discoverSessions(host: DiscoveryHost): Promise<AgentSession[]> {
  const liveRanks = new Map<string, number>();
  const liveWorkspaces = new Set<string>();
  const deadSessionIds = new Set<string>();
  const brokerRows = await host.brokerSessions({ initialDiscovery: true });
  if (!brokerRows)
    return host.lastDiscovered.map((session) => ({ ...session }));
  host.sessionMetadata?.forgetHiddenOutside(
    new Set(brokerRows.map((session) => session.sessionId)),
  );
  const knownIds = new Set([
    ...host.sessions.keys(),
    ...host.lastDiscovered.map((session) => session.id),
  ]);
  for (const row of brokerRows) {
    if (row.live && !row.deleted) {
      host.discoveredLiveSessions.add(row.sessionId);
    } else if (
      (row.live === false || row.deleted === true) &&
      host.discoveredLiveSessions.delete(row.sessionId) &&
      knownIds.has(row.sessionId)
    ) {
      host.emitEvent({ type: "session.deleted", sessionId: row.sessionId });
    }
  }
  const liveRows: SdkSessionRow[] = [];
  for (const session of brokerRows) {
    if (!session.live || session.deleted || host.sessionMetadata?.isHidden(session.sessionId)) {
      deadSessionIds.add(session.sessionId);
      continue;
    }
    liveRows.push(session);
  }
  const reachable = await Promise.all(
    liveRows.map((session) => host.liveRouteReachable(session)),
  );
  liveRows.forEach((session, index) => {
    if (!reachable[index]) {
      deadSessionIds.add(session.sessionId);
      return;
    }
    const attachable = (session.endpointGeneration ?? 0) > 0;
    liveRanks.set(session.sessionId, attachable ? 2 : 1);
    if (attachable && host.terminalOnlySessions.has(session.sessionId)) {
      host.terminalOnlySessions.delete(session.sessionId);
      const cached = host.sessions.get(session.sessionId);
      if (cached) cached.attachment = "attachable";
      host.lastLiveFingerprint = undefined;
    }
    if (session.repo) liveWorkspaces.add(session.repo);
  });
  const brokerActivity = new Map(
    liveRows.map((row) => [row.sessionId, row.activityState ?? ""]),
  );
  const workspaces = [
    ...new Set([
      host.workspace,
      ...(host.sessionMetadata?.listWorkspaces() ?? []),
      ...liveWorkspaces,
    ]),
  ];
  const observedSessionIds = [...liveRanks.keys()].filter(
    (sessionId) =>
      !host.activePromptSessions.has(sessionId) &&
      (!host.liveRunningSessions.has(sessionId) ||
        host.pendingAsyncWorkSessions.has(sessionId)),
  );
  const watchedSessionIds = [...liveRanks.keys()].filter(
    (sessionId) => !host.activePromptSessions.has(sessionId),
  );
  await host.syncRunStateWatchers(watchedSessionIds);
  const runStates = await Promise.all(
    observedSessionIds
      .slice()
      .sort()
      .map(async (sessionId) => [
        sessionId,
        await host.discoveredRunState(sessionId),
      ]),
  );
  const ownStatuses = observedSessionIds
    .slice()
    .sort()
    .map((sessionId) => {
      const status = host.sessions.get(sessionId)?.status;
      return [
        sessionId,
        status === "failed" || status === "starting" ? status : "",
      ];
    })
    .filter(([, status]) => status !== "");
  const quietLatchedSessionIds = [
    ...new Set([...host.liveRunningSessions, ...host.workingPhaseSessions]),
  ]
    .filter((sessionId) => host.liveEvidenceQuiet(sessionId))
    .sort();
  const liveFingerprint = JSON.stringify([
    [...liveRanks.entries()].sort(),
    [...brokerActivity.entries()].sort(),
    workspaces.slice().sort(),
    runStates,
    ownStatuses,
    quietLatchedSessionIds,
  ]);
  if (
    host.lastDiscovered.length > 0 &&
    liveFingerprint === host.lastLiveFingerprint
  )
    return host.lastDiscovered.map((session) => ({ ...session }));
  host.lastLiveFingerprint = liveFingerprint;
  const rowsByWorkspace = new Map<string, SdkSessionRow[]>();
  for (const row of brokerRows) {
    if (!row.repo || !liveRanks.has(row.sessionId)) continue;
    const repo = path.resolve(row.repo);
    const rows = rowsByWorkspace.get(repo);
    if (rows) rows.push(row);
    else rowsByWorkspace.set(repo, [row]);
  }
  const pages = await Promise.all(
    workspaces.map(async (cwd) => {
      try {
        const sessions: SessionInfo[] = [];
        for (const row of rowsByWorkspace.get(path.resolve(cwd)) ?? []) {
          const filePath = await host.locateSharedTranscriptFile(
            row.sessionId,
          );
          let title: string | undefined;
          let updatedAt: string | undefined;
          if (filePath) {
            try {
              const summary = historySessionSummary(
                await transcriptHeadLines(filePath),
              );
              title = summary?.title;
              const info = await stat(filePath);
              updatedAt = new Date(info.mtimeMs).toISOString();
            } catch {
            }
          }
          sessions.push({
            sessionId: row.sessionId,
            cwd: row.repo,
            ...(title ? { title } : {}),
            ...(updatedAt ? { updatedAt } : {}),
          });
        }
        return sessions;
      } catch (error) {
        if (cwd === host.workspace) throw error;
        return [];
      }
    }),
  );
  const listed = [
    ...new Map(
      pages.flat().map((session) => [session.sessionId, session]),
    ).values(),
  ]
    .filter((session) => !host.sessionMetadata?.isHidden(session.sessionId))
    .filter((session) => !deadSessionIds.has(session.sessionId))
    .filter(({ sessionId }) =>
      host.attachedSessions.has(sessionId) ||
      host.terminalOnlySessions.has(sessionId) ||
      host.activePromptSessions.has(sessionId) ||
      host.sessions.get(sessionId)?.ownership === "gajae" ||
      host.sessionMetadata?.getOwnership(sessionId) === "gajae" ||
      host.sessionMetadata?.getWorkspace(sessionId) !== undefined)
    .sort(
      (left, right) =>
        (liveRanks.get(right.sessionId) ?? 0) -
          (liveRanks.get(left.sessionId) ?? 0) ||
        (Date.parse(right.updatedAt ?? "") || 0) -
          (Date.parse(left.updatedAt ?? "") || 0),
    );

  for (const info of listed) {
    const existing = host.sessions.get(info.sessionId);
    const persistedOwnership = host.sessionMetadata?.getOwnership(
      info.sessionId,
    );
    const ownership =
      persistedOwnership ??
      (existing?.ownership === "gajae"
        ? "gajae"
        : (liveRanks.get(info.sessionId) ?? 0) >= 2
          ? "available"
          : "external");
    const attachment = host.attachedSessions.has(info.sessionId)
      ? ("attached" as const)
      : host.terminalOnlySessions.has(info.sessionId)
        ? ("terminal-only" as const)
        : ("attachable" as const);
    const listedSession = sessionInfoToAgentSession(info);
    const statusRevision = host.currentRunRevision(info.sessionId);
    const transcriptStatus = await host.discoveredRunState(info.sessionId);
    const currentSession = host.sessions.get(info.sessionId) ?? existing;
    const brokerActive = brokerActivity.get(info.sessionId) === "active";
    const revisionChanged =
      statusRevision !== host.currentRunRevision(info.sessionId);
    const quietSettle = !brokerActive && host.settleQuietRunningRow(
      info.sessionId,
      transcriptStatus,
      currentSession,
    );
    const runningStatus =
      currentSession?.status === "failed" ||
      currentSession?.status === "starting"
        ? currentSession.status
        : ("running" as const);
    const runningEvidence =
      host.activePromptSessions.has(info.sessionId) ||
      (host.liveRunningSessions.has(info.sessionId) &&
        !host.liveEvidenceQuiet(info.sessionId)) ||
      (host.workingPhaseSessions.has(info.sessionId) &&
        !host.runtimeIdleSessions.has(info.sessionId) &&
        !host.liveEvidenceQuiet(info.sessionId)) ||
      transcriptStatus === "running";
    const discoveredStatus = quietSettle
      ? "idle"
      : host.locallyAbortedSessions.has(info.sessionId)
        ? "idle"
        : brokerActive
          ? runningStatus
          : revisionChanged && currentSession
            ? currentSession.status
            : runningEvidence
              ? runningStatus
              : currentSession?.status === "failed" ||
                  currentSession?.status === "starting"
                ? currentSession.status
                : (transcriptStatus ?? currentSession?.status ?? "idle");
    const parentId = await host.sessionParentId(info.sessionId);
    if (
      !revisionChanged &&
      currentSession &&
      currentSession.status !== discoveredStatus
    )
      host.advanceRunRevision(info.sessionId);
    const session = {
      ...currentSession,
      ...listedSession,
      status: discoveredStatus,
      runRevision: host.currentRunRevision(info.sessionId),
      phase: currentSession?.phase,
      mode: currentSession?.mode,
      model: currentSession?.model,
      modelDisplay: currentSession?.modelDisplay,
      thinking: currentSession?.thinking,
      usagePercent: currentSession?.usagePercent,
      usagePending: currentSession?.usagePending,
      ownership,
      attachment,
      unread:
        host.sessionMetadata?.getUnread(info.sessionId) ??
        currentSession?.unread ??
        false,
      worktree: host.sessionMetadata?.getWorktree(info.sessionId),
      workLink: host.sessionMetadata?.getWorkLink(info.sessionId),
      parentId: parentId ?? currentSession?.parentId,
    };
    session.title =
      host.sessionMetadata?.getAlias(session.id) ?? session.title;
    host.sessions.set(session.id, session);
    if (info.cwd) host.sessionCwds.set(session.id, info.cwd);
  }

  host.lastDiscovered = listed.map((info) => ({
    ...host.sessions.get(info.sessionId)!,
  }));
  return host.lastDiscovered.map((session) => ({ ...session }));
}

export async function liveRouteReachable(host: DiscoveryHost, row: SdkSessionRow): Promise<boolean> {
  const sessionId = row.sessionId;
  const attachable = (row.endpointGeneration ?? 0) > 0;
  if (
    host.attachedSessions.has(sessionId) ||
    host.activePromptSessions.has(sessionId) ||
    (attachable && !host.terminalOnlySessions.has(sessionId))
  )
    return true;
  const cached = host.routeProbes.get(sessionId);
  if (cached && Date.now() - cached.at < ATTACH_RETRY_INTERVAL_MS) return cached.reachable;
  let reachable = true;
  try {
    const cli = await host.requireCli();
    await cli.queryItems(sessionId, "session.metadata", {}, { repo: row.repo ?? host.workspace });
  } catch (error) {
    if (!isSessionUnreachable(error)) return true;
    reachable = false;
  }
  if (!host.disposed) host.routeProbes.set(sessionId, { at: Date.now(), reachable });
  return reachable;
}

export async function brokerSessions(host: DiscoveryHost, options?: {
  scope?: "repo" | "cwd" | "worktree" | "all";
  initialDiscovery?: boolean;
  reuseUnchangedIndex?: boolean;
}): Promise<SdkSessionRow[] | undefined> {
  try {
    const cli = await host.requireCli();
    if (options?.initialDiscovery && host.startupSessionRows !== undefined) {
      const rows = host.startupSessionRows;
      host.startupSessionRows = undefined;
      return rows;
    }
    if (
      (options?.initialDiscovery || options?.reuseUnchangedIndex) &&
      (await brokerIndexUnchanged(host))
    )
      return host.cachedBrokerRows!.map((row) => ({ ...row }));
    const before = options?.initialDiscovery
      ? await brokerIndexRevision()
      : undefined;
    const rows = await cli.listSessions({
      scope: options?.scope ?? "all",
    });
    if (options?.initialDiscovery)
      noteBrokerIndex(host, rows, before, await brokerIndexRevision());
    return rows;
  } catch {
    return undefined;
  }
}

export function invalidateBrokerIndexCache(host: DiscoveryHost): void {
  host.cachedBrokerRows = undefined;
  host.cachedBrokerRevision = undefined;
}

export async function brokerIndexRevision(): Promise<string | undefined> {
  try {
    const log = await stat(brokerSessionIndexPath());
    if (!log.isFile()) return undefined;
    const snapshot = await stat(brokerSessionSnapshotPath()).catch(
      () => undefined,
    );
    const snapshotRevision = snapshot?.isFile()
      ? statsRevision(snapshot)
      : "absent";
    return `${statsRevision(log)}|${snapshotRevision}`;
  } catch {
    return undefined;
  }
}

async function brokerIndexUnchanged(host: DiscoveryHost): Promise<boolean> {
  if (!host.cachedBrokerRevision || !host.cachedBrokerRows) return false;
  return (await brokerIndexRevision()) === host.cachedBrokerRevision;
}

export function noteBrokerIndex(
  host: DiscoveryHost,
  rows: readonly SdkSessionRow[],
  before: string | undefined,
  after: string | undefined,
): void {
  if (before && before === after) {
    host.cachedBrokerRevision = after;
    host.cachedBrokerRows = rows.map((row) => ({ ...row }));
    return;
  }
  invalidateBrokerIndexCache(host);
}

export async function sessionParentId(
  host: DiscoveryHost,
  sessionId: string,
): Promise<string | undefined> {
  const cached = host.sessionParents.get(sessionId);
  if (cached !== undefined) return cached ?? undefined;
  try {
    const filePath = await host.locateSharedTranscriptFile(sessionId);
    if (!filePath) return host.sessions.get(sessionId)?.parentId;
    const id = parentSessionOf(
      (await transcriptHeadLines(filePath))[0],
      sessionId,
    );
    host.sessionParents.set(sessionId, id ?? null);
    return id;
  } catch {
    return host.sessions.get(sessionId)?.parentId;
  }
}
