import { batchBytes, encodeBatch, RELAY_MESSAGE_CAP } from "./wire/index.js";

/**
 * Coalesces an uplink's outgoing mux frames (contract v1.13, `?batch=1`): frames pushed within one window leave as a
 * single BATCH message, in push order, never over {@link RELAY_MESSAGE_CAP}. A window that holds one frame sends it as
 * it is, so a lone frame costs no extra bytes. `windowMs` 0 flushes at the end of the current task (a microtask).
 */
export class FrameBatcher {
  readonly #send: (message: Uint8Array<ArrayBuffer>) => void;
  readonly #windowMs: number;
  #frames: Uint8Array<ArrayBuffer>[] = [];
  #frameBytes = 0;
  #scheduled = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(send: (message: Uint8Array<ArrayBuffer>) => void, windowMs = 0) {
    this.#send = send;
    this.#windowMs = windowMs;
  }

  push(frame: Uint8Array<ArrayBuffer>): void {
    if (batchBytes(this.#frames.length + 1, this.#frameBytes + frame.byteLength) > RELAY_MESSAGE_CAP) this.flush();
    this.#frames.push(frame);
    this.#frameBytes += frame.byteLength;
    if (this.#scheduled) return;
    this.#scheduled = true;
    if (this.#windowMs > 0) this.#timer = setTimeout(() => this.flush(), this.#windowMs);
    else queueMicrotask(() => this.flush());
  }

  /** Sends what is queued now; the uplink calls it before closing a socket it still owns. */
  flush(): void {
    this.#reset();
    const frames = this.#frames;
    this.#frames = [];
    this.#frameBytes = 0;
    const [only] = frames;
    if (only === undefined) return;
    this.#send(frames.length === 1 ? only : encodeBatch(frames));
  }

  /** Forgets what is queued: the socket it was for is gone. */
  drop(): void {
    this.#reset();
    this.#frames = [];
    this.#frameBytes = 0;
  }

  #reset(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#scheduled = false;
  }
}
