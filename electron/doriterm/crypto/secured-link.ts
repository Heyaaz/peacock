import type { SessionKind } from "./kinds.js";
import type { Stream } from "./payloads.js";
import { type ByteLink, CloseCode, closeCodeOf, Listeners, SecureLinkError, type Unsubscribe } from "./link.js";
import {
  MAX_BATCH_BYTES,
  packRecordBatches,
  RecordBatcher,
  type RecordBatcherClock,
  unpackRecordBatch,
} from "./record-batch.js";
import { RecordRing } from "./record-ring.js";
import { type RecordCounters, resumeKeys, type ResumeKeys } from "./resume.js";
import type { EstablishedSession, SessionInfo } from "./session-info.js";
import { acceptResume, type ResumableSession, resumeOn } from "./session-resume.js";
import type { Transport } from "./transport.js";

export const MAX_HELD_BYTES = 4 * 1024 * 1024;
const NORMAL_CLOSE = 1000;
const GOING_AWAY = 1001;
const goingAway = (error: Error): boolean => closeCodeOf(error) === GOING_AWAY;

export interface SecureLink extends ByteLink, SessionInfo {
  sendImmediate?(bytes: Uint8Array): void;
  flush?(): void;
}

export interface SecureSession extends SecureLink {
  readonly recordBatching: boolean;
  sendImmediate(bytes: Uint8Array): void;
  flush(): void;
  readonly closed: boolean;
  readonly link: ByteLink | undefined;
  readonly detached: boolean;
  readonly counters: RecordCounters;
  readonly resumeKeys: ResumeKeys;
  allowResume(): void;
  onDetached(listener: (reason: Error) => void): Unsubscribe;
  onLink(listener: (link: ByteLink) => void): Unsubscribe;
  attached(): Promise<void>;
  lost(reason: Error): boolean;
  abandon(reason: Error): void;
  resume(link: ByteLink, timeoutMs?: number): Promise<void>;
  accept(link: ByteLink, request: Uint8Array, pending?: readonly Uint8Array[]): boolean;
}

export interface SecuredLinkBatchOptions {
  readonly windowMs?: number;
  readonly maxBatchBytes?: number;
  readonly clock?: RecordBatcherClock;
}

export class SecuredLink implements SecureSession, ResumableSession {
  readonly kind: SessionKind;
  readonly remoteStatic: Uint8Array;
  readonly handshakeHash: Uint8Array;
  readonly peerName: string | undefined;
  readonly lanUrls: readonly string[];
  readonly stream: Stream | undefined;
  readonly recordBatching: boolean;
  readonly suite: "hybrid" | undefined;
  readonly suiteRecord: Uint8Array | undefined;
  readonly resumeKeys: ResumeKeys;
  readonly #transport: Transport;
  readonly #maxBatchBytes: number;
  readonly #batcher: RecordBatcher | undefined;
  readonly #data = new Listeners<Uint8Array>();
  readonly #close = new Listeners<Error | undefined>();
  readonly #detach = new Listeners<Error>();
  readonly #links = new Listeners<ByteLink>();
  readonly #ring = new RecordRing();
  readonly #held: Uint8Array[] = [];
  #link: ByteLink | undefined;
  #bound: readonly Unsubscribe[] = [];
  #attached: PromiseWithResolvers<void> | undefined;
  #resumable = false;
  #sent = 0;
  #detachedAt = 0;
  #resumeGeneration = 0;
  #received = 0;
  #heldBytes = 0;
  #draining = false;
  #closed = false;
  #closeError: Error | undefined;

