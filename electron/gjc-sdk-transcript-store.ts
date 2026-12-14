import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { type FSWatcher, type Stats, watch } from "node:fs";
import type { AgentEvent, AgentSession, NoticeActivity, PlanActivity, QuestionActivity, ToolActivity, TranscriptChange, TranscriptItem, TranscriptPage, TranscriptPageRequest } from "../shared/agent-contract.js";
import { transcriptDelivery } from "../shared/transcript-item-equal.js";
import { selectTranscriptPage, transcriptSyncWindow } from "../shared/transcript-page.js";
import { ImageDataUrlCache } from "./image-data-cache.js";
import {
  awaitingApproval,
  cloneTranscriptItem,
  compactionRecordCount,
  composeTranscriptRows,
  durableTurnEnded,
  durableTwinOf,
  isLiveOnlyRow,
  lastReportedModel,
  lifecycleUncertainError,
  LIVE_TOOL_STATUSES,
  missingSessionError,
  nowLabel,
  type PendingPermission,
  persistedModelState,
  persistedTurnState,
  precedingSharedRow,
  readableModelLabel,
  sameTranscriptItem,
  sharedTranscriptItems,
  TodoSnapshotState,
  TRANSCRIPT_RESCAN_WINDOW,
} from "./gjc-sdk-foundation.js";
import { statsRevision } from "./gjc-sdk-files.js";
import { projectTranscriptItemForDelivery } from "./transcript-body-preview.js";
import path from "node:path";

export interface TranscriptStoreHost {
  readonly activePromptSessions: Set<string>;
  readPersistedTranscript(
    sessionId: string,
  ): Promise<TranscriptItem[] | undefined>;
  installTranscript(
    sessionId: string,
    items: TranscriptItem[],
  ): TranscriptItem[];
  readonly terminalOnlySessions: Set<string>;
  readSharedTranscript(
    sessionId: string,
  ): Promise<TranscriptItem[]>;
  refreshTranscriptAttachment(sessionId: string): void;
  ensureAttached(
    sessionId: string,
    replay: boolean,
  ): Promise<void>;
  readonly sessions: Map<string, AgentSession>;
  readonly emitEvent: (event: AgentEvent) => void;
  removeLocalSession(sessionId: string, hide: boolean): void;
  readonly transcripts: Map<string, TranscriptItem[]>;
  getTranscript(sessionId: string): Promise<TranscriptItem[]>;
  readonly desktopTranscriptBaselines: Map<string, TranscriptItem[]>;
  readonly toolRowIndices: Map<string, Map<string, number>>;
  readonly dirtyTranscriptRows: Map<string, Set<string>>;
  currentRunRevision(sessionId: string): number;
  readonly transcriptEpoch: Map<string, number>;
  locateSharedTranscriptFile(
    sessionId: string,
  ): Promise<string | undefined>;
  querySessionItems(
    sessionId: string,
    query: string,
    input?: Record<string, unknown>,
    options?: { strict?: boolean },
  ): Promise<unknown[]>;
  readonly generation: number;
  watchSharedTranscript(sessionId: string, filePath: string): void;
  readTranscriptEnvelopes(
    filePath: string,
    info: Stats,
  ): Promise<Record<string, unknown>[]>;
  readonly compactionRecordWatermark: Map<string, number>;
  reconciledAsyncJobIds(
    sessionId: string,
    jobIds: readonly string[],
  ): Promise<string[]>;
  readonly asyncJobReconciliations: Map<string, { checkedAt: number; deadJobIds: Set<string>; checkedJobIds: Set<string>; querySucceeded: boolean; }>;
  readonly workingPhaseSessions: Set<string>;
  readonly compactionRecordBaseline: Map<string, number>;
  readonly compactingSessions: Set<string>;
  readonly compactionStartedAt: Map<string, number>;
  readonly runtimeIdleSessions: Set<string>;
  readonly liveRunningDigests: Map<string, number>;
  readonly liveRunningSessions: Set<string>;
  readonly liveEvidenceAt: Map<string, number>;
  readonly transcriptRunningSessions: Set<string>;
  readonly discoveredRunStates: Map<string, { size: number; status: AgentSession["status"]; runningJobIds?: string[] }>;
  patchSessionRuntime(
    sessionId: string,
    patch: Partial<
      Pick<
        AgentSession,
        | "phase"
        | "status"
        | "mode"
        | "model"
        | "modelDisplay"
        | "thinking"
        | "serviceTier"
        | "usagePercent"
        | "usagePending"
      >
    >,
  ): void;
  recordPendingAsyncWork(
    sessionId: string,
    jobIds: readonly string[],
  ): void;
  transcriptStartedNewWork(
    sessionId: string,
    size: number,
    transcriptRunning: boolean,
  ): boolean;
  updateSessionStatus(
    sessionId: string,
    status: AgentSession["status"],
    options?: { announce?: boolean },
  ): void;
  readonly locallyAbortedSessions: Set<string>;
  readonly sharedSessionFiles: Map<string, string>;
  readonly sharedSessionWatchers: Map<string, FSWatcher>;
  readonly disposed: boolean;
  readonly sharedSessionRefreshTimers: Map<string, ReturnType<typeof setTimeout>>;
  publishTranscriptSync(
    sessionId: string,
    previous: TranscriptItem[] | undefined,
    items: TranscriptItem[],
  ): void;
  refreshContextUsage(
    sessionId: string,
    options?: { force?: boolean },
  ): Promise<void>;
  republishRunState(sessionId: string): Promise<void>;
  readonly toolSnapshots: Map<string, Map<string, ToolActivity>>;
  readonly imageDataUrls: ImageDataUrlCache;
  readonly sessionPlans: Map<string, PlanActivity>;
  readonly sessionTodoSnapshots: Map<string, TodoSnapshotState>;
  readonly activeAssistantMessages: Map<string, string>;
  readonly activeThoughts: Map<string, string>;
  readonly sessionQuestions: Map<string, Map<string, QuestionActivity>>;
  readonly pendingPermissions: Map<string, PendingPermission>;
  watchedTranscripts: Set<string> | undefined;
  readonly detachTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly attachedSessions: Set<string>;
  scheduleDetach(sessionId: string): void;
}

