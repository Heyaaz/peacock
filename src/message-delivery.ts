import type {
  MessageDelivery,
  MessageInput,
  SessionStatus,
  TranscriptItem,
} from "../shared/agent-contract";
import { attachmentDisplayName } from "../shared/attachment-text";
import { copyableMessageText } from "./transcript-utils";
import { isImmediateSdkCommandSubmission, normalizeComposerText } from "./composer-utils";

export const MESSAGE_DELIVERY_IDLE_GRACE_MS = 10_000;
export const MESSAGE_DELIVERY_UNCONFIRMED_AFTER_MS = 30_000;

export interface MessageDeliverySessionState {
  status: SessionStatus;
  phase?: string;
  attachment?: "attached" | "attachable" | "terminal-only" | "recovering";
  connection?: "connecting" | "connected" | "disconnected" | "error";
}

export interface DeliveryTranscriptCoverage {
  kind: "latest" | "other";
  complete: boolean;
  requestedAt?: number;
}

export interface MessageDeliveryAttempt {
  id: string;
  sessionId: string;
  input: MessageInput;
  state: "pending" | "failed" | "unconfirmed";
  failure?: { kind: "not_executed"; detail: string };
  retrying: boolean;
  submitting: boolean;
}

interface StoredAttempt extends MessageDeliveryAttempt {
  acceptedAs?: Extract<MessageDelivery, string>;
  submittedAt: number;
  baselineMatches: number;
  baselineIds: Set<string>;
  baselineUserIds: Set<string>;
  baselineFenceId?: string;
  baselineKnown: boolean;
  idleSince?: number;
  submitting: boolean;
  submissionGeneration: number;
}

interface UserRequest {
  text: string;
  files: string[];
  hasImages: boolean;
}

const ATTACHMENT_PLACEHOLDER = /^\[(?:image|\d+ (images|files))\]$/u;

function basename(path: string): string {
  return attachmentDisplayName(path).replace(/[^A-Za-z0-9._-]/gu, "_").slice(0, 180);
}

function requestText(text: string): string {
  const bare = text.trim().replace(/^\/(?:steer|queue)(?:\s+|$)/iu, "").trim();
  return normalizeComposerText(bare);
}

function userRequest(input: MessageInput): UserRequest {
  return {
    text: requestText(input.text),
    files: input.files.map((file) => basename(file.name)).sort(),
    hasImages: input.images.length > 0,
  };
}

