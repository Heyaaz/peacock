import { type ByteLink, CloseCode, SecureLinkError, type Unsubscribe } from "./link.js";
import {
  decodeResumeAnswer,
  decodeResumeRequest,
  encodeResumeAnswer,
  encodeResumeRequest,
  type RecordCounters,
  RESUME_ANSWER_TIMEOUT_MS,
  type ResumeRequest,
  type ResumeKeys,
} from "./resume.js";

export interface ResumableSession {
  readonly closed: boolean;
  readonly detached: boolean;
  readonly resumeKeys: ResumeKeys;
  readonly counters: RecordCounters;
  readonly resumeGeneration: number;
  advanceResumeGeneration(generation: number): void;
  replayFrom(sequence: number): readonly Uint8Array[] | undefined;
  sendReplay(link: ByteLink, records: readonly Uint8Array[]): void;
  rebind(link: ByteLink, pending: readonly Uint8Array[]): void;
}

const NORMAL_CLOSE = 1000;
const NOT_SUBSCRIBED: Unsubscribe = () => undefined;

interface Opened {
  readonly first: Uint8Array;
  readonly drain: () => Uint8Array[];
}

function open(link: ByteLink, request: Uint8Array, timeoutMs: number): Promise<Opened> {
  return new Promise((resolve, reject) => {
    const later: Uint8Array[] = [];
    let first: Uint8Array | undefined;
    let done = false;
    let unsubscribeData: Unsubscribe = NOT_SUBSCRIBED;
    let unsubscribeClose: Unsubscribe = NOT_SUBSCRIBED;
    const drain = (): Uint8Array[] => {
      unsubscribeData();
      unsubscribeClose();
      return later.splice(0);
    };
    const fail = (error: Error): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      drain();
      link.close(CloseCode.IdleTimeout, error.message);
      reject(error);
    };
    const timer = setTimeout(
      () => fail(new SecureLinkError(CloseCode.IdleTimeout, "no resume answer in time")),
      timeoutMs,
    );
    unsubscribeData = link.onData((bytes) => {
      if (first !== undefined) return void later.push(bytes);
      first = bytes;
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribeClose();
      resolve({ first, drain });
    });
    unsubscribeClose = link.onClose((error) =>
      fail(error ?? new SecureLinkError(undefined, "the link closed before the resume was answered")),
    );
    try {
      link.send(request);
    } catch (error) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

function joinable(
  mine: RecordCounters,
  peer: RecordCounters,
  replay: readonly Uint8Array[] | undefined,
): replay is readonly Uint8Array[] {
  return peer.sent >= mine.received && peer.received <= mine.sent && replay !== undefined;
}

export async function resumeOn(
  session: ResumableSession,
  link: ByteLink,
  timeoutMs = RESUME_ANSWER_TIMEOUT_MS,
): Promise<void> {
  if (session.closed || !session.detached) {
    link.close(NORMAL_CLOSE, "nothing to resume");
    throw new SecureLinkError(undefined, "the session is not detached");
  }
  const mine = session.counters;
  const request: ResumeRequest = { ...mine, generation: session.resumeGeneration + 1 };
  session.advanceResumeGeneration(request.generation);
  const { first, drain } = await open(link, encodeResumeRequest(session.resumeKeys, request), timeoutMs);
  const answer = decodeResumeAnswer(session.resumeKeys, request, first);
  if (answer === undefined) {
    drain();
    link.close(CloseCode.CryptoFailure, "not a resume answer");
    throw new SecureLinkError(CloseCode.CryptoFailure, "the host's answer was not a resume answer for this session");
  }
  const replay = session.replayFrom(answer.received);
  if (session.closed || !session.detached || !joinable(mine, answer, replay)) {
    drain();
    link.close(CloseCode.ResumeRefused, "positions do not meet");
    throw new SecureLinkError(CloseCode.ResumeRefused, "the host's position cannot be joined to this session's");
  }
  session.sendReplay(link, replay);
  session.rebind(link, drain());
}

export function acceptResume(
  session: ResumableSession,
  link: ByteLink,
  request: Uint8Array,
  pending: readonly Uint8Array[] = [],
): boolean {
  if (session.closed) return false;
  const theirs = decodeResumeRequest(session.resumeKeys, request);
  if (theirs === undefined || theirs.generation <= session.resumeGeneration) return false;
  session.advanceResumeGeneration(theirs.generation);
  const mine = session.counters;
  const replay = session.replayFrom(theirs.received);
  if (!joinable(mine, theirs, replay)) return false;
  link.send(encodeResumeAnswer(session.resumeKeys, theirs, mine));
  session.sendReplay(link, replay);
  session.rebind(link, pending);
  return true;
}
