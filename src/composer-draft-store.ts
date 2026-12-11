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
/** Typing is written out this long after the last key, so a burst is one write. */
export const DRAFT_SAVE_DELAY_MS = 400;
/**
 * The characters of long pastes one draft keeps. A paste is kept in plain text for 30 days, so how
 * much of it is held is bounded: past this the draft is kept without its pastes.
 */
export const DRAFT_PASTES_MAX_CHARS = 200_000;
/**
 * The characters of long pastes all kept drafts hold together. The window's storage is small and
 * shared with what the app keeps there for other things (a remote pairing among them), and those
 * must still fit when someone has left many long drafts behind. Only pastes count: the words of a
 * draft are what the person typed, and a store full of pastes must not be able to refuse them.
 */
export const DRAFT_ALL_PASTES_MAX_CHARS = 1_000_000;

/** What is remembered of an attachment: enough to name it, and to ask for it again if it was an `@` file. */
export interface DraftAttachmentRef {
  kind: "image" | "file";
  name: string;
  /** The workspace-relative path of a file attached by `@`: the one attachment the renderer can lease again. */
  label?: string;
}

/** A draft's contents, as the composer holds them. */
export interface DraftContent {
  text: string;
  /** The text of each long paste, in order. */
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

/** Nothing worth keeping: no words, no paste, no attachment. */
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

/** A draft read back from storage, or undefined when it is not one this version wrote or is too old. */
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
    // A draft too old or not readable is of no use to anyone, so it goes rather than being read again.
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
    // A storage that cannot be written leaves nothing to remove.
  }
}

/** The characters of paste the other kept drafts hold. One that cannot be read holds none: it is swept, not counted. */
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

/**
 * Keep a draft, or forget the session's when there is nothing in it. Unchanged contents leave the
 * stored draft as it is, so opening the app does not make an old draft look new.
 *
 * Storage is small and a paste is not. The pastes are kept only while they are within
 * `DRAFT_PASTES_MAX_CHARS` and the pastes of all the drafts together within `DRAFT_ALL_PASTES_MAX_CHARS`;
 * otherwise what is kept is the words and the attachment names without them. The words are never
 * held back by what other drafts take. When the storage refuses even them, nothing is kept -- the
 * draft of an earlier edit is not left to come back in its place. A draft that cannot be kept must
 * never stop a message from being typed or sent.
 */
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
      // What would be kept is compared, not what was typed: a draft whose pastes never fit is
      // unchanged when only they differ.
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
        // Over the quota: try again with less.
      }
    }
    storage.removeItem(key);
  } catch {
    // Nothing to be done about a storage that cannot be used.
  }
}

/** Forget every draft that is too old or unreadable; the number removed. */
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
    // Left for the next sweep.
  }
  return removed;
}

/**
 * Writes a session's draft shortly after the last change, and at once when asked.
 *
 * One write is pending at a time. A change to another session writes the pending one first, so
 * switching rows never loses the last words typed in the one left.
 */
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

  function flush(): void {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    const write = pending;
    pending = undefined;
    if (write) writeStoredDraft(write.sessionId, write.content, storage(), now());
  }

  return {
    save(sessionId: string, content: DraftContent): void {
      if (pending && pending.sessionId !== sessionId) flush();
      pending = { sessionId, content };
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(flush, delayMs);
    },
    flush,
    /** The message was sent: the stored draft goes now, and nothing pending for it may bring it back. */
    discard(sessionId: string): void {
      if (pending?.sessionId === sessionId) {
        pending = undefined;
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
      }
      removeStoredDraft(sessionId, storage());
    },
    hasPending: (): boolean => pending !== undefined,
  };
}

export const draftSaver = createDraftSaver();

// A page that is closing gets no timer, so what is waiting is written as it goes.
if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => draftSaver.flush());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") draftSaver.flush();
  });
}

/**
 * Attachments a kept draft names that this page has not got back: the ones that could not be leased
 * again, and the ones still being asked for. They stay in what is written, so a draft saved before
 * they are attached again (or before the page is closed) still names them, until the person attaches
 * the file again or sends the message.
 */
const unrestored = new Map<string, DraftAttachmentRef[]>();

/** Whether `present` is the attachment a kept ref asked for: the same kind, and the same @ path or name. */
function covers(present: DraftAttachmentRef, ref: DraftAttachmentRef): boolean {
  if (present.kind !== ref.kind) return false;
  return present.label && ref.label ? present.label === ref.label : present.name === ref.name;
}

export function holdUnrestoredAttachments(sessionId: string, refs: readonly DraftAttachmentRef[]): void {
  if (refs.length > 0) unrestored.set(sessionId, [...refs]);
  else unrestored.delete(sessionId);
}

/**
 * The draft with the attachments still missing added to its names. One that is attached now (the
 * file attached again, or leased again by the restore) no longer counts as missing and is not
 * brought back by being removed; each attachment answers for one name.
 */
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

/**
 * The person has read what was missing and let it go: the draft stops naming it. Whether any was
 * still named; the caller writes the draft again, as it is, so the stored one does not keep them.
 */
export function releaseUnrestoredAttachments(sessionId: string): boolean {
  return unrestored.delete(sessionId);
}

/** The message was sent: nothing the draft named is waiting to be attached any more, and the draft goes. */
export function discardDraft(sessionId: string): void {
  unrestored.delete(sessionId);
  draftSaver.discard(sessionId);
}

const claimed = new Set<string>();
let swept = false;

/**
 * The draft an earlier page saved for a session, the first time this page shows that session; after
 * that the composer's own copy is the draft, and the stored one only follows it.
 */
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

/** Whether this page has already taken what was stored for the session, so its own copy may be written. */
export function draftClaimed(sessionId: string): boolean {
  return claimed.has(sessionId);
}

/** For a test: a new page has claimed nothing yet. */
export function forgetDraftClaims(): void {
  claimed.clear();
  unrestored.clear();
  swept = false;
}