export async function getTranscript(host: TranscriptStoreHost, sessionId: string): Promise<TranscriptItem[]> {
  if (host.activePromptSessions.has(sessionId)) {
    const persisted = await host.readPersistedTranscript(sessionId);
    if (persisted)
      return host.installTranscript(sessionId, persisted).map(cloneTranscriptItem);
  }
  const externallyDriven = !host.activePromptSessions.has(sessionId);
  if (host.terminalOnlySessions.has(sessionId) || externallyDriven) {
    try {
      const shared = await host.readSharedTranscript(sessionId);
      if (shared.length > 0) {
        const installed = host.installTranscript(sessionId, shared);
        host.refreshTranscriptAttachment(sessionId);
        return installed.map(cloneTranscriptItem);
      }
      if (host.terminalOnlySessions.has(sessionId))
        return [terminalOnlyNotice(sessionId)];
    } catch {
      if (host.terminalOnlySessions.has(sessionId))
        return [terminalOnlyNotice(sessionId)];
    }
  }
  try {
    await host.ensureAttached(sessionId, true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      /no current Router attachment|provider_lease_conflict/iu.test(message)
    ) {
      host.terminalOnlySessions.add(sessionId);
      const session = host.sessions.get(sessionId);
      if (session) {
        session.attachment = "terminal-only";
        session.ownership = "external";
        host.emitEvent({ type: "session.updated", session: { ...session } });
      }
      return [terminalOnlyNotice(sessionId)];
    }
    if (lifecycleUncertainError(error)) {
      const session = host.sessions.get(sessionId);
      if (session) {
        session.attachment = "recovering";
        session.status = "failed";
        host.emitEvent({ type: "session.updated", session: { ...session } });
      }
      return [lifecycleUncertainNotice(sessionId)];
    }
    if (!missingSessionError(error)) throw error;
    host.removeLocalSession(sessionId, true);
    return [];
  }
  return (host.transcripts.get(sessionId) ?? []).map(cloneTranscriptItem);
}

