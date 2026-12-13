/**
 * The held composer queue, kept per session so a reload or a restart does not lose
 * work the user queued while a turn was running.
 *
 * The idea (a queue kept per conversation, with the attachments that cannot be
 * kept named for re-attaching) follows OpenBot (MIT, CopilotKit/openbot):
 * app/src/components/channels/composer/queue-store.ts and saved-draft.ts. The
 * code is written for this app; see THIRD_PARTY_NOTICES.md.
 *
 * Only text and self-contained image data are kept. A file lease belongs to the
 * app process that issued it, so a restored queue names the file and blocks the
 * entry until the person attaches it again instead of silently sending without it.
 */

import type { ImageAttachment } from "../../shared/agent-contract";
import type { PendingRequest } from "../composer-utils";

export const COMPOSER_QUEUE_KEY_PREFIX = "peacock.composer.queue.";
/** Characters of one queue's JSON. Images are dropped past it; text always stays. */
export const COMPOSER_QUEUE_MAX_CHARS = 1_000_000;

type QueueStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function browserStorage(): QueueStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function composerQueueStorageKey(sessionId: string): string {
  return `${COMPOSER_QUEUE_KEY_PREFIX}${encodeURIComponent(sessionId)}`;
}

function parseImage(value: unknown): ImageAttachment | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const image = value as Record<string, unknown>;
  if (
    typeof image.id !== "string" ||
    typeof image.name !== "string" ||
    typeof image.mimeType !== "string" ||
    typeof image.data !== "string" ||
    image.data.length === 0
  )
    return undefined;
  return {
    id: image.id,
    name: image.name,
    mimeType: image.mimeType,
    data: image.data,
    ...(typeof image.token === "string" ? { token: image.token } : {}),
  };
}

function parseEntry(value: unknown): PendingRequest | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  if (
    typeof entry.id !== "string" ||
    typeof entry.text !== "string" ||
    entry.text.trim().length === 0 ||
    (entry.mode !== "steer" && entry.mode !== "followUp") ||
    typeof entry.label !== "string"
  )
    return undefined;
  const images = Array.isArray(entry.images)
    ? entry.images.map(parseImage).filter((image): image is ImageAttachment => image !== undefined)
    : [];
  const missingAttachments = Array.isArray(entry.missingAttachments)
    ? entry.missingAttachments.filter((name): name is string => typeof name === "string" && name.length > 0)
    : [];
  const blocked = entry.blocked === true || missingAttachments.length > 0;
  return {
    id: entry.id,
    text: entry.text,
    mode: entry.mode,
    label: entry.label,
    images,
    files: [],
    ...(blocked ? { blocked: true } : {}),
    ...(missingAttachments.length > 0 ? { missingAttachments } : {}),
  };
}

function unique(names: Iterable<string>): string[] {
  return [...new Set(names)];
}

function storableEntries(pending: readonly PendingRequest[], includeImages: boolean, now: number): string {
  const entries = pending.map((entry) => {
    const missing = [...(entry.missingAttachments ?? [])];
    for (const file of entry.files) missing.push(file.name);
    const images = includeImages ? entry.images.filter((image) => image.data.length > 0) : [];
    if (!includeImages) for (const image of entry.images) missing.push(image.name);
    const blocked = entry.blocked === true || entry.sending === true || missing.length > 0;
    return {
      id: entry.id,
      text: entry.text,
      mode: entry.mode,
      label: entry.label,
      ...(blocked ? { blocked: true } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(missing.length > 0 ? { missingAttachments: unique(missing) } : {}),
    };
  });
  return JSON.stringify({ version: 1, savedAt: now, entries });
}

/**
 * Writes the queue, or removes it when nothing is held. Delivered receipts are
 * not work to restore; a request that was in flight is stored as blocked, since
 * its outcome cannot be known after a reload.
 */
export function persistComposerQueue(
  sessionId: string,
  pending: readonly PendingRequest[],
  storage: QueueStorage | null = browserStorage(),
  now: number = Date.now(),
): void {
  if (!storage) return;
  const key = composerQueueStorageKey(sessionId);
  const held = pending.filter((entry) => !entry.delivered);
  if (held.length === 0) {
    try {
      storage.removeItem(key);
    } catch {
      // A storage that cannot be written leaves nothing to remove.
    }
    return;
  }
  const full = storableEntries(held, true, now);
  const payload = full.length <= COMPOSER_QUEUE_MAX_CHARS ? full : storableEntries(held, false, now);
  try {
    storage.setItem(key, payload);
  } catch {
    // Quota is shared with drafts and pairing data. Keep the text if the images
    // are what made it too large; if even that fails, do not leave a stale queue.
    try {
      storage.setItem(key, storableEntries(held, false, now));
    } catch {
      try {
        storage.removeItem(key);
      } catch {
        // Nothing more can be done with this storage.
      }
    }
  }
}

/** The queue a previous page left, or undefined when there is none. */
export function restoreComposerQueue(
  sessionId: string,
  storage: QueueStorage | null = browserStorage(),
): PendingRequest[] | undefined {
  if (!storage) return undefined;
  const key = composerQueueStorageKey(sessionId);
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return undefined;
  }
  if (raw === null) return undefined;
  try {
    const stored = JSON.parse(raw) as { version?: unknown; entries?: unknown };
    if (stored.version !== 1 || !Array.isArray(stored.entries)) throw new Error("unknown queue");
    const entries = stored.entries
      .map(parseEntry)
      .filter((entry): entry is PendingRequest => entry !== undefined);
    if (entries.length === 0) {
      storage.removeItem(key);
      return undefined;
    }
    return entries;
  } catch {
    try {
      storage.removeItem(key);
    } catch {
      // A storage that cannot be written leaves nothing to remove.
    }
    return undefined;
  }
}

