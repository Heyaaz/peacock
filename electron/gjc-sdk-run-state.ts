import { stat } from "node:fs/promises";
import { type FSWatcher, watch } from "node:fs";
import type { AgentEvent, AgentSession } from "../shared/agent-contract.js";
import type { SessionMetadataStore } from "./session-metadata-store.js";
import {
  LIVE_EVIDENCE_GRACE_MS,
  PENDING_ASYNC_RECONCILE_INTERVAL_MS,
  markUpdated,
  persistedTurnState,
  readableSessionTitle,
  readTranscriptTail,
} from "./gjc-sdk-foundation.js";
import path from "node:path";

export interface RunStateHost {
  locateSharedTranscriptFile(
    sessionId: string,
  ): Promise<string | undefined>;
  readonly discoveredRunStates: Map<string, { size: number; status: AgentSession["status"]; runningJobIds?: string[] }>;
  readonly pendingAsyncWorkSessions: Map<string, string[]>;
  readonly asyncJobReconciliations: Map<string, { checkedAt: number; deadJobIds: Set<string>; checkedJobIds: Set<string>; querySucceeded: boolean; }>;
  readonly sessions: Map<string, AgentSession>;
  readonly liveRunningSessions: Set<string>;
  readonly transcriptRunningSessions: Set<string>;
  readonly locallyAbortedSessions: Set<string>;
  currentRunRevision(sessionId: string): number;
  readonly idleTranscriptBaselines: Map<string, { revision: number; size: number }>;
  readonly workingPhaseSessions: Set<string>;
  readonly runtimeIdleSessions: Set<string>;
  readonly liveEvidenceAt: Map<string, number>;
  readonly liveRunningDigests: Map<string, number>;
  readonly compactingSessions: Set<string>;
  readonly compactionRecordBaseline: Map<string, number>;
  readonly compactionStartedAt: Map<string, number>;
  readonly activePromptSessions: Set<string>;
  advanceRunRevision(sessionId: string): number;
  readonly emitEvent: (event: AgentEvent) => void;
  querySessionItems(
    sessionId: string,
    query: string,
    input?: Record<string, unknown>,
    options?: { strict?: boolean },
  ): Promise<unknown[]>;
  readonly disposed: boolean;
  readonly runStateWatchers: Map<string, FSWatcher>;
  readonly runStateTimers: Map<string, NodeJS.Timeout>;
  readonly sharedSessionWatchers: Map<string, FSWatcher>;
  readonly generation: number;
  lastDiscovered: AgentSession[];
  readonly runRevisions: Map<string, number>;
  readonly cancellingSessions: Set<string>;
  readonly completionDeferredSessions: Set<string>;
  readonly sessionMetadata?: SessionMetadataStore;
  hasAnswerableQuestion(sessionId: string): boolean;
}

export async function discoveredRunState(
  host: RunStateHost,
  sessionId: string,
): Promise<AgentSession["status"] | undefined> {
  try {
    const filePath = await host.locateSharedTranscriptFile(sessionId);
    if (!filePath) return undefined;
    const info = await stat(filePath);
    if (!info.isFile() || info.size > 64 * 1024 * 1024) return undefined;
    const cached = host.discoveredRunStates.get(sessionId);
    if (cached && cached.size === info.size) {
      const markers = cached.runningJobIds ?? [];
      const latched = host.pendingAsyncWorkSessions.get(sessionId) ?? [];
      if (markers.length === 0 && latched.length === 0)
        return effectiveTranscriptRunState(host, sessionId, cached.status);
      const surviving = await reconcilePendingAsyncWork(host,
        sessionId,
        markers,
        latched,
      );
      const querySucceeded =
        host.asyncJobReconciliations.get(sessionId)?.querySucceeded === true;
      const rowsRunning = markers.length === 0 && cached.status === "running";
      const status = rowsRunning
        ? ("running" as const)
        : surviving.length > 0
          ? querySucceeded
            ? ("running" as const)
            : ("unknown" as const)
          : markers.length > 0
            ? ("idle" as const)
            : cached.status === "unknown"
              ? "idle"
              : cached.status;
      host.discoveredRunStates.set(sessionId, {
        size: info.size,
        status,
        ...(rowsRunning || surviving.length === 0
          ? {}
          : { runningJobIds: surviving }),
      });
      return effectiveTranscriptRunState(host, sessionId, status);
    }
    const envelopes = await readTranscriptTail(
      filePath,
      info.size,
      host.sessions.get(sessionId)?.status === "running" ||
        host.liveRunningSessions.has(sessionId),
    );
    if (!envelopes) return undefined;
    const turn = persistedTurnState(envelopes);
    const latched = host.pendingAsyncWorkSessions.get(sessionId) ?? [];
    let runningJobIds: string[] | undefined;
    let running = turn.running;
    if (turn.pendingAsyncWorkOnly) {
      runningJobIds = await reconcilePendingAsyncWork(host,
        sessionId,
        turn.pendingAsyncJobIds,
        latched,
      );
      running = host.asyncJobReconciliations.get(sessionId)?.querySucceeded === true &&
        runningJobIds.length > 0;
    } else if (!running && latched.length > 0) {
      const surviving = await reconcilePendingAsyncWork(host,
        sessionId,
        [],
        latched,
      );
      running = host.asyncJobReconciliations.get(sessionId)?.querySucceeded === true &&
        surviving.length > 0;
      if (running) runningJobIds = surviving;
    }
    const uncertainPendingJobs =
      !running &&
      (host.pendingAsyncWorkSessions.get(sessionId)?.length ?? 0) > 0 &&
      host.asyncJobReconciliations.get(sessionId)?.querySucceeded === false;
    const status = running
      ? ("running" as const)
      : uncertainPendingJobs
        ? ("unknown" as const)
        : ("idle" as const);
    if (status === "running") host.transcriptRunningSessions.add(sessionId);
    else host.transcriptRunningSessions.delete(sessionId);
    host.discoveredRunStates.set(sessionId, {
      size: info.size,
      status,
      ...(runningJobIds ? { runningJobIds } : {}),
    });
    return effectiveTranscriptRunState(host, sessionId, status);
  } catch {
    return undefined;
  }
}

