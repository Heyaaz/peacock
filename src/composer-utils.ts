import type { FileAttachment, ImageAttachment } from "../shared/agent-contract";
import { IMAGE_MIME_TYPES, MAX_IMAGE_BYTES, MAX_MESSAGE_IMAGES } from "./composer-attach";

const LOCAL_COMPOSER_COMMANDS = new Set([
  "steer",
  "queue",
  "abort",
  "compact",
  "new",
  "login",
  "resume",
  "model",
  "effort",
]);

export function isImmediateSdkCommandSubmission(
  content: string,
  commands: readonly { name: string }[],
  hasAttachments: boolean,
): boolean {
  if (hasAttachments) return false;
  if (/^!/u.test(content.trim())) return commands.some((command) => command.name === "!");
  const name = /^\/([^\s]+)(?:\s|$)/u.exec(content.trim())?.[1]?.toLowerCase();
  return (
    name !== undefined &&
    !name.startsWith("skill:") &&
    !LOCAL_COMPOSER_COMMANDS.has(name) &&
    commands.some((command) => command.name.toLowerCase() === name)
  );
}

export type LiveTurnSubmissionMode = "queue" | "steer";

export function liveTurnSubmissionMode(
  content: string,
  runningSubmission: LiveTurnSubmissionMode,
  hasPending: boolean,
): LiveTurnSubmissionMode {
  const text = content.trim();
  if (/^\/queue(?:\s+|$)/u.test(text)) return "queue";
  if (/^\/steer(?:\s+|$)/u.test(text)) return "steer";
  if (hasPending) return "queue";
  return runningSubmission;
}

export function withSteerPrefix(draft: string): string {
  const text = draft.trimStart();
  const marked = /^\/(?:steer|queue)(?:\s+|$)/u.exec(text);
  return `/steer ${marked ? text.slice(marked[0].length) : text}`;
}

export interface CompactText {
  text: string;
  omittedLines: number;
  truncated: boolean;
  fullText: string;
}

function textFromStructured(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const parts = value
      .map(textFromStructured)
      .filter((part): part is string => Boolean(part));
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.text === "string") return record.text;
  for (const key of ["content", "output", "result", "value"]) {
    const text = textFromStructured(record[key]);
    if (text) return text;
  }
  return undefined;
}

export function readableToolText(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  try {
    return textFromStructured(JSON.parse(value)) ?? value;
  } catch {
    return value;
  }
}

export function compactToolText(
  raw: string,
  maxLines = 10,
  maxCharacters = 1800,
): CompactText {
  const fullText = readableToolText(raw).replace(/\r\n?/g, "\n").trim();
  const lines = fullText.split("\n");
  const omittedLines = Math.max(0, lines.length - maxLines);
  let text = omittedLines > 0 ? lines.slice(-maxLines).join("\n") : fullText;
  let truncated = omittedLines > 0;
  if (text.length > maxCharacters) {
    text = `${text.slice(0, Math.floor(maxCharacters * 0.58)).trimEnd()}\n…\n${text.slice(-Math.floor(maxCharacters * 0.38)).trimStart()}`;
    truncated = true;
  }
  return { text, omittedLines, truncated, fullText };
}