export async function getTranscriptPage(
  host: TranscriptStoreHost,
  sessionId: string,
  request?: TranscriptPageRequest,
): Promise<TranscriptPage> {
  const page = selectTranscriptPage(await host.getTranscript(sessionId), request);
  return {
    ...page,
    items: page.items.map(projectTranscriptItemForDelivery),
  };
}

export async function getTranscriptChanges(host: TranscriptStoreHost, sessionId: string): Promise<TranscriptChange> {
  const items = await host.getTranscript(sessionId);
  const previous = host.desktopTranscriptBaselines.get(sessionId);
  const next = transcriptSyncWindow(items, previous).map(
    projectTranscriptItemForDelivery,
  );
  const change = transcriptDelivery(previous, next);
  if (host.sessions.has(sessionId))
    host.desktopTranscriptBaselines.set(sessionId, next);
  else host.desktopTranscriptBaselines.delete(sessionId);
  return change;
}

export function reindexToolRows(
  host: TranscriptStoreHost,
  sessionId: string,
  items: readonly TranscriptItem[],
): void {
  const indices = new Map<string, number>();
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (item.kind === "tool") indices.set(item.id, index);
  }
  host.toolRowIndices.set(sessionId, indices);
}

export function markTranscriptRowDirty(host: TranscriptStoreHost, sessionId: string, rowId: string): void {
  let rows = host.dirtyTranscriptRows.get(sessionId);
  if (!rows) host.dirtyTranscriptRows.set(sessionId, (rows = new Set()));
  rows.add(rowId);
}

export function invalidateDesktopTranscript(host: TranscriptStoreHost, sessionId: string): void {
  host.dirtyTranscriptRows.delete(sessionId);
  host.desktopTranscriptBaselines.delete(sessionId);
  host.emitEvent({ type: "transcript.invalidated", sessionId });
}

export async function getTranscriptRevision(host: TranscriptStoreHost, sessionId: string): Promise<string | undefined> {
  const memory = `${host.currentRunRevision(sessionId)}:${host.transcriptEpoch.get(sessionId) ?? 0}`;
  const filePath = await host.locateSharedTranscriptFile(sessionId);
  if (!filePath) return `mem:${memory}`;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return `mem:${memory}`;
    return `${statsRevision(info)}:${memory}`;
  } catch {
    return `mem:${memory}`;
  }
}

export function noteTranscriptEpoch(host: TranscriptStoreHost, sessionId: string): void {
  host.transcriptEpoch.set(
    sessionId,
    (host.transcriptEpoch.get(sessionId) ?? 0) + 1,
  );
}

export async function readSharedTranscript(
  host: TranscriptStoreHost,
  sessionId: string,
): Promise<TranscriptItem[]> {
  const persisted = await host.readPersistedTranscript(sessionId);
  if (persisted) return persisted;
  const rows = await host.querySessionItems(
    sessionId,
    "transcript.list",
    {},
    { strict: true },
  );
  return sharedTranscriptItems(sessionId, rows);
}