  constructor(
    link: ByteLink,
    transport: Transport,
    info: EstablishedSession,
    batchOptions: SecuredLinkBatchOptions = {},
  ) {
    this.#link = link;
    this.#transport = transport;
    this.kind = info.kind;
    this.remoteStatic = info.remoteStatic;
    this.handshakeHash = info.handshakeHash;
    this.peerName = info.peerName;
    this.lanUrls = info.lanUrls;
    this.stream = info.stream;
    this.recordBatching = info.recordBatching === true;
    this.suite = info.suite;
    this.suiteRecord = info.suiteRecord;
    this.#maxBatchBytes = batchOptions.maxBatchBytes ?? MAX_BATCH_BYTES;
    this.#batcher = this.recordBatching
      ? new RecordBatcher(
          (batch) => {
            if (!this.#closed && this.#link !== undefined) this.#link.send(batch);
          },
          {
            windowMs: batchOptions.windowMs ?? 0,
            maxBatchBytes: this.#maxBatchBytes,
            availableBytes: () => this.#link?.availableWindow?.(),
            ...batchOptions.clock,
          },
        )
      : undefined;
    this.resumeKeys = resumeKeys(info.sessionSecret);
  }

  get closed(): boolean {
    return this.#closed;
  }

  get link(): ByteLink | undefined {
    return this.#link;
  }

  get detached(): boolean {
    return !this.#closed && this.#link === undefined;
  }

  get counters(): RecordCounters {
    return { sent: this.#sent, received: this.#received };
  }

  get resumeGeneration(): number {
    return this.#resumeGeneration;
  }

  advanceResumeGeneration(generation: number): void {
    this.#resumeGeneration = Math.max(this.#resumeGeneration, generation);
  }

  allowResume(): void {
    this.#resumable = true;
  }

  onDetached(listener: (reason: Error) => void): Unsubscribe {
    return this.#detach.add(listener);
  }

  onLink(listener: (link: ByteLink) => void): Unsubscribe {
    return this.#links.add(listener);
  }

  attached(): Promise<void> {
    if (this.#link !== undefined || this.#closed) return Promise.resolve();
    this.#attached ??= Promise.withResolvers<void>();
    return this.#attached.promise;
  }

  send(bytes: Uint8Array): void {
    this.#send(bytes, false);
  }

  sendImmediate(bytes: Uint8Array): void {
    this.#send(bytes, true);
  }

  flush(): void {
    if (!this.#closed && this.#link !== undefined) this.#batcher?.flush();
  }

  #send(bytes: Uint8Array, immediate: boolean): void {
    if (this.#closed) throw new SecureLinkError(undefined, "secure link is closed");
    const records = this.#transport.seal(bytes);
    if (this.#batcher === undefined) {
      for (const record of records) {
        if (this.#closed) return;
        this.#ring.push(record);
        this.#sent += 1;
        if (this.#link === undefined && this.#ring.first > this.#detachedAt) {
          return this.fail(new SecureLinkError(CloseCode.IdleTimeout, "too much data while detached"));
        }
        this.#link?.send(record);
      }
      return;
    }
    for (const record of records) {
      this.#ring.push(record);
      this.#sent += 1;
      if (this.#link === undefined && this.#ring.first > this.#detachedAt) {
        return this.fail(new SecureLinkError(CloseCode.IdleTimeout, "too much data while detached"));
      }
    }
    if (this.#link !== undefined) this.#batcher.push(records, immediate);
  }

  onData(listener: (bytes: Uint8Array) => void): Unsubscribe {
    const unsubscribe = this.#data.add(listener);
    this.#drain();
    return unsubscribe;
  }

  onClose(listener: (error: Error | undefined) => void): Unsubscribe {
    if (!this.#closed) return this.#close.add(listener);
    const error = this.#closeError;
    let active = true;
    queueMicrotask(() => {
      if (active) listener(error);
    });
    return () => {
      active = false;
    };
  }

  close(code?: number, reason?: string): void {
    if (this.#closed) return;
    if (this.#link !== undefined) this.#batcher?.flush();
    const link = this.#link;
    this.#end(undefined);
    link?.close(code, reason);
  }

  hold(bytes: Uint8Array): void {
    this.#enqueue(bytes);
  }

  receive(wireBytes: Uint8Array): void {
    if (this.#closed) return;
    if (!this.recordBatching) {
      this.#openRecord(wireBytes);
      return;
    }
    let records: Uint8Array[];
    try {
      records = unpackRecordBatch(wireBytes, this.#maxBatchBytes);
    } catch (error) {
      this.fail(new SecureLinkError(CloseCode.CryptoFailure, "malformed record batch", { cause: error }));
      return;
    }
    for (const record of records) {
      if (this.#closed) return;
      this.#openRecord(record);
    }
  }

  #openRecord(record: Uint8Array): void {
    let plaintext: Uint8Array;
    try {
      plaintext = this.#transport.open(record);
    } catch (error) {
      this.fail(new SecureLinkError(CloseCode.CryptoFailure, "record failed authentication", { cause: error }));
      return;
    }
    this.#received += 1;
    this.#enqueue(plaintext);
    this.#drain();
  }

  fail(error: SecureLinkError): void {
    if (this.#closed) return;
    const link = this.#link;
    this.#end(error);
    link?.close(error.code, error.message);
  }

  linkClosed(error: Error | undefined, link?: ByteLink): void {
    if (this.#closed) return;
    if (link !== undefined && link !== this.#link) return;
    if (error !== undefined && !goingAway(error) && this.#resumable && this.#link !== undefined) {
      return this.#detachFor(error);
    }
    this.#end(error);
  }

  #end(error: Error | undefined): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#batcher?.clear();
    const code = closeCodeOf(error);
    this.#closeError =
      error === undefined || error instanceof SecureLinkError
        ? error
        : new SecureLinkError(code, error.message, { cause: error });
    this.#unbind();
    this.#link = undefined;
    this.#attached?.resolve();
    this.#held.length = 0;
    this.#heldBytes = 0;
    this.#close.emit(this.#closeError);
  }

  abandon(reason: Error): void {
    if (this.#closed) return;
    const link = this.#link;
    this.#end(reason);
    link?.close(closeCodeOf(reason) ?? CloseCode.IdleTimeout, reason.message);
  }

  lost(reason: Error): boolean {
    if (this.#closed || !this.#resumable) return false;
    const link = this.#link;
    if (link === undefined) return true;
    this.#detachFor(reason);
    link.close(CloseCode.IdleTimeout, reason.message);
    return true;
  }

  resume(link: ByteLink, timeoutMs?: number): Promise<void> {
    return resumeOn(this, link, timeoutMs);
  }

  accept(link: ByteLink, request: Uint8Array, pending: readonly Uint8Array[] = []): boolean {
    return acceptResume(this, link, request, pending);
  }

  replayFrom(sequence: number): readonly Uint8Array[] | undefined {
    return this.#ring.from(sequence);
  }

  sendReplay(link: ByteLink, records: readonly Uint8Array[]): void {
    if (!this.recordBatching) {
      for (const record of records) link.send(record);
      return;
    }
    for (const batch of packRecordBatches(records, this.#maxBatchBytes)) link.send(batch);
  }

  rebind(link: ByteLink, pending: readonly Uint8Array[] = []): void {
    const former = this.#link;
    this.#batcher?.clear();
    this.#unbind();
    this.#link = link;
    for (const record of pending) this.receive(record);
    this.#bound = [
      link.onData((record) => this.receive(record)),
      link.onClose((error) => this.linkClosed(error, link)),
    ];
    former?.close(NORMAL_CLOSE, "resumed on another link");
    this.#links.emit(link);
    this.#attached?.resolve();
    this.#attached = undefined;
  }

  #detachFor(reason: Error): void {
    this.#batcher?.clear();
    this.#unbind();
    this.#link = undefined;
    this.#detachedAt = this.#sent;
    this.#detach.emit(reason);
  }

  #unbind(): void {
    for (const unsubscribe of this.#bound) unsubscribe();
    this.#bound = [];
  }

  #enqueue(bytes: Uint8Array): void {
    if (this.#closed || bytes.byteLength === 0) return;
    this.#held.push(bytes);
    this.#heldBytes += bytes.byteLength;
    if (this.#heldBytes > MAX_HELD_BYTES) this.fail(new SecureLinkError(CloseCode.IdleTimeout, "too much unread data"));
  }

  #drain(): void {
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (!this.#closed && this.#data.size > 0) {
        const chunk = this.#held.shift();
        if (chunk === undefined) break;
        this.#heldBytes -= chunk.byteLength;
        this.#data.emit(chunk);
      }
    } finally {
      this.#draining = false;
    }
  }
}