export function transcriptStartedNewWork(
  host: RunStateHost,
  sessionId: string,
  size: number,
  transcriptRunning: boolean,
): boolean {
  if (host.sessions.get(sessionId)?.status !== "idle") return false;
  if (host.locallyAbortedSessions.has(sessionId)) return false;
  const revision = host.currentRunRevision(sessionId);
  const baseline = host.idleTranscriptBaselines.get(sessionId);
  if (!baseline || baseline.revision !== revision) {
    host.idleTranscriptBaselines.set(sessionId, { revision, size });
    return false;
  }
  return transcriptRunning && size > baseline.size;
}

function effectiveTranscriptRunState(
  host: RunStateHost,
  sessionId: string,
  status: AgentSession["status"],
): AgentSession["status"] {
  if (
    (status === "idle" || status === "unknown") &&
    ((host.workingPhaseSessions.has(sessionId) &&
      !host.runtimeIdleSessions.has(sessionId) &&
      !liveEvidenceQuiet(host, sessionId)))
  )
    return "running";
  if (
    status === "idle" &&
    host.pendingAsyncWorkSessions.has(sessionId)
  ) {
    return host.asyncJobReconciliations.get(sessionId)?.querySucceeded === false
      ? "unknown"
      : "running";
  }
  return status;
}

export function recordLiveEvidence(host: RunStateHost, sessionId: string): void {
  host.liveEvidenceAt.set(sessionId, Date.now());
}

export function liveEvidenceQuiet(host: RunStateHost, sessionId: string): boolean {
  const lastReportedAt = host.liveEvidenceAt.get(sessionId);
  return (
    lastReportedAt === undefined ||
    Date.now() - lastReportedAt > LIVE_EVIDENCE_GRACE_MS
  );
}

export function clearRunningLatches(host: RunStateHost, sessionId: string): void {
  host.liveRunningSessions.delete(sessionId);
  host.liveRunningDigests.delete(sessionId);
  host.liveEvidenceAt.delete(sessionId);
  host.transcriptRunningSessions.delete(sessionId);
  host.workingPhaseSessions.delete(sessionId);
  host.runtimeIdleSessions.delete(sessionId);
  host.discoveredRunStates.delete(sessionId);
  host.compactingSessions.delete(sessionId);
  host.compactionRecordBaseline.delete(sessionId);
  host.compactionStartedAt.delete(sessionId);
}

export function settleQuietRunningRow(
  host: RunStateHost,
  sessionId: string,
  transcriptStatus: AgentSession["status"] | undefined,
  currentSession: AgentSession | undefined,
): boolean {
  if (transcriptStatus !== "idle") return false;
  if (currentSession?.status !== "running") return false;
  if (host.activePromptSessions.has(sessionId)) return false;
  if (host.compactingSessions.has(sessionId)) return false;
  if (!liveEvidenceQuiet(host, sessionId)) return false;
  clearRunningLatches(host, sessionId);
  host.advanceRunRevision(sessionId);
  currentSession.status = "idle";
  host.emitEvent({ type: "session.updated", session: { ...currentSession } });
  return true;
}