export async function readPersistedTranscript(
  host: TranscriptStoreHost,
  sessionId: string,
): Promise<TranscriptItem[] | undefined> {
  const generation = host.generation;
  const revision = host.currentRunRevision(sessionId);
  const filePath = await host.locateSharedTranscriptFile(sessionId);
  if (!filePath) return undefined;
  host.watchSharedTranscript(sessionId, filePath);
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size > 64 * 1024 * 1024) return undefined;
    const envelopes = await host.readTranscriptEnvelopes(filePath, info);
    const rows = envelopes.flatMap((envelope) => {
      if (
        envelope.type === "compaction" ||
        envelope.type === "branch_summary" ||
        envelope.type === "custom_message"
      ) {
        return [
          {
            ...envelope,
            ts:
              typeof envelope.timestamp === "string"
                ? envelope.timestamp
                : envelope.ts,
          },
        ];
      }
      if (
        envelope.type !== "message" ||
        !envelope.message ||
        typeof envelope.message !== "object" ||
        Array.isArray(envelope.message)
      )
        return [];
      const message = envelope.message as Record<string, unknown>;
      return [
        {
          ...message,
          id: typeof envelope.id === "string" ? envelope.id : message.id,
          ts:
            typeof envelope.timestamp === "string"
              ? envelope.timestamp
              : message.timestamp,
        },
      ];
    });
    const compactionTimestamps = envelopes
      .filter((envelope) => envelope.type === "compaction")
      .map((envelope) =>
        typeof envelope.timestamp === "string"
          ? Date.parse(envelope.timestamp)
          : typeof envelope.ts === "string"
            ? Date.parse(envelope.ts)
            : NaN,
      )
      .filter((timestamp) => Number.isFinite(timestamp));
    const latestCompactionTimestamp =
      compactionTimestamps.length > 0
        ? Math.max(...compactionTimestamps)
        : undefined;
    if (
      latestCompactionTimestamp !== undefined &&
      generation === host.generation &&
      host.sessions.has(sessionId)
    ) {
      const previous = host.compactionRecordWatermark.get(sessionId);
      if (
        previous === undefined ||
        latestCompactionTimestamp > previous
      )
        host.compactionRecordWatermark.set(
          sessionId,
          latestCompactionTimestamp,
        );
    }
    const persistedTurn = persistedTurnState(envelopes);
    const pendingAsyncJobIds = await host.reconciledAsyncJobIds(
      sessionId,
      persistedTurn.pendingAsyncJobIds,
    );
    const jobsQuerySucceeded =
      host.asyncJobReconciliations.get(sessionId)?.querySucceeded === true;
    const unverifiedPendingMarkers =
      persistedTurn.pendingAsyncWorkOnly &&
      pendingAsyncJobIds.length > 0 &&
      !jobsQuerySucceeded;
    const pendingAsyncUnknown =
      unverifiedPendingMarkers &&
      !host.activePromptSessions.has(sessionId) &&
      !host.workingPhaseSessions.has(sessionId);
    const transcriptRunning = persistedTurn.pendingAsyncWorkOnly
      ? jobsQuerySucceeded && pendingAsyncJobIds.length > 0
      : persistedTurn.running;
    const baseline = host.compactionRecordBaseline.get(sessionId);
    const compactionCompleted =
      host.compactingSessions.has(sessionId) &&
      baseline !== undefined &&
      compactionRecordCount(envelopes) > baseline &&
      (host.compactionStartedAt.get(sessionId) === undefined ||
        (latestCompactionTimestamp !== undefined &&
          latestCompactionTimestamp >
            host.compactionStartedAt.get(sessionId)!)) &&
      !transcriptRunning &&
      !unverifiedPendingMarkers;
    const turnRunning =
      transcriptRunning ||
      host.activePromptSessions.has(sessionId) ||
      (host.workingPhaseSessions.has(sessionId) &&
        !host.runtimeIdleSessions.has(sessionId) &&
        !compactionCompleted);
    const seenSize = host.liveRunningDigests.get(sessionId);
    const transcriptAdvanced =
      seenSize !== undefined && info.size !== seenSize;
    const items = sharedTranscriptItems(sessionId, rows, { turnRunning });
    await resolveToolImages(host, items);
    const lifecycleCurrent =
      generation === host.generation &&
      revision === host.currentRunRevision(sessionId);
    if (lifecycleCurrent) {
      if (compactionCompleted) {
        host.compactingSessions.delete(sessionId);
        host.compactionRecordBaseline.delete(sessionId);
        host.compactionStartedAt.delete(sessionId);
        host.liveRunningSessions.delete(sessionId);
        host.liveRunningDigests.delete(sessionId);
        host.liveEvidenceAt.delete(sessionId);
        host.transcriptRunningSessions.delete(sessionId);
        host.discoveredRunStates.delete(sessionId);
        host.workingPhaseSessions.delete(sessionId);
        host.runtimeIdleSessions.delete(sessionId);
        host.patchSessionRuntime(sessionId, { phase: undefined });
      }
      host.recordPendingAsyncWork(sessionId, pendingAsyncJobIds);
    }
    const effectiveModel = persistedModelState(envelopes);
    if (
      effectiveModel.model ||
      effectiveModel.thinking ||
      Object.hasOwn(effectiveModel, "serviceTier")
    ) {
      host.patchSessionRuntime(sessionId, effectiveModel);
    }
    const startedNewWork =
      lifecycleCurrent &&
      host.transcriptStartedNewWork(sessionId, info.size, transcriptRunning);
    if (lifecycleCurrent && !host.activePromptSessions.has(sessionId)) {
      const status = turnRunning
          ? "running"
          : pendingAsyncUnknown
            ? "unknown"
            : "idle";
      const current = host.sessions.get(sessionId)?.status;
      if (status === "unknown") {
        if (current !== "unknown") host.updateSessionStatus(sessionId, "unknown");
      } else if (status === "idle") {
        if (
          (!host.compactingSessions.has(sessionId) || compactionCompleted) &&
          (transcriptAdvanced || !host.liveRunningSessions.has(sessionId))
        ) {
          host.liveRunningSessions.delete(sessionId);
          host.liveRunningDigests.delete(sessionId);
          host.liveEvidenceAt.delete(sessionId);
          host.transcriptRunningSessions.delete(sessionId);
          host.discoveredRunStates.delete(sessionId);
          host.workingPhaseSessions.delete(sessionId);
          host.runtimeIdleSessions.delete(sessionId);
          host.updateSessionStatus(sessionId, "idle");
        }
      } else if (
        current !== "idle" &&
        !host.locallyAbortedSessions.has(sessionId)
      ) {
        host.updateSessionStatus(sessionId, status);
      } else if (startedNewWork) {
        host.updateSessionStatus(sessionId, "running");
      }
    } else if (startedNewWork) {
      host.updateSessionStatus(sessionId, "running");
    }
    const model = lastReportedModel(rows);
    if (model && host.sessions.get(sessionId)?.modelDisplay !== model) {
      host.patchSessionRuntime(sessionId, {
        modelDisplay: readableModelLabel(model),
      });
    }
    return items;
  } catch {
    host.sharedSessionFiles.delete(sessionId);
    return undefined;
  }
}

