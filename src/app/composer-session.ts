import type { FileAttachment } from "../../shared/agent-contract";
import type { ImageAttachment, MessageInput } from "../backend/types";
import {
  appendPendingRequest,
  composerQueuePreview,
  liveTurnSubmissionMode,
  normalizeComposerText,
  releaseRequests,
} from "../composer-utils";
import type { LiveTurnSubmissionMode, PendingRequest } from "../composer-utils";
import { persistComposerQueue, restoreComposerQueue } from "./composer-queue-store";

export type ComposerDraft = {
  value: string;
  images: ImageAttachment[];
  files: FileAttachment[];
};

export type ComposerSnapshot = ComposerDraft & { pendingQueue: PendingRequest[] };

export const composerSnapshots = new Map<string, ComposerSnapshot>();

export type ComposerDraftRecovery = {
  revision: number;
  input: MessageInput;
  origin: "rejected-send" | "prefill";
};

let recoveryRevision = 0;
const draftRecoveries = new Map<string, ComposerDraftRecovery[]>();
const draftRecoveryListeners = new Map<string, Set<() => void>>();

export function publishComposerDraftRecovery(
  sessionId: string,
  input: MessageInput,
  origin: ComposerDraftRecovery["origin"] = "rejected-send",
): void {
  const entries = draftRecoveries.get(sessionId) ?? [];
  entries.push({ revision: ++recoveryRevision, input, origin });
  draftRecoveries.set(sessionId, entries.slice(-50));
  for (const listener of draftRecoveryListeners.get(sessionId) ?? []) listener();
}

export function prefillComposerDraft(
  sessionId: string,
  text: string,
  images: ImageAttachment[] = [],
): void {
  publishComposerDraftRecovery(sessionId, { text, images, files: [] }, "prefill");
}

export function composerDraftRecoveries(
  sessionId: string,
): readonly ComposerDraftRecovery[] {
  return draftRecoveries.get(sessionId) ?? [];
}

export function acknowledgeComposerDraftRecoveries(
  sessionId: string,
  throughRevision: number,
): void {
  const remaining = (draftRecoveries.get(sessionId) ?? []).filter(
    (entry) => entry.revision > throughRevision,
  );
  if (remaining.length > 0) draftRecoveries.set(sessionId, remaining);
  else draftRecoveries.delete(sessionId);
}

export function subscribeComposerDraftRecovery(
  sessionId: string,
  listener: () => void,
): () => void {
  const listeners = draftRecoveryListeners.get(sessionId) ?? new Set();
  listeners.add(listener);
  draftRecoveryListeners.set(sessionId, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) draftRecoveryListeners.delete(sessionId);
  };
}

export function mergeRecoveredDraft(
  current: ComposerDraft,
  recovered: readonly MessageInput[],
): ComposerDraft {
  let merged = current;
  for (const input of recovered)
    merged = {
      value: [input.text, merged.value].filter(Boolean).join("\n"),
      images: [...input.images, ...merged.images],
      files: [...input.files, ...merged.files],
    };
  return merged;
}

export function saveComposerSnapshot(
  snapshots: Map<string, ComposerSnapshot>,
  sessionId: string,
  snapshot: ComposerSnapshot,
): void {
  snapshots.set(sessionId, snapshot);
}

export const releasingQueues = new Set<string>();
const queueListeners = new Map<string, Set<() => void>>();
const queueReleaseRetryListeners = new Set<(sessionId: string) => void>();

export function subscribeComposerReleaseRetry(
  listener: (sessionId: string) => void,
): () => void {
  queueReleaseRetryListeners.add(listener);
  return () => queueReleaseRetryListeners.delete(listener);
}

export function requestQueueReleaseRetry(
  sessionId: string,
  pending: readonly PendingRequest[],
): void {
  const waiting = pending.filter((entry) => !entry.delivered && !entry.held);
  if (waiting.length === 0 || waiting[0]?.blocked) return;
  for (const listener of queueReleaseRetryListeners) listener(sessionId);
}

export function subscribeComposerQueue(
  sessionId: string,
  listener: () => void,
): () => void {
  const listeners = queueListeners.get(sessionId) ?? new Set();
  listeners.add(listener);
  queueListeners.set(sessionId, listeners);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) queueListeners.delete(sessionId);
  };
}

const EMPTY_QUEUE: PendingRequest[] = [];

