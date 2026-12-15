import { batchBytes, encodeBatch, RELAY_MESSAGE_CAP } from "./wire/index.js";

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

  flush(): void {
    this.#reset();
    const frames = this.#frames;
    this.#frames = [];
    this.#frameBytes = 0;
    const [only] = frames;
    if (only === undefined) return;
    this.#send(frames.length === 1 ? only : encodeBatch(frames));
  }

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