export function watchSharedTranscript(host: TranscriptStoreHost, sessionId: string, filePath: string): void {
  if (host.sharedSessionWatchers.has(sessionId) || host.disposed) return;
  try {
    const fileName = path.basename(filePath);
    const watcher = watch(
      path.dirname(filePath),
      { persistent: false },
      (_event, changedFile) => {
        if (changedFile && changedFile.toString() !== fileName) return;
        const previous = host.sharedSessionRefreshTimers.get(sessionId);
        if (previous) clearTimeout(previous);
        host.sharedSessionRefreshTimers.set(
          sessionId,
          setTimeout(() => {
            host.sharedSessionRefreshTimers.delete(sessionId);
            if (host.disposed) return;
            if (host.sharedSessionWatchers.get(sessionId) !== watcher) return;
            const previousItems = host.transcripts.get(sessionId);
            void host.readPersistedTranscript(sessionId).then((items) => {
              if (!items || host.disposed) return;
              const installed = host.installTranscript(sessionId, items);
              host.publishTranscriptSync(sessionId, previousItems, installed);
              void host.refreshContextUsage(sessionId);
              if (host.terminalOnlySessions.has(sessionId))
                void host.republishRunState(sessionId);
            });
          }, 25),
        );
      },
    );
    watcher.on("error", () => {
      watcher.close();
      host.sharedSessionWatchers.delete(sessionId);
    });
    host.sharedSessionWatchers.set(sessionId, watcher);
  } catch {
  }
}