export function composerQueue(sessionId: string): PendingRequest[] {
  const snapshot = composerSnapshots.get(sessionId);
  if (snapshot) return snapshot.pendingQueue;
  const restored = restoreComposerQueue(sessionId);
  if (!restored || restored.length === 0) return EMPTY_QUEUE;
  composerSnapshots.set(sessionId, { value: "", images: [], files: [], pendingQueue: restored });
  return restored;
}

export function saveComposerQueue(
  sessionId: string,
  pending: PendingRequest[],
): void {
  const snapshot = composerSnapshots.get(sessionId);
  saveComposerSnapshot(composerSnapshots, sessionId, {
    ...(snapshot ?? { value: "", images: [], files: [] }),
    pendingQueue: pending,
  });
  persistComposerQueue(sessionId, pending);
  for (const listener of queueListeners.get(sessionId) ?? []) listener();
}

export function parkComposerSession(
  previous: string,
  activeQueue: PendingRequest[],
  next: string,
): PendingRequest[] {
  saveComposerQueue(previous, activeQueue);
  return composerQueue(next);
}

export function withoutHold({ held: _held, ...entry }: PendingRequest): PendingRequest {
  return entry;
}

export function resumeComposerQueue(sessionId: string): void {
  const pending = composerQueue(sessionId);
  if (!pending.some((entry) => entry.held && !entry.blocked)) return;
  saveComposerQueue(sessionId, pending.map((entry) => entry.held && !entry.blocked ? withoutHold(entry) : entry));
}

const pendingStops = new Map<string, { held: Set<string>; open: number; stopped: boolean }>();

export async function cancelHoldingQueue(
  sessionId: string,
  cancel: () => Promise<void>,
): Promise<void> {
  const stop = pendingStops.get(sessionId) ?? { held: new Set<string>(), open: 0, stopped: false };
  pendingStops.set(sessionId, stop);
  stop.open += 1;
  const queued = composerQueue(sessionId);
  const holding = queued.filter((entry) => !entry.delivered && !entry.sending && !entry.held);
  if (holding.length > 0) {
    for (const entry of holding) stop.held.add(entry.id);
    saveComposerQueue(sessionId, queued.map((entry) =>
      holding.includes(entry) ? { ...entry, held: true } : entry,
    ));
  }
  try {
    await cancel();
    stop.stopped = true;
  } finally {
    stop.open -= 1;
    if (stop.open === 0) {
      pendingStops.delete(sessionId);
      if (!stop.stopped) restoreHeldRequests(sessionId, stop.held);
    }
  }
}

function restoreHeldRequests(sessionId: string, ids: ReadonlySet<string>): void {
  const pending = composerQueue(sessionId);
  if (!pending.some((entry) => entry.held && ids.has(entry.id))) return;
  const restored = pending.map((entry) => entry.held && ids.has(entry.id) ? withoutHold(entry) : entry);
  saveComposerQueue(sessionId, restored);
  requestQueueReleaseRetry(sessionId, restored);
}

export async function releaseQueuedSession(
  sessionId: string,
  send: (request: PendingRequest) => Promise<unknown>,
  canSend: () => boolean = () => true,
): Promise<void> {
  const queued = composerQueue(sessionId);
  if (queued.some((entry) => entry.delivered))
    saveComposerQueue(
      sessionId,
      queued.filter((entry) => !entry.delivered),
    );
  if (releasingQueues.has(sessionId) || composerQueue(sessionId).length === 0)
    return;
  releasingQueues.add(sessionId);
  try {
    await releaseRequests({
      canSend,
      read: () => composerQueue(sessionId),
      write: (pending) => saveComposerQueue(sessionId, pending),
      send: (request) => send(request),
    });
  } finally {
    releasingQueues.delete(sessionId);
  }
}

export function immediateSteerText(
  content: string,
  options: { running: boolean; runningSubmission: LiveTurnSubmissionMode; hasPending: boolean },
): string | undefined {
  if (!options.running) return undefined;
  if (liveTurnSubmissionMode(content, options.runningSubmission, options.hasPending) !== "steer")
    return undefined;
  return /^\/steer(?:\s|$)/u.test(content.trim()) ? content : `/steer ${content}`;
}

export function withoutIdleSteerPrefix(content: string, running: boolean): string {
  if (running) return content;
  return content.replace(/^\/steer(?:\s+|$)/u, "").trim();
}

