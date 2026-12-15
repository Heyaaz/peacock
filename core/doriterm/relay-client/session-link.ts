import type { SessionClass } from "./admission.js";
import { CloseSignal, Inbox } from "./inbox.js";
import {
  type ByteLink,
  type CloseListener,
  type DataListener,
  LinkClosedError,
  RelayCloseError,
  type Unsubscribe,
} from "./link.js";
import { MAX_SESSION_SEND_BYTES } from "./limits.js";
import { SendWindow } from "./send-window.js";
import {
  ACK_INTERVAL_BYTES,
  CloseCode,
  encodeClose,
  encodeCredit,
  encodeData,
  MAX_UNACKED_BYTES,
} from "./wire/index.js";

export interface SessionTransport {
  sendFrame(frame: Uint8Array<ArrayBuffer>): boolean;
  release(sessionId: number): void;
  answer(sessionId: number, sessionClass: SessionClass | undefined): boolean;
}

export class SessionLink implements ByteLink {
  readonly sessionId: number;
  readonly pairSlot: string | undefined;
  readonly restore: boolean;
  readonly #transport: SessionTransport;
  readonly #inbox: Inbox;
  readonly #closed = new CloseSignal();
  readonly #window = new SendWindow();
  #backlog = 0;
  #creditFlows = false;
  #uncredited = 0;
  #answered = false;
  #class: SessionClass | undefined;

  constructor(sessionId: number, pairSlot: string | undefined, transport: SessionTransport, restore = false) {
    this.sessionId = sessionId;
    this.pairSlot = pairSlot;
    this.restore = restore;
    this.#transport = transport;
    this.#inbox = new Inbox(
      (error) => this.#end(error instanceof Error ? error : new Error(String(error)), true),
      (chunk) => this.#taken(chunk.byteLength),
    );
  }

  get answered(): boolean {
    return this.#answered;
  }

  get sessionClass(): SessionClass | undefined {
    return this.#class;
  }

  classify(sessionClass: SessionClass): void {
    if (!this.#answered) this.#class = sessionClass;
  }

  send(bytes: Uint8Array): Promise<void> {
    if (this.#closed.fired) return Promise.reject(new LinkClosedError(`session ${this.sessionId} is closed`));
    if (bytes.byteLength > MAX_SESSION_SEND_BYTES) {
      const cap = `the relay's ${MAX_SESSION_SEND_BYTES}-byte message cap`;
      return Promise.reject(new RangeError(`${bytes.byteLength} bytes exceed ${cap}`));
    }
    if (!this.#answered) {
      if (!this.#transport.answer(this.sessionId, this.#class)) {
        const refused = new RelayCloseError(CloseCode.RateLimited, "the host's active session cap is full");
        this.#end(refused, true, CloseCode.RateLimited);
        return Promise.reject(refused);
      }
      this.#answered = true;
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const go = (): void => {
      if (this.#transport.sendFrame(encodeData(this.sessionId, bytes))) resolve();
      else reject(new LinkClosedError(`the uplink carrying session ${this.sessionId} is closed`));
    };
    this.#window.admit(bytes.byteLength, go, reject);
    return promise;
  }

  availableWindow(): number | undefined {
    return this.#window.available();
  }

  credited(bytes: number): boolean {
    this.#creditFlows = true;
    this.#reportCredit();
    return this.#window.credit(bytes);
  }

  onData(listener: DataListener): Unsubscribe {
    return this.#inbox.add(listener);
  }

  onClose(listener: CloseListener): Unsubscribe {
    return this.#closed.add(listener);
  }

  close(code: number = CloseCode.Normal, reason = ""): void {
    this.#end(code === CloseCode.Normal ? undefined : new RelayCloseError(code, reason), true, code);
  }

  deliver(payload: Uint8Array): void {
    if (this.#closed.fired) return;
    this.#backlog += payload.byteLength;
    if (this.#backlog > MAX_UNACKED_BYTES) return this.close(CloseCode.IdleTimeout, "session too far behind");
    this.#inbox.push(payload);
  }

  ended(code: number): void {
    this.#end(code === CloseCode.Normal ? undefined : new RelayCloseError(code, "session ended"), false);
  }

  #taken(bytes: number): void {
    this.#backlog -= bytes;
    this.#uncredited += bytes;
    this.#reportCredit();
  }

  #reportCredit(): void {
    if (!this.#creditFlows || this.#closed.fired || this.#uncredited < ACK_INTERVAL_BYTES) return;
    this.#transport.sendFrame(encodeCredit(this.sessionId, this.#uncredited));
    this.#uncredited = 0;
  }

  #end(error: Error | undefined, tellRelay: boolean, code?: number): void {
    if (this.#closed.fired) return;
    if (tellRelay) {
      const sent = code ?? (error === undefined ? CloseCode.Normal : CloseCode.InternalError);
      this.#transport.sendFrame(encodeClose(this.sessionId, sent));
    }
    this.#transport.release(this.sessionId);
    this.#inbox.clear();
    this.#window.drop(new LinkClosedError(`session ${this.sessionId} is closed`));
    this.#closed.fire(error);
  }
}
