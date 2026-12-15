import { ACK_INTERVAL_BYTES, SESSION_WINDOW_BYTES } from "./wire/index.js";

interface Waiting {
  readonly bytes: number;
  readonly go: () => void;
  readonly fail: (error: Error) => void;
}

export class SendWindow {
  readonly #limit: number;
  readonly #step: number;
  readonly #waiting: Waiting[] = [];
  readonly #idle = new Set<() => void>();
  #inFlight = 0;
  #enforced = false;

  constructor(limit = SESSION_WINDOW_BYTES, step = ACK_INTERVAL_BYTES) {
    this.#limit = limit;
    this.#step = step;
  }

  admit(bytes: number, go: () => void, fail: (error: Error) => void): void {
    if (this.#waiting.length > 0 || !this.#fits(bytes)) {
      this.#waiting.push({ bytes, go, fail });
      return;
    }
    this.#inFlight += bytes;
    go();
  }

  credit(bytes: number): boolean {
    this.#enforced = true;
    if (bytes > this.#inFlight) return false;
    this.#inFlight -= bytes;
    for (let next = this.#waiting[0]; next !== undefined && this.#fits(next.bytes); next = this.#waiting[0]) {
      this.#waiting.shift();
      this.#inFlight += next.bytes;
      next.go();
    }
    if (this.#waiting.length === 0) for (const wake of this.#idle) wake();
    return true;
  }

  available(): number | undefined {
    if (!this.#enforced) return undefined;
    if (this.#waiting.length > 0) return 0;
    if (this.#inFlight < this.#step) return undefined;
    return Math.max(0, this.#limit - this.#inFlight);
  }

  drained(): Promise<void> {
    if (this.#waiting.length === 0) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    const wake = (): void => {
      this.#idle.delete(wake);
      resolve();
    };
    this.#idle.add(wake);
    return promise;
  }

  drop(error: Error): void {
    const dropped = this.#waiting.splice(0);
    for (const wake of this.#idle) wake();
    for (const waiting of dropped) waiting.fail(error);
  }

  #fits(bytes: number): boolean {
    return !this.#enforced || this.#inFlight < this.#step || this.#inFlight + bytes <= this.#limit;
  }
}