export function heldComposerRequest(
  content: string,
  files: FileAttachment[],
  images: ImageAttachment[],
): PendingRequest {
  const preview = composerQueuePreview(content, files, images);
  const mode = liveTurnSubmissionMode(content, "queue", true) === "steer" ? "steer" : "followUp";
  return {
    id: `local-${crypto.randomUUID()}`,
    text: preview.text,
    mode,
    label: mode === "steer" ? "Steer" : "Queued",
    images,
    files,
  };
}

export function deliveredSteerRequest(
  content: string,
  files: FileAttachment[],
  images: ImageAttachment[],
): PendingRequest {
  const preview = composerQueuePreview(content, files, images);
  return {
    id: `local-${crypto.randomUUID()}`,
    text: preview.text,
    mode: "steer",
    label: "Steer",
    images,
    files,
    delivered: true,
  };
}

export function acknowledgeDeliveredSteer(
  sessionId: string,
  text: string,
): void {
  const wanted = normalizeComposerText(
    text.replace(/^\/(?:steer|queue)(?:\s+|$)/u, ""),
  );
  if (!wanted) return;
  const pending = composerQueue(sessionId);
  const index = pending.findIndex(
    (entry) => (entry.delivered || entry.sending) && normalizeComposerText(entry.text) === wanted,
  );
  if (index < 0) return;
  saveComposerQueue(sessionId, [
    ...pending.slice(0, index),
    ...pending.slice(index + 1),
  ]);
}

export function discardDeliveredSteer(sessionId: string, id: string): void {
  const pending = composerQueue(sessionId);
  if (!pending.some((entry) => entry.id === id && entry.delivered)) return;
  saveComposerQueue(sessionId, pending.filter((entry) => entry.id !== id));
}

export function submitComposerInput(
  sessionId: string,
  input: MessageInput,
  options: {
    running: boolean;
    runningSubmission: LiveTurnSubmissionMode;
    send: (input: MessageInput) => Promise<unknown>;
  },
): void {
  const pending = composerQueue(sessionId);
  const waiting = pending.filter((entry) => !entry.delivered && !entry.held);
  const steer = immediateSteerText(input.text, { ...options, hasPending: waiting.length > 0 });
  if (!steer && (options.running || waiting.length > 0)) {
    saveComposerQueue(
      sessionId,
      appendPendingRequest(pending, heldComposerRequest(input.text, input.files, input.images)),
    );
    return;
  }
  if (!steer) {
    void options.send(input).catch(() =>
      publishComposerDraftRecovery(sessionId, input),
    );
    return;
  }
  const receipt = deliveredSteerRequest(input.text, input.files, input.images);
  saveComposerQueue(sessionId, appendPendingRequest(pending, receipt));
  void options
    .send({ ...input, text: steer })
    .catch(() => {
      discardDeliveredSteer(sessionId, receipt.id);
      publishComposerDraftRecovery(sessionId, input);
    });
}

export function queueReleaseInFlight(sessionId: string): boolean {
  return releasingQueues.has(sessionId);
}

export function mergePreparedAttachments<T>(
  current: readonly T[],
  prepared: readonly T[],
  limit: number,
): T[] {
  return [...current, ...prepared].slice(0, limit);
}

export function storePreparedAttachments(
  drafts: Map<string, { value: string; images: ImageAttachment[]; files: FileAttachment[] }>,
  owner: string,
  kind: "images" | "files",
  prepared: ImageAttachment[] | FileAttachment[],
): void {
  const draft = drafts.get(owner) ?? { value: "", images: [], files: [] };
  if (kind === "images")
    draft.images = mergePreparedAttachments(draft.images, prepared as ImageAttachment[], 6);
  else draft.files = mergePreparedAttachments(draft.files, prepared as FileAttachment[], 5);
  drafts.set(owner, draft);
}

export function restoreRejectedDraft(
  currentOwner: string,
  drafts: Map<string, { value: string; images: ImageAttachment[]; files: FileAttachment[] }>,
  owner: string,
  input: MessageInput,
): { value: string; images: ImageAttachment[]; files: FileAttachment[] } | null {
  const failed = { value: input.text, images: input.images, files: input.files };
  if (currentOwner === owner) return failed;
  const parked = drafts.get(owner);
  drafts.set(
    owner,
    parked
      ? {
          value: [failed.value, parked.value].filter(Boolean).join("\n"),
          images: [...failed.images, ...parked.images],
          files: [...failed.files, ...parked.files],
        }
      : failed,
  );
  return null;
}

export function canReleaseQueue(
  mounted: boolean,
  draftOwner: string,
  owner: string,
): boolean {
  return mounted && draftOwner === owner;
}