export function compactToolCommand(
  raw: string,
  maxCharacters = 260,
): { preview: string; fullText: string; truncated: boolean } {
  const value = raw.trim();
  let fullText = value;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const command = (parsed as Record<string, unknown>).command;
      if (typeof command === "string") fullText = command;
    }
  } catch {
  }
  const normalized = fullText.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxCharacters)
    return { preview: normalized, fullText, truncated: false };
  return {
    preview: `${normalized.slice(0, maxCharacters - 1).trimEnd()}…`,
    fullText,
    truncated: true,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export async function inlineImageAttachment(file: File): Promise<ImageAttachment> {
  if (!IMAGE_MIME_TYPES.has(file.type))
    throw new Error(`${file.name} is not a supported PNG, JPEG, WebP, or GIF image`);
  if (file.size > MAX_IMAGE_BYTES) throw new Error(`${file.name} exceeds the 10 MB image limit`);
  return {
    id: `drop-${crypto.randomUUID()}`,
    name: file.name,
    mimeType: file.type,
    data: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
  };
}

export async function droppedImageAttachments(
  files: readonly File[],
  existingCount: number,
): Promise<ImageAttachment[]> {
  if (files.length === 0) return [];
  if (existingCount + files.length > MAX_MESSAGE_IMAGES)
    throw new Error("Attach at most 6 images per message");
  return Promise.all(files.map((file) => inlineImageAttachment(file)));
}

export function resolveModelPreset(
  query: string,
  options: ReadonlyArray<{ value: string; name?: string }> | undefined,
): string | undefined {
  const needle = query
    .trim()
    .replace(/^gajae-code\//iu, "")
    .toLowerCase();
  if (!needle || !options?.length) return undefined;
  const exact = options.find((option) => {
    const value = option.value.replace(/^gajae-code\//iu, "").toLowerCase();
    const name = option.name?.toLowerCase();
    return value === needle || name === needle;
  });
  if (exact) return exact.value;
  const prefixed = options.filter((option) => {
    const value = option.value.replace(/^gajae-code\//iu, "").toLowerCase();
    const name = option.name?.toLowerCase() ?? "";
    return value.startsWith(needle) || name.startsWith(needle);
  });
  return prefixed.length === 1 ? prefixed[0]?.value : undefined;
}
export function composerQueuePreview(
  content: string,
  files: ReadonlyArray<{ name: string }>,
  images: ReadonlyArray<{ name: string }>,
): { text: string; mode: "steer" | "followUp" } {
  const explicitSteer = /^\/steer(?:\s+|$)/u.test(content);
  const text =
    content.replace(/^\/(?:steer|queue)(?:\s+|$)/u, "").trim() ||
    [...files.map((file) => file.name), ...images.map((image) => image.name)]
      .join(", ")
      .trim();
  return { text, mode: explicitSteer ? "steer" : "followUp" };
}

export interface PendingRequest {
  id: string;
  text: string;
  mode: "steer" | "followUp";
  label: string;
  images: ImageAttachment[];
  files: FileAttachment[];
  blocked?: true;
  sending?: true;
  delivered?: true;
  held?: true;
  missingAttachments?: string[];
}

export function normalizeComposerText(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

export function withoutReleasedRequest(
  pending: readonly PendingRequest[],
  releasedId: string,
): PendingRequest[] {
  return pending.filter((entry) => entry.id !== releasedId);
}

export function nextRequestToRelease(
  pending: readonly PendingRequest[],
): PendingRequest | undefined {
  if (pending.some((entry) => entry.sending || (entry.blocked && !entry.held))) return undefined;
  return pending.find((entry) => !entry.delivered && !entry.held);
}

export async function releaseRequests(queue: {
  canSend: () => boolean;
  read: () => readonly PendingRequest[];
  write: (pending: PendingRequest[]) => void;
  send: (request: PendingRequest) => Promise<unknown>;
}): Promise<void> {
  for (;;) {
    if (!queue.canSend()) return;
    const next = nextRequestToRelease(queue.read());
    if (!next) return;
    queue.write(queue.read().map((entry) => entry.id === next.id ? { ...entry, sending: true } : entry));
    try {
      await queue.send(next);
      queue.write(withoutReleasedRequest(queue.read(), next.id));
    } catch {
      queue.write(queue.read().map((entry) => entry.id === next.id ? { ...next, blocked: true } : entry));
      return;
    }
  }
}

export function appendPendingRequest(
  pending: readonly PendingRequest[],
  request: PendingRequest,
): PendingRequest[] {
  if (!normalizeComposerText(request.text)) return [...pending];
  return [...pending, request];
}

export function canMoveRequest(
  pending: readonly PendingRequest[],
  id: string,
  offset: -1 | 1,
): boolean {
  const from = pending.findIndex((entry) => entry.id === id);
  const to = from + offset;
  return from >= 0 && to >= 0 && to < pending.length &&
    !pending[from]!.blocked && !pending[to]!.blocked &&
    !pending[from]!.sending && !pending[to]!.sending &&
    !pending[from]!.delivered && !pending[to]!.delivered;
}

export function moveRequest(
  pending: readonly PendingRequest[],
  id: string,
  offset: -1 | 1,
): PendingRequest[] {
  const moved = [...pending];
  if (!canMoveRequest(pending, id, offset)) return moved;
  const from = pending.findIndex((entry) => entry.id === id);
  [moved[from], moved[from + offset]] = [moved[from + offset]!, moved[from]!];
  return moved;
}

export type QueuePullTarget = "newest" | "oldest" | { id: string };

export function consumeQueuePullKey(
  event: {
    key: string;
    altKey: boolean;
    metaKey: boolean;
    ctrlKey: boolean;
    shiftKey: boolean;
    preventDefault: () => void;
  },
  queue: { pending: readonly PendingRequest[]; releasing: boolean },
): QueuePullTarget | undefined {
  if (!event.altKey || event.metaKey || event.ctrlKey || event.shiftKey)
    return undefined;
  const target =
    event.key === "ArrowUp"
      ? ("newest" as const)
      : event.key === "ArrowDown"
        ? ("oldest" as const)
        : undefined;
  if (!target || queue.releasing || queue.pending.length === 0)
    return undefined;
  event.preventDefault();
  return target;
}

export function pullQueuedRequest(
  pending: readonly PendingRequest[],
  target: QueuePullTarget,
): { entry: PendingRequest; pending: PendingRequest[] } | undefined {
  const held = pending
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => !entry.delivered);
  const picked =
    target === "newest"
      ? held.at(-1)
      : target === "oldest"
        ? held[0]
        : held.find(({ entry }) => entry.id === target.id);
  if (!picked) return undefined;
  return {
    entry: picked.entry,
    pending: pending.filter((_, position) => position !== picked.index),
  };
}

export function restorePulledDraft(
  draft: ComposerDraft,
  entry: PendingRequest,
): ComposerDraft {
  const body = draft.value ? `${draft.value}\n${entry.text}` : entry.text;
  return {
    value:
      entry.mode === "steer" && !/^\/steer(?:\s+|$)/u.test(draft.value)
        ? `/steer ${body}`
        : body,
    images: [...draft.images, ...entry.images],
    files: [...draft.files, ...entry.files],
  };
}

export const SUBMISSION_DEDUPE_MS = 120;

export const IME_COMMIT_WINDOW_MS = 400;

export const IME_FOLLOWUP_WINDOW_MS = 100;

export function imeOwnsKey(input: {
  isComposing: boolean;
  keyCode: number;
  composing: boolean;
  compositionEndedAt: number;
  now: number;
}): boolean {
  return (
    input.isComposing ||
    input.keyCode === 229 ||
    input.composing ||
    input.now - input.compositionEndedAt < IME_FOLLOWUP_WINDOW_MS
  );
}

export function imeCommitSubmits(
  armedAt: number | undefined,
  now: number,
): boolean {
  if (armedAt === undefined) return false;
  return now - armedAt < IME_COMMIT_WINDOW_MS;
}

export function isDuplicateSubmission(
  last: { text: string; at: number },
  text: string,
  now: number,
): boolean {
  const body = normalizeComposerText(text);
  if (!body) return false;
  return (
    normalizeComposerText(last.text) === body &&
    now - last.at < SUBMISSION_DEDUPE_MS
  );
}

export interface ComposerDraft {
  value: string;
  images: ImageAttachment[];
  files: FileAttachment[];
}

export function isEmptyDraft(draft: ComposerDraft): boolean {
  return (
    draft.value.length === 0 &&
    draft.images.length === 0 &&
    draft.files.length === 0
  );
}

export function parkDraft(
  drafts: Map<string, ComposerDraft>,
  sessionId: string,
  draft: ComposerDraft,
): Map<string, ComposerDraft> {
  if (isEmptyDraft(draft)) drafts.delete(sessionId);
  else drafts.set(sessionId, draft);
  return drafts;
}

export function restoreDraft(
  drafts: Map<string, ComposerDraft>,
  sessionId: string,
): ComposerDraft {
  return (
    drafts.get(sessionId) ?? { value: "", images: [], files: [] }
  );
}
