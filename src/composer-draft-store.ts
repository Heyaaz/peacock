/**
 * Unsent drafts kept in the window's storage, one per session, so a reload or a restart brings the
 * words back. The composer's own copy (`composerSnapshots`) lives in memory and is gone with the page.
 *
 * What is kept is the typed text, the long pastes held beside it, and the names of the attachments.
 * An attachment itself is a lease the host issued for a file it alone knows the path of, and the
 * leases do not outlive the app, so only what the renderer can ask for again is brought back (see
 * `useStoredDraft`); the rest is named so the person can attach it again.
 *
 * A draft is forgotten 30 days after it was last changed, and when its message is sent.
 *
 * The idea (a draft per conversation, forgotten after 30 days, with the files that could not be kept
 * named for re-attaching) follows OpenBot (MIT, CopilotKit/openbot), app/src/components/channels/
 * composer/saved-draft.ts. The code is written for this app; see THIRD_PARTY_NOTICES.md.
 */

export const DRAFT_KEY_PREFIX = "peacock.composer.draft.";
export const DRAFT_KEPT_MS = 30 * 24 * 60 * 60 * 1000;
export const DRAFT_SAVE_DELAY_MS = 400;
export const DRAFT_PASTES_MAX_CHARS = 200_000;
export const DRAFT_ALL_PASTES_MAX_CHARS = 1_000_000;

export interface DraftAttachmentRef {
  kind: "image" | "file";
  name: string;
  label?: string;
}

export interface DraftContent {
  text: string;
  pastes: readonly string[];
  attachments: readonly DraftAttachmentRef[];
}

export interface StoredDraft extends DraftContent {
  version: 1;
  savedAt: number;
}

export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

function browserStorage(): DraftStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function draftKey(sessionId: string): string {
  return `${DRAFT_KEY_PREFIX}${encodeURIComponent(sessionId)}`;
}

export function attachmentRefs(
  images: ReadonlyArray<{ name: string }>,
  files: ReadonlyArray<{ name: string; label?: string }>,
): DraftAttachmentRef[] {
  return [
    ...images.map((image): DraftAttachmentRef => ({ kind: "image", name: image.name })),
    ...files.map(
      (file): DraftAttachmentRef => ({
        kind: "file",
        name: file.name,
        ...(file.label ? { label: file.label } : {}),
      }),
    ),
  ];
}

export function contentIsEmpty(content: DraftContent): boolean {
  return content.text.trim().length === 0 && content.pastes.length === 0 && content.attachments.length === 0;
}

export function sameContent(a: DraftContent, b: DraftContent): boolean {
  return (
    a.text === b.text &&
    a.pastes.length === b.pastes.length &&
    a.pastes.every((paste, index) => paste === b.pastes[index]) &&
    a.attachments.length === b.attachments.length &&
    a.attachments.every((ref, index) => {
      const other = b.attachments[index];
      return other !== undefined && ref.kind === other.kind && ref.name === other.name && ref.label === other.label;
    })
  );
}

export function isExpired(savedAt: number, now: number): boolean {
  return now - savedAt > DRAFT_KEPT_MS;
}

function isRef(value: unknown): value is DraftAttachmentRef {
  if (!value || typeof value !== "object") return false;
  const ref = value as Record<string, unknown>;
  return (
    (ref.kind === "image" || ref.kind === "file") &&
    typeof ref.name === "string" &&
    (ref.label === undefined || typeof ref.label === "string")
  );
}

export function parseStoredDraft(raw: string | null, now: number): StoredDraft | undefined {
  if (!raw) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const draft = value as Record<string, unknown>;
  if (
    draft.version !== 1 ||
    typeof draft.text !== "string" ||
    typeof draft.savedAt !== "number" ||
    !Array.isArray(draft.pastes) ||
    !draft.pastes.every((paste) => typeof paste === "string") ||
    !Array.isArray(draft.attachments) ||
    !draft.attachments.every(isRef)
  )
    return undefined;
  if (isExpired(draft.savedAt, now)) return undefined;
  const stored: StoredDraft = {
    version: 1,
    text: draft.text,
    pastes: draft.pastes as string[],
    attachments: (draft.attachments as DraftAttachmentRef[]).map((ref) => ({
      kind: ref.kind,
      name: ref.name,
      ...(ref.label ? { label: ref.label } : {}),
    })),
    savedAt: draft.savedAt,
  };
  return contentIsEmpty(stored) ? undefined : stored;
}