async function reconcilePendingAsyncWork(
  host: RunStateHost,
  sessionId: string,
  observed: readonly string[],
  inherited: readonly string[],
): Promise<string[]> {
  const candidates = new Set(observed);
  for (const jobId of inherited) candidates.add(jobId);
  const surviving = await reconciledAsyncJobIds(host, sessionId, [...candidates]);
  recordPendingAsyncWork(host, sessionId, surviving);
  return surviving;
}

export function recordPendingAsyncWork(
  host: RunStateHost,
  sessionId: string,
  jobIds: readonly string[],
): void {
  if (jobIds.length > 0) host.pendingAsyncWorkSessions.set(sessionId, [...jobIds]);
  else host.pendingAsyncWorkSessions.delete(sessionId);
}

function unreconciledAsyncJobIds(
  host: RunStateHost,
  sessionId: string,
  jobIds: readonly string[],
): string[] {
  const dead = host.asyncJobReconciliations.get(sessionId)?.deadJobIds;
  if (!dead || dead.size === 0) return [...jobIds];
  return jobIds.filter((jobId) => !dead.has(jobId));
}

export async function reconciledAsyncJobIds(
  host: RunStateHost,
  sessionId: string,
  jobIds: readonly string[],
): Promise<string[]> {
  const pending = unreconciledAsyncJobIds(host, sessionId, jobIds);
  if (pending.length === 0) return pending;
  const record = host.asyncJobReconciliations.get(sessionId);
  const asked = record?.checkedJobIds;
  const now = Date.now();
  if (
    record &&
    pending.every((jobId) => asked?.has(jobId)) &&
    now - record.checkedAt < PENDING_ASYNC_RECONCILE_INTERVAL_MS
  )
    return pending;
  const dead = record?.deadJobIds ?? new Set<string>();
  const live = await runningAsyncJobIds(host, sessionId);
  host.asyncJobReconciliations.set(sessionId, {
    checkedAt: now,
    deadJobIds: dead,
    checkedJobIds: new Set([...(asked ?? []), ...pending]),
    querySucceeded: live !== undefined,
  });
  if (!live) return pending;
  for (const jobId of pending) if (!live.has(jobId)) dead.add(jobId);
  return pending.filter((jobId) => live.has(jobId));
}

async function runningAsyncJobIds(
  host: RunStateHost,
  sessionId: string,
): Promise<Set<string> | undefined> {
  let rows: unknown[];
  try {
    rows = await host.querySessionItems(sessionId, "runtime.jobs.list", {}, {
      strict: true,
    });
  } catch {
    return undefined;
  }
  let answered = false;
  const running = new Set<string>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const entries = (row as Record<string, unknown>).running;
    if (!Array.isArray(entries)) continue;
    answered = true;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const job = entry as Record<string, unknown>;
      if (typeof job.id !== "string") continue;
      if (job.status === undefined || job.status === "running")
        running.add(job.id);
    }
  }
  return answered ? running : undefined;
}

export async function syncRunStateWatchers(host: RunStateHost, sessionIds: readonly string[]): Promise<void> {
  if (host.disposed) return;
  const wanted = new Set(sessionIds);
  for (const [sessionId, watcher] of host.runStateWatchers) {
    if (wanted.has(sessionId)) continue;
    watcher.close();
    host.runStateWatchers.delete(sessionId);
    const timer = host.runStateTimers.get(sessionId);
    if (timer) clearTimeout(timer);
    host.runStateTimers.delete(sessionId);
  }
  for (const sessionId of wanted) {
    if (host.runStateWatchers.has(sessionId)) continue;
    if (host.sharedSessionWatchers.has(sessionId)) continue;
    const filePath = await host.locateSharedTranscriptFile(sessionId);
    if (!filePath) continue;
    try {
      const fileName = path.basename(filePath);
      const watcher = watch(
        path.dirname(filePath),
        { persistent: false },
        (_event, changedFile) => {
          if (changedFile && changedFile.toString() !== fileName) return;
          const previous = host.runStateTimers.get(sessionId);
          if (previous) clearTimeout(previous);
          host.runStateTimers.set(
            sessionId,
            setTimeout(() => {
              host.runStateTimers.delete(sessionId);
              void republishRunState(host, sessionId);
            }, 150),
          );
        },
      );
      watcher.on("error", () => {
        watcher.close();
        host.runStateWatchers.delete(sessionId);
      });
      host.runStateWatchers.set(sessionId, watcher);
    } catch {
    }
  }
}