function pathsFromContent(content: string, kind: "files" | "images"): string[] {
  const names: string[] = [];
  for (const block of content.matchAll(new RegExp(`<local-${kind}>([\\s\\S]*?)<\\/local-${kind}>`, "gu"))) {
    for (const line of block[1]!.matchAll(/^\s*-\s+(.+?)\s*$/gmu)) {
      const raw = line[1]!;
      try {
        const path = JSON.parse(raw) as unknown;
        if (typeof path === "string") names.push(basename(path));
      } catch {
        names.push(basename(raw.replace(/^['"]|['"]$/gu, "")));
      }
    }
  }
  if (kind === "files")
    for (const block of content.matchAll(/\[Files:\s*([^\]]*)\]/giu))
      for (const file of block[1]!.split(/,\s*/u)) {
        const name = file.replace(/\s+\(\d+ bytes\)$/u, "").trim();
        if (name) names.push(basename(name));
      }
  return names.sort();
}

function transcriptRequest(
  item: Extract<TranscriptItem, { kind: "message" }>,
): UserRequest {
  const content = copyableMessageText(item.content)
    .replace(/\[Files:\s*[^\]]*\]/giu, "")
    .replace(/\[Images:\s*[^\]]*\]/giu, "");
  const hasImages = pathsFromContent(item.content, "images").length > 0 ||
    /<local-images>/u.test(item.content) || Boolean(item.images?.length) ||
    (item.imageCount ?? 0) > 0;
  return {
    text: normalizeComposerText(content.replace(/^\/(?:steer|queue)(?:\s+|$)/iu, "").trim()),
    files: pathsFromContent(item.content, "files"),
    hasImages,
  };
}

function sameRequest(left: UserRequest, right: UserRequest): boolean {
  if (left.text !== right.text || left.hasImages !== right.hasImages) return false;
  if (left.files.length !== right.files.length ||
    !left.files.every((name, index) => name === right.files[index])) return false;
  return true;
}

type RequestMatch = "exact" | "partial";

function matchRequest(expected: UserRequest, actual: UserRequest): RequestMatch | undefined {
  const placeholder = expected.text === "" ? ATTACHMENT_PLACEHOLDER.exec(actual.text) : null;
  const row: UserRequest = placeholder
    ? { ...actual, text: "", hasImages: actual.hasImages || placeholder[1] !== "files" }
    : actual;
  if (sameRequest(expected, row)) return "exact";
  if (expected.text !== row.text || (!expected.text && !placeholder)) return undefined;
  const filesUnrecorded = expected.files.length > 0 && row.files.length === 0;
  const imagesUnrecorded = expected.hasImages && !row.hasImages;
  if (!filesUnrecorded && !sameRequest({ ...expected, hasImages: row.hasImages }, row)) return undefined;
  if (!imagesUnrecorded && expected.hasImages !== row.hasImages) return undefined;
  return "partial";
}

function durableUserRows(items: readonly TranscriptItem[]): Extract<TranscriptItem, { kind: "message" }>[] {
  return items.filter(
    (item): item is Extract<TranscriptItem, { kind: "message" }> =>
      item.kind === "message" &&
      item.role === "user" &&
      !item.id.startsWith("local-prompt-"),
  );
}

function promptHasPayload(
  input: MessageInput,
  commands: readonly { name: string }[],
): boolean {
  const text = input.text.trim();
  if (input.images.length > 0 || input.files.length > 0) return true;
  if (!text) return false;
  const explicitPrompt = /^\/(?:steer|queue)(?:\s+|$)/iu;
  if (explicitPrompt.test(text)) return Boolean(requestText(text));
  if (!text.startsWith("/")) return true;
  const name = /^\/([^\s]+)/u.exec(text)?.[1]?.toLowerCase();
  if (!name) return false;
  if (name.startsWith("skill:")) return true;
  if (["abort", "compact", "new", "login", "resume", "model", "models", "effort", "fast"].includes(name))
    return false;
  return !isImmediateSdkCommandSubmission(text, commands, false);
}

function canStartIdleGrace(state: MessageDeliverySessionState | undefined): boolean {
  return state?.status === "idle" &&
    state.phase !== "compacting" &&
    state.attachment === "attached" &&
    state.connection === "connected";
}

function canReadLatest(state: MessageDeliverySessionState | undefined): boolean {
  return state !== undefined &&
    state.phase !== "compacting" &&
    state.attachment === "attached" &&
    state.connection === "connected";
}

function copyInput(input: MessageInput): MessageInput {
  return {
    text: input.text,
    images: input.images.map((image) => ({ ...image })),
    files: input.files.map((file) => ({ ...file })),
  };
}

export function messageDeliveryRequestText(input: MessageInput): string {
  return requestText(input.text);
}

export function deliveryAttemptNeedsAttention(
  attempt: MessageDeliveryAttempt,
): boolean {
  return attempt.state === "failed" || attempt.state === "unconfirmed";
}

export function deliveryEchoMatches(
  input: MessageInput,
  item: TranscriptItem,
): boolean {
  if (item.kind !== "message" || item.role !== "user" || !item.id.startsWith("local-prompt-"))
    return false;
  const expected = userRequest(input);
  const actual = transcriptRequest(item);
  if (item.id.startsWith("local-prompt-renderer-"))
    return expected.text === actual.text;
  return sameRequest(expected, actual);
}

export function isTrackableMessageInput(
  input: MessageInput,
  commands: readonly { name: string }[] = [],
): boolean {
  return promptHasPayload(input, commands);
}

export interface MessageDeliveryTrackerOptions {
  onDelivered?: (delivery: { sessionId: string; input: MessageInput }) => void;
}

export class MessageDeliveryTracker {
  private readonly attempts: StoredAttempt[] = [];
  private readonly latestCoverage = new Map<string, {
    readAt: number;
    requestedAt: number;
    complete: boolean;
  }>();
  private readonly sessions = new Map<string, MessageDeliverySessionState>();
  private readonly consumedEvidenceIds = new Map<string, Set<string>>();
  private nextId = 1;
  private readonly options: MessageDeliveryTrackerOptions;

  constructor(options: MessageDeliveryTrackerOptions = {}) {
    this.options = options;
  }

  submit(
    sessionId: string,
    input: MessageInput,
    items: readonly TranscriptItem[],
    now: number,
    session?: MessageDeliverySessionState,
    baselineKnown = true,
  ): string {
    const copiedInput = copyInput(input);
    const request = userRequest(copiedInput);
    if (session) this.observeSession(sessionId, session, now);
    const baselineRows = durableUserRows(items).filter((item) => sameRequest(transcriptRequest(item), request));
    const record: StoredAttempt = {
      id: `message-delivery-${this.nextId++}`,
      sessionId,
      input: copiedInput,
      state: "pending",
      retrying: false,
      submittedAt: now,
      baselineMatches: durableUserRows(items).at(-1) ? 0 : baselineRows.length,
      baselineIds: new Set(baselineRows.map((item) => item.id)),
      baselineUserIds: new Set(durableUserRows(items).map((item) => item.id)),
      baselineFenceId: durableUserRows(items).at(-1)?.id,
      baselineKnown,
      submitting: true,
      submissionGeneration: 1,
      ...(canStartIdleGrace(this.sessions.get(sessionId)) ? { idleSince: now } : {}),
    };
    this.attempts.push(record);
    return record.id;
  }

  observeTranscript(
    sessionId: string,
    items: readonly TranscriptItem[],
    coverage: DeliveryTranscriptCoverage,
    now: number,
  ): void {
    if (coverage.kind === "latest")
      this.latestCoverage.set(sessionId, {
        readAt: now,
        requestedAt: coverage.requestedAt ?? now,
        complete: coverage.complete,
      });
    this.reconcileSnapshot(sessionId, items);
    this.advance(now);
  }

  observeUserEvent(sessionId: string, item: TranscriptItem, now: number): void {
    if (item.kind !== "message" || item.role !== "user" || item.id.startsWith("local-prompt-")) return;
    if (!this.attempts.some((attempt) => attempt.sessionId === sessionId)) return;
    const consumed = this.consumedEvidenceIds.get(sessionId) ?? new Set<string>();
    if (consumed.has(item.id)) return;
    const actual = transcriptRequest(item);
    const candidates = this.attempts.filter((candidate) =>
      candidate.sessionId === sessionId &&
      candidate.baselineKnown && !candidate.baselineUserIds.has(item.id),
    );
    const matching = (strength: RequestMatch) =>
      candidates.find((candidate) => matchRequest(userRequest(candidate.input), actual) === strength);
    const attempt = matching("exact") ?? matching("partial");
    if (attempt) {
      consumed.add(item.id);
      this.consumedEvidenceIds.set(sessionId, consumed);
      this.removeAttempt(attempt);
      this.notifyDelivered(attempt);
    }
    this.advance(now);
  }

  observeSession(
    sessionId: string,
    state: MessageDeliverySessionState | undefined,
    now: number,
  ): void {
    if (state) this.sessions.set(sessionId, state);
    else this.sessions.delete(sessionId);
    for (const attempt of this.attempts) {
      if (attempt.sessionId !== sessionId) continue;
      if (canStartIdleGrace(state)) {
        if (attempt.idleSince === undefined) attempt.idleSince = now;
      } else {
        attempt.idleSince = undefined;
        if (attempt.state === "failed" && !attempt.failure) attempt.state = "pending";
      }
    }
    this.advance(now);
  }

  advance(now: number): void {
    for (const attempt of this.attempts) {
      if (attempt.state === "failed" || attempt.retrying || attempt.failure) continue;
      const session = this.sessions.get(attempt.sessionId);
      if (!canReadLatest(session)) {
        attempt.idleSince = undefined;
        continue;
      }
      const coverage = this.latestCoverage.get(attempt.sessionId);
      const latestCoversSubmission = attempt.baselineKnown &&
        coverage?.complete === true &&
        coverage.requestedAt >= attempt.submittedAt &&
        coverage.readAt >= attempt.submittedAt;

      if (attempt.state === "pending" && attempt.acceptedAs !== "steer" && latestCoversSubmission &&
        now - attempt.submittedAt >= MESSAGE_DELIVERY_UNCONFIRMED_AFTER_MS) {
        attempt.state = "unconfirmed";
        attempt.submitting = false;
      }

      if (!canStartIdleGrace(session)) {
        attempt.idleSince = undefined;
        continue;
      }
      if (attempt.idleSince === undefined) attempt.idleSince = now;
      if (
        attempt.baselineKnown &&
        coverage?.complete &&
        coverage.requestedAt >= attempt.idleSince &&
        coverage.readAt >= attempt.idleSince &&
        now - attempt.idleSince >= MESSAGE_DELIVERY_IDLE_GRACE_MS
      ) {
        attempt.state = "failed";
        attempt.retrying = false;
        attempt.submitting = false;
        attempt.submissionGeneration += 1;
      }
    }
  }

  beginRetry(id: string): { sessionId: string; input: MessageInput } | undefined {
    const attempt = this.attempts.find((candidate) => candidate.id === id);
    if (!attempt || (attempt.state !== "failed" && attempt.state !== "unconfirmed") || attempt.retrying) return undefined;
    attempt.state = "pending";
    attempt.failure = undefined;
    attempt.retrying = true;
    attempt.acceptedAs = undefined;
    attempt.submitting = true;
    attempt.submissionGeneration += 1;
    attempt.idleSince = undefined;
    return { sessionId: attempt.sessionId, input: copyInput(attempt.input) };
  }

  submitRetry(
    id: string,
    sessionId: string,
    items: readonly TranscriptItem[],
    now: number,
    session?: MessageDeliverySessionState,
    baselineKnown = true,
  ): boolean {
    const attempt = this.attempts.find((candidate) => candidate.id === id);
    if (!attempt || !attempt.retrying) return false;
    attempt.sessionId = sessionId;
    attempt.submittedAt = now;
    const baselineRows = durableUserRows(items).filter((item) => sameRequest(transcriptRequest(item), userRequest(attempt.input)));
    attempt.baselineMatches = durableUserRows(items).at(-1) ? 0 : baselineRows.length;
    attempt.baselineIds = new Set(baselineRows.map((item) => item.id));
    attempt.baselineUserIds = new Set(durableUserRows(items).map((item) => item.id));
    attempt.baselineFenceId = durableUserRows(items).at(-1)?.id;
    attempt.baselineKnown = baselineKnown;
    attempt.submitting = true;
    if (session) this.observeSession(sessionId, session, now);
    return true;
  }

  dismiss(id: string): { sessionId: string; input: MessageInput } | undefined {
    const attempt = this.attempts.find((candidate) => candidate.id === id);
    if (!attempt || !deliveryAttemptNeedsAttention(attempt) || attempt.retrying || attempt.submitting) return undefined;
    this.removeAttempt(attempt);
    return { sessionId: attempt.sessionId, input: copyInput(attempt.input) };
  }

  submissionGeneration(id: string): number | undefined {
    return this.attempts.find((candidate) => candidate.id === id)?.submissionGeneration;
  }

  acceptSubmission(id: string, now: number, generation: number, delivery: Extract<MessageDelivery, string> = "prompt"): void {
    const attempt = this.attempts.find((candidate) => candidate.id === id);
    if (!attempt || attempt.submissionGeneration !== generation) return;
    attempt.acceptedAs = delivery;
    if (delivery === "steer" && attempt.state === "unconfirmed") attempt.state = "pending";
    attempt.retrying = false;
    attempt.submitting = false;
    attempt.idleSince = canStartIdleGrace(this.sessions.get(attempt.sessionId)) ? now : undefined;
    this.advance(now);
  }

  markNotExecuted(id: string, detail: string, generation: number, now: number): void {
    const attempt = this.attempts.find((candidate) => candidate.id === id);
    if (!attempt || attempt.submissionGeneration !== generation) return;
    attempt.state = "failed";
    attempt.failure = { kind: "not_executed", detail };
    attempt.retrying = false;
    attempt.submitting = false;
    attempt.idleSince = undefined;
    attempt.submissionGeneration += 1;
    this.advance(now);
  }

  rejectSubmission(id: string, now: number, generation: number, preserve: boolean): void {
    const attempt = this.attempts.find((candidate) => candidate.id === id);
    if (!attempt || attempt.submissionGeneration !== generation) return;
    if (!preserve) {
      this.removeAttempt(attempt);
      return;
    }
    attempt.retrying = false;
    attempt.submitting = false;
    attempt.state = "failed";
    attempt.failure = undefined;
    attempt.idleSince = canStartIdleGrace(this.sessions.get(attempt.sessionId)) ? now : undefined;
  }

  snapshot(sessionId: string): MessageDeliveryAttempt[] {
    return this.attempts
      .filter((attempt) => attempt.sessionId === sessionId)
      .map(({ id, input, state, failure, retrying, submitting, sessionId: owner }) => ({
        id,
        sessionId: owner,
        input: copyInput(input),
        state,
        ...(failure ? { failure: { ...failure } } : {}),
        retrying,
        submitting,
      }));
  }

  sessionIds(): string[] {
    return [...new Set(this.attempts.map((attempt) => attempt.sessionId))];
  }

  coversPendingAttempts(
    sessionId: string,
    items: readonly TranscriptItem[],
    hasMoreBefore: boolean,
  ): boolean {
    const ids = new Set(durableUserRows(items).map((item) => item.id));
    const boundaryAttempts = this.attempts.filter((attempt) =>
      attempt.sessionId === sessionId &&
      attempt.state !== "failed" &&
      !attempt.retrying &&
      !attempt.failure &&
      attempt.baselineKnown,
    );
    return boundaryAttempts.every((attempt) => {
      return attempt.baselineFenceId
        ? ids.has(attempt.baselineFenceId)
        : !hasMoreBefore;
    });
  }

  needsLatestRead(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !canReadLatest(session)) return false;
    const coverage = this.latestCoverage.get(sessionId);
    return this.attempts.some((attempt) => {
      if (attempt.sessionId !== sessionId || attempt.retrying || attempt.failure || !attempt.baselineKnown || attempt.state === "failed")
        return false;
      if (session.status !== "idle") return true;
      const boundary = Math.max(attempt.submittedAt, attempt.idleSince ?? 0);
      return !coverage || !coverage.complete || coverage.requestedAt < boundary || coverage.readAt < boundary;
    });
  }

  nextDeadline(): number | undefined {
    let deadline: number | undefined;
    for (const attempt of this.attempts) {
      if (attempt.state === "failed" || attempt.retrying || attempt.failure) continue;
      const session = this.sessions.get(attempt.sessionId);
      if (!canReadLatest(session)) continue;
      const coverage = this.latestCoverage.get(attempt.sessionId);
      if (attempt.state === "pending" && attempt.acceptedAs !== "steer" && attempt.baselineKnown && coverage?.complete &&
        coverage.requestedAt >= attempt.submittedAt && coverage.readAt >= attempt.submittedAt) {
        const due = attempt.submittedAt + MESSAGE_DELIVERY_UNCONFIRMED_AFTER_MS;
        if (deadline === undefined || due < deadline) deadline = due;
      }
      if (!canStartIdleGrace(session) || attempt.idleSince === undefined || !attempt.baselineKnown) continue;
      if (
        !coverage?.complete ||
        coverage.requestedAt < attempt.idleSince ||
        coverage.readAt < attempt.idleSince
      ) continue;
      const due = attempt.idleSince + MESSAGE_DELIVERY_IDLE_GRACE_MS;
      if (deadline === undefined || due < deadline) deadline = due;
    }
    return deadline;
  }

  private reconcileSnapshot(sessionId: string, items: readonly TranscriptItem[]): void {
    this.reconcileMatches(sessionId, items, "exact");
    this.reconcileMatches(sessionId, items, "partial");
  }

  private reconcileMatches(sessionId: string, items: readonly TranscriptItem[], strength: RequestMatch): void {
    const rows = durableUserRows(items);
    const consumedIds = this.consumedEvidenceIds.get(sessionId) ?? new Set<string>();
    for (const attempt of [...this.attempts]) {
      if (attempt.sessionId !== sessionId || !attempt.baselineKnown) continue;
      const expected = userRequest(attempt.input);
      let occurrence = 0;
      let match: Extract<TranscriptItem, { kind: "message" }> | undefined;
      const fenceIndex = attempt.baselineFenceId
        ? rows.findIndex((row) => row.id === attempt.baselineFenceId)
        : -1;
      if (attempt.baselineFenceId && fenceIndex < 0) continue;
      for (let index = fenceIndex + 1; index < rows.length; index += 1) {
        const row = rows[index]!;
        if (matchRequest(expected, transcriptRequest(row)) !== strength) continue;
        if (
          occurrence >= attempt.baselineMatches &&
          !attempt.baselineIds.has(row.id) &&
          !attempt.baselineUserIds.has(row.id) &&
          !consumedIds.has(row.id)
        ) {
          match = row;
          break;
        }
        occurrence += 1;
      }
      if (!match) continue;
      consumedIds.add(match.id);
      this.consumedEvidenceIds.set(sessionId, consumedIds);
      this.removeAttempt(attempt);
      this.notifyDelivered(attempt);
    }
  }

  private notifyDelivered(attempt: StoredAttempt): void {
    this.options.onDelivered?.({
      sessionId: attempt.sessionId,
      input: copyInput(attempt.input),
    });
  }

  private removeAttempt(attempt: StoredAttempt): void {
    const index = this.attempts.indexOf(attempt);
    if (index >= 0) this.attempts.splice(index, 1);
  }
}