export function readStoredDraft(
  sessionId: string,
  storage: DraftStorage | null = browserStorage(),
  now: number = Date.now(),
): StoredDraft | undefined {
  if (!storage) return undefined;
  try {
    const key = draftKey(sessionId);
    const raw = storage.getItem(key);
    if (raw === null) return undefined;
    const draft = parseStoredDraft(raw, now);
    if (!draft) storage.removeItem(key);
    return draft;
  } catch {
    return undefined;
  }
}

export function removeStoredDraft(
  sessionId: string,
  storage: DraftStorage | null = browserStorage(),
): void {
  try {
    storage?.removeItem(draftKey(sessionId));
  } catch {
  }
}

function otherDraftPasteChars(storage: DraftStorage, exceptKey: string, now: number): number {
  let total = 0;
  for (let index = storage.length - 1; index >= 0; index -= 1) {
    const key = storage.key(index);
    if (!key || key === exceptKey || !key.startsWith(DRAFT_KEY_PREFIX)) continue;
    const draft = parseStoredDraft(storage.getItem(key), now);
    if (draft) total += draft.pastes.reduce((sum, paste) => sum + paste.length, 0);
  }
  return total;
}

export function writeStoredDraft(
  sessionId: string,
  content: DraftContent,
  storage: DraftStorage | null = browserStorage(),
  now: number = Date.now(),
): void {
  if (!storage) return;
  const key = draftKey(sessionId);
  try {
    if (contentIsEmpty(content)) {
      storage.removeItem(key);
      return;
    }
    const existing = parseStoredDraft(storage.getItem(key), now);
    const withoutPastes: DraftContent = { ...content, pastes: [] };
    const pasteChars = content.pastes.reduce((sum, paste) => sum + paste.length, 0);
    const keepsPastes =
      content.pastes.length > 0 &&
      pasteChars <= DRAFT_PASTES_MAX_CHARS &&
      otherDraftPasteChars(storage, key, now) + pasteChars <= DRAFT_ALL_PASTES_MAX_CHARS;
    const attempts: DraftContent[] = keepsPastes ? [content, withoutPastes] : [withoutPastes];
    for (const attempt of attempts) {
      if (existing && sameContent(existing, attempt)) return;
      const json = JSON.stringify({
        version: 1,
        text: attempt.text,
        pastes: [...attempt.pastes],
        attachments: [...attempt.attachments],
        savedAt: now,
      } satisfies StoredDraft);
      try {
        storage.setItem(key, json);
        return;
      } catch {
      }
    }
    storage.removeItem(key);
  } catch {
  }
}

export function sweepStoredDrafts(
  storage: DraftStorage | null = browserStorage(),
  now: number = Date.now(),
): number {
  if (!storage) return 0;
  let removed = 0;
  try {
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (!key?.startsWith(DRAFT_KEY_PREFIX)) continue;
      if (parseStoredDraft(storage.getItem(key), now)) continue;
      storage.removeItem(key);
      removed += 1;
    }
  } catch {
  }
  return removed;
}

export function createDraftSaver(
  options: {
    storage?: () => DraftStorage | null;
    delayMs?: number;
    now?: () => number;
  } = {},
) {
  const storage = options.storage ?? browserStorage;
  const delayMs = options.delayMs ?? DRAFT_SAVE_DELAY_MS;
  const now = options.now ?? Date.now;
  let pending: { sessionId: string; content: DraftContent } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<(sessionId: string) => void>();

  function changed(sessionId: string): void {
    for (const listener of [...listeners]) listener(sessionId);
  }

  function flush(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const write = pending;
    pending = undefined;
    if (!write) return;
    writeStoredDraft(write.sessionId, write.content, storage(), now());
    changed(write.sessionId);
  }

  return {
    save(sessionId: string, content: DraftContent): void {
      if (pending && pending.sessionId !== sessionId) flush();
      pending = { sessionId, content };
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(flush, delayMs);
    },
    flush,
    discard(sessionId: string): void {
      if (pending?.sessionId === sessionId) {
        pending = undefined;
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      }
      removeStoredDraft(sessionId, storage());
      changed(sessionId);
    },
    hasPending: (sessionId?: string): boolean =>
      pending !== undefined && (sessionId === undefined || pending.sessionId === sessionId),
    subscribe(listener: (sessionId: string) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export const draftSaver = createDraftSaver();

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => draftSaver.flush());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") draftSaver.flush();
  });
}