export async function republishRunState(host: RunStateHost, sessionId: string): Promise<void> {
  if (host.disposed) return;
  if (host.activePromptSessions.has(sessionId)) return;
  const generation = host.generation;
  const revision = host.currentRunRevision(sessionId);
  if (host.liveRunningSessions.has(sessionId)) {
    const seenSize = host.liveRunningDigests.get(sessionId);
    if (seenSize !== undefined) {
      const filePath = await host.locateSharedTranscriptFile(sessionId);
      if (!filePath) return;
      try {
        if (
          (await stat(filePath)).size === seenSize &&
          !host.pendingAsyncWorkSessions.has(sessionId)
        )
          return;
      } catch {
        return;
      }
    }
  }
  const status = await discoveredRunState(host, sessionId);
  if (
    generation !== host.generation ||
    revision !== host.currentRunRevision(sessionId)
  )
    return;
  if (!status) return;
  if (status === "idle") {
    host.liveRunningSessions.delete(sessionId);
    host.liveRunningDigests.delete(sessionId);
    host.liveEvidenceAt.delete(sessionId);
    host.transcriptRunningSessions.delete(sessionId);
    host.workingPhaseSessions.delete(sessionId);
    host.runtimeIdleSessions.delete(sessionId);
  }
  const session = host.sessions.get(sessionId);
  if (!session || session.status === status) return;
  if (session.status === "failed" || session.status === "starting") return;
  host.advanceRunRevision(sessionId);
  session.status = status;
  host.lastDiscovered = host.lastDiscovered.map((row) =>
    row.id === sessionId
      ? { ...row, status, runRevision: session.runRevision }
      : row,
  );
  host.emitEvent({ type: "session.updated", session: { ...session } });
}

export function currentRunRevision(host: RunStateHost, sessionId: string): number {
  return (
    host.runRevisions.get(sessionId) ??
    host.sessions.get(sessionId)?.runRevision ??
    0
  );
}

export function advanceRunRevision(host: RunStateHost, sessionId: string): number {
  const revision = currentRunRevision(host, sessionId) + 1;
  host.runRevisions.set(sessionId, revision);
  const session = host.sessions.get(sessionId);
  if (session) session.runRevision = revision;
  return revision;
}

export function updateSessionStatus(
  host: RunStateHost,
  sessionId: string,
  status: AgentSession["status"],
  options?: { announce?: boolean },
): void {
  const session = host.sessions.get(sessionId);
  if (status === "running" && host.locallyAbortedSessions.has(sessionId))
    return;
  if (status === "running") recordLiveEvidence(host, sessionId);
  if (
    host.hasAnswerableQuestion(sessionId) &&
    !host.cancellingSessions.has(sessionId) &&
    !host.locallyAbortedSessions.has(sessionId) &&
    status !== "failed" &&
    (status === "running" || status === "idle")
  )
    status = "waiting";
  const previous = session?.status ?? "running";
  const owesCompletion =
    previous === "running" ||
    (previous === "unknown" &&
      host.completionDeferredSessions.has(sessionId));
  if (status === "unknown" && previous === "running")
    host.completionDeferredSessions.add(sessionId);
  else if (status !== "unknown")
    host.completionDeferredSessions.delete(sessionId);
  const finishedTurn =
    options?.announce !== false &&
    status === "idle" &&
    owesCompletion &&
    !host.cancellingSessions.has(sessionId) &&
    !host.locallyAbortedSessions.has(sessionId);
  if (session) {
    if (session.status !== status) advanceRunRevision(host, sessionId);
    session.status = status;
    markUpdated(session);
    host.emitEvent({ type: "session.updated", session: { ...session } });
  }
  if (finishedTurn) emitActivity(host, sessionId, "completed");
}

export function emitActivity(
  host: RunStateHost,
  sessionId: string,
  category: Extract<AgentEvent, { type: "session.activity" }>["category"],
): void {
  const session = host.sessions.get(sessionId);
  if (session) {
    session.unread = true;
    host.sessionMetadata?.setUnread(sessionId, true);
  }
  host.emitEvent({
    type: "session.activity",
    sessionId,
    title: session?.title ?? readableSessionTitle(sessionId, undefined),
    unread: true,
    category,
  });
}