export function publishTranscriptSync(
  host: TranscriptStoreHost,
  sessionId: string,
  previous: TranscriptItem[] | undefined,
  items: TranscriptItem[],
): void {
  const invalidate = (): void => invalidateDesktopTranscript(host, sessionId);

  if (!previous || previous.length > items.length) {
    invalidate();
    return;
  }
  const dirtyRows = host.dirtyTranscriptRows.get(sessionId);
  const snapshots = host.toolSnapshots.get(sessionId);

  const present = new Set(items.map((item) => item.id));
  if (previous.some((item) => !present.has(item.id))) {
    invalidate();
    return;
  }

  const shared = Math.min(previous.length, items.length);
  const windowStart = Math.max(0, shared - TRANSCRIPT_RESCAN_WINDOW);
  const changedIndices: number[] = [];
  for (let index = 0; index < shared; index += 1) {
    const before = previous[index];
    const after = items[index];
    if (!before || !after) break;
    if (before.id !== after.id) {
      invalidate();
      return;
    }
    if (index < windowStart) {
      const mayChange =
        dirtyRows?.has(before.id) === true ||
        snapshots?.has(before.id) === true ||
        (before.kind === "tool" && LIVE_TOOL_STATUSES.has(before.status));
      if (!mayChange) continue;
    }
    if (!sameTranscriptItem(before, after)) changedIndices.push(index);
  }
  for (let index = shared; index < items.length; index += 1)
    changedIndices.push(index);
  if (changedIndices.length === 0) {
    host.dirtyTranscriptRows.delete(sessionId);
    return;
  }
  if (changedIndices.length > 16) {
    invalidate();
    return;
  }
  changedIndices.sort((left, right) => left - right);
  for (const index of changedIndices) {
    host.emitEvent({
      type: "transcript.appended",
      item: cloneTranscriptItem(items[index]!),
    });
  }
  host.dirtyTranscriptRows.delete(sessionId);
}

export async function resolveToolImages(host: TranscriptStoreHost, items: TranscriptItem[]): Promise<void> {
  const blobDirectory = path.join(
    path.resolve(
      process.env.GJC_CODING_AGENT_DIR ?? path.join(homedir(), ".gjc/agent"),
    ),
    "blobs",
  );
  const blobDataUrl = async (blobId: string, mimeType: string): Promise<string | undefined> => {
    const cached = host.imageDataUrls.get(blobId);
    if (cached) return cached;
    try {
      const file = path.join(blobDirectory, blobId);
      const info = await stat(file);
      if (!info.isFile() || info.size > 12 * 1024 * 1024) return undefined;
      const dataUrl = `data:${mimeType};base64,${(await readFile(file)).toString("base64")}`;
      host.imageDataUrls.set(blobId, dataUrl);
      return dataUrl;
    } catch {
      return undefined;
    }
  };
  await Promise.all(
    items.map(async (item) => {
      if (item.kind === "message" && item.images?.some((image) => image.data.startsWith("blob:"))) {
        const images = await Promise.all(
          item.images.map(async (image) => {
            const blob = /^blob:sha256:([0-9a-f]{64})$/u.exec(image.data);
            if (!blob) return image;
            const dataUrl = await blobDataUrl(blob[1]!, image.mimeType);
            return dataUrl ? { ...image, data: dataUrl.slice(dataUrl.indexOf(",") + 1) } : undefined;
          }),
        );
        const kept = images.filter((image): image is NonNullable<typeof image> => image !== undefined);
        if (kept.length > 0) item.images = kept;
        else delete item.images;
        return;
      }
      if (item.kind !== "tool" || !item.images) return;
      item.images = (
        await Promise.all(
          item.images.map(async (image) => {
            if (image.dataUrl || !image.blobId) return image;
            const dataUrl = await blobDataUrl(image.blobId, image.mimeType);
            return dataUrl ? { mimeType: image.mimeType, dataUrl } : undefined;
          }),
        )
      ).filter(
        (image): image is NonNullable<typeof image> => image !== undefined,
      );
      if (item.images.length === 0) delete item.images;
    }),
  );
}