const unrestored = new Map<string, DraftAttachmentRef[]>();

function covers(present: DraftAttachmentRef, ref: DraftAttachmentRef): boolean {
  if (present.kind !== ref.kind) return false;
  return present.label && ref.label ? present.label === ref.label : present.name === ref.name;
}

export function holdUnrestoredAttachments(sessionId: string, refs: readonly DraftAttachmentRef[]): void {
  if (refs.length > 0) unrestored.set(sessionId, [...refs]);
  else unrestored.delete(sessionId);
}

export function withUnrestoredAttachments(sessionId: string, content: DraftContent): DraftContent {
  const missing = unrestored.get(sessionId);
  if (!missing) return content;
  const remaining = [...missing];
  for (const present of content.attachments) {
    const index = remaining.findIndex((ref) => covers(present, ref));
    if (index >= 0) remaining.splice(index, 1);
  }
  holdUnrestoredAttachments(sessionId, remaining);
  return remaining.length === 0 ? content : { ...content, attachments: [...content.attachments, ...remaining] };
}

export function releaseUnrestoredAttachments(sessionId: string): boolean {
  return unrestored.delete(sessionId);
}

export function discardDraft(sessionId: string): void {
  unrestored.delete(sessionId);
  draftSaver.discard(sessionId);
}

export interface UndeliveredMessage {
  text: string;
  detail: string;
  uncertain: boolean;
}

const undelivered = new Map<string, UndeliveredMessage & { inDraft: boolean }>();
const undeliveredListeners = new Set<(sessionId: string) => void>();

function undeliveredChanged(sessionId: string): void {
  for (const listener of [...undeliveredListeners]) listener(sessionId);
}

export function keepUndeliveredInDraft(sessionId: string): boolean {
  const message = undelivered.get(sessionId);
  if (!message || draftSaver.hasPending(sessionId) || readStoredDraft(sessionId)) return false;
  draftSaver.save(sessionId, { text: message.text, pastes: [], attachments: [] });
  draftSaver.flush();
  message.inDraft = true;
  return true;
}

export function returnUndeliveredMessage(sessionId: string, message: UndeliveredMessage): void {
  undelivered.set(sessionId, { ...message, inDraft: false });
  keepUndeliveredInDraft(sessionId);
  undeliveredChanged(sessionId);
}

export function undeliveredMessage(sessionId: string): (UndeliveredMessage & { inDraft: boolean }) | undefined {
  const message = undelivered.get(sessionId);
  return message ? { ...message } : undefined;
}

export function forgetUndeliveredMessage(sessionId: string): void {
  if (undelivered.delete(sessionId)) undeliveredChanged(sessionId);
}

export function subscribeUndeliveredMessages(listener: (sessionId: string) => void): () => void {
  undeliveredListeners.add(listener);
  return () => {
    undeliveredListeners.delete(listener);
  };
}

const claimed = new Set<string>();
let swept = false;

export function claimStoredDraft(
  sessionId: string,
  storage: DraftStorage | null = browserStorage(),
  now: number = Date.now(),
): StoredDraft | undefined {
  if (claimed.has(sessionId)) return undefined;
  claimed.add(sessionId);
  if (!swept) {
    swept = true;
    sweepStoredDrafts(storage, now);
  }
  return readStoredDraft(sessionId, storage, now);
}

export function draftClaimed(sessionId: string): boolean {
  return claimed.has(sessionId);
}

export function forgetDraftClaims(): void {
  claimed.clear();
  unrestored.clear();
  swept = false;
}