export function installTranscript(
  host: TranscriptStoreHost,
  sessionId: string,
  items: TranscriptItem[],
): TranscriptItem[] {
  const snapshots = host.toolSnapshots.get(sessionId);
  if (snapshots) {
    items = items.map((item) => {
      const snapshot = snapshots.get(item.id);
      if (item.kind !== "tool" || !snapshot) return item;
      if (
        !LIVE_TOOL_STATUSES.has(item.status) &&
        !(item.status === "cancelled" && !item.output)
      ) {
        snapshots.delete(item.id);
        return item;
      }
      return { ...item, ...snapshot };
    });
    for (const snapshot of snapshots.values()) {
      if (!items.some((item) => item.id === snapshot.id))
        items.push({ ...snapshot });
    }
  }
  const previous = host.transcripts.get(sessionId) ?? [];
  const ids = new Set(items.map((item) => item.id));
  const appOwned = [
    host.sessionPlans.get(sessionId),
    host.sessionTodoSnapshots.get(sessionId)?.row,
  ];
  const retained: Array<{
    row: TranscriptItem;
    afterId: string | undefined;
  }> = [];
  for (let index = 0; index < previous.length; index += 1) {
    const row = previous[index]!;
    const isAppOwned =
      row.kind === "question" ||
      (row.kind === "notice" &&
        (row.id.startsWith("gjc-cancelled-") || row.id.startsWith("gjc-error-"))) ||
      appOwned.some(
        (view) => view !== undefined && view.id === row.id,
      );
    if (isAppOwned) {
      if (!ids.has(row.id))
        retained.push({
          row,
          afterId: precedingSharedRow(previous, index, ids)?.id,
        });
      continue;
    }
    const pendingUserEcho = row.kind === "message" && row.role === "user" && row.id.startsWith("local-prompt-");
    if (!isLiveOnlyRow(row) && !pendingUserEcho) continue;
    const twin = durableTwinOf(items, row);
    if (twin) {
      if (host.activeAssistantMessages.get(sessionId) === row.id)
        host.activeAssistantMessages.set(sessionId, twin.id);
      if (host.activeThoughts.get(sessionId) === row.id)
        host.activeThoughts.set(sessionId, twin.id);
      continue;
    }
    const anchor = precedingSharedRow(previous, index, ids);
    if (!pendingUserEcho && durableTurnEnded(items, anchor)) continue;
    retained.push({ row, afterId: anchor?.id });
  }
  const composed = composeTranscriptRows(items, retained);
  for (const question of host.sessionQuestions.get(sessionId)?.values() ?? []) {
    if (!composed.some((item) => item.id === question.id))
      composed.push(cloneTranscriptItem(question));
  }
  for (const [toolId, pending] of host.pendingPermissions) {
    if (pending.request.sessionId !== sessionId) continue;
    const index = composed.findIndex((item) => item.kind === "tool" && item.id === toolId);
    if (index >= 0) composed[index] = { ...(composed[index] as ToolActivity), ...awaitingApproval(pending) };
  }
  if (host.terminalOnlySessions.has(sessionId) && !composed.some((item) => item.id === `terminal-only-${sessionId}`))
    composed.push(terminalOnlyNotice(sessionId));
  host.transcripts.set(sessionId, composed);
  reindexToolRows(host, sessionId, composed);
  return composed;
}

export async function refreshTranscriptFromFile(host: TranscriptStoreHost, sessionId: string): Promise<void> {
  const previous = host.transcripts.get(sessionId);
  const items = await host.readPersistedTranscript(sessionId).catch(
    () => undefined,
  );
  if (!items || host.disposed) return;
  const installed = host.installTranscript(sessionId, items);
  host.publishTranscriptSync(sessionId, previous, installed);
}

export async function rememberLiveRunningTranscriptSize(
  host: TranscriptStoreHost,
  sessionId: string,
): Promise<void> {
  try {
    const filePath = await host.locateSharedTranscriptFile(sessionId);
    if (!filePath) return;
    const info = await stat(filePath);
    if (host.liveRunningSessions.has(sessionId))
      host.liveRunningDigests.set(sessionId, info.size);
  } catch {
  }
}

export async function persistedCompactionCount(
  host: TranscriptStoreHost,
  sessionId: string,
): Promise<number | undefined> {
  try {
    const filePath = await host.locateSharedTranscriptFile(sessionId);
    if (!filePath) return undefined;
    const info = await stat(filePath);
    return compactionRecordCount(
      await host.readTranscriptEnvelopes(filePath, info),
    );
  } catch {
    return undefined;
  }
}

export function watchTranscripts(host: TranscriptStoreHost, sessionIds: readonly string[]): void {
  const next = new Set(
    sessionIds.filter((sessionId): sessionId is string =>
      typeof sessionId === "string" && sessionId.length > 0,
    ),
  );
  host.watchedTranscripts = next;
  for (const [sessionId, timer] of host.detachTimers) {
    if (!next.has(sessionId)) continue;
    clearTimeout(timer);
    host.detachTimers.delete(sessionId);
  }
  for (const sessionId of host.attachedSessions) {
    if (next.has(sessionId)) continue;
    host.scheduleDetach(sessionId);
  }
}

export function terminalOnlyNotice(sessionId: string): NoticeActivity {
  return {
    id: `terminal-only-${sessionId}`,
    kind: "notice",
    sessionId,
    title: "기록 보기 전용 · 실행 연결 없음",
    content:
      "저장된 대화는 열었지만 실행 제어 연결은 복구되지 않았습니다. 기록 조회는 계속 사용할 수 있습니다. 이어서 작업하려면 해당 CLI에서 세션을 다시 열거나 앱의 세션 이어서 진행을 다시 시도하세요. 앱은 기존 CLI를 종료하거나 새 세션으로 대체하지 않습니다.",
    tone: "neutral",
    createdAt: nowLabel(),
  };
}

export function lifecycleUncertainNotice(sessionId: string): NoticeActivity {
  return {
    id: `lifecycle-uncertain-${sessionId}`,
    kind: "notice",
    sessionId,
    title: "저장된 세션을 검증할 수 없습니다",
    content:
      "네트워크 연결 문제가 아니라 GJC의 로컬 lifecycle 기록이 저장 결과와 일치하지 않는 상태입니다. GJC를 재시작한 뒤 다시 열어 보세요. 계속 발생하면 이 세션은 GJC reconciliation이 필요합니다.",
    tone: "warning",
    createdAt: nowLabel(),
  };
}

export function appendTranscript(host: TranscriptStoreHost, item: TranscriptItem): void {
  const items = host.transcripts.get(item.sessionId) ?? [];
  items.push(item);
  host.transcripts.set(item.sessionId, items);
  if (item.kind === "tool") {
    let indices = host.toolRowIndices.get(item.sessionId);
    if (!indices) {
      indices = new Map();
      host.toolRowIndices.set(item.sessionId, indices);
    }
    indices.set(item.id, items.length - 1);
  }
  noteTranscriptEpoch(host, item.sessionId);
  host.emitEvent({
    type: "transcript.appended",
    item: cloneTranscriptItem(item),
  });
}

export function finalizeAssistantMessage(host: TranscriptStoreHost, sessionId: string): void {
  const messageId = host.activeAssistantMessages.get(sessionId);
  if (!messageId) return;
  const items = host.transcripts.get(sessionId) ?? [];
  const message = items.find((item) => item.id === messageId);
  if (message?.kind === "message") {
    message.streaming = false;
    noteTranscriptEpoch(host, sessionId);
    host.emitEvent({
      type: "message.delta",
      sessionId,
      messageId,
      delta: "",
      streaming: false,
    });
  }
  host.activeAssistantMessages.delete(sessionId);
}

export function finalizeAllMessages(host: TranscriptStoreHost, sessionId: string): void {
  const items = host.transcripts.get(sessionId) ?? [];
  let changed = false;
  for (const item of items) {
    if (item.kind !== "message" || !item.streaming) continue;
    item.streaming = false;
    changed = true;
    host.emitEvent({
      type: "message.delta",
      sessionId,
      messageId: item.id,
      delta: "",
      streaming: false,
    });
  }
  if (changed) noteTranscriptEpoch(host, sessionId);
  host.activeAssistantMessages.delete(sessionId);
}
