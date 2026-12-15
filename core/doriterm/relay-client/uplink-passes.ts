import type { Unsubscribe } from "./link.js";
import type { RelayProofs } from "./pass-book.js";
import { isOpen } from "./socket.js";
import { CloseCode, decodePassPayload, encodePassRequest, PASS_QUERY, PROOF_QUERY } from "./wire/index.js";

const RETRY_MIN_MS = 65_000;
const RETRY_JITTER_MS = 10_000;
const REGISTRATION_MIN_MS = 30_000;
const REGISTRATION_JITTER_MS = 30_000;

export class UplinkPasses {
  readonly #proofs: RelayProofs;
  readonly #relayOrigin: string;
  readonly #hostId: string;
  readonly #random: () => number;
  readonly #stopWant: Unsubscribe;
  #socket: WebSocket | undefined;
  #served = false;
  #deferred = false;
  #proof: string | undefined;
  #retry: ReturnType<typeof setTimeout> | undefined;

  constructor(proofs: RelayProofs, relayOrigin: string, hostId: string, random: () => number) {
    this.#proofs = proofs;
    this.#relayOrigin = relayOrigin;
    this.#hostId = hostId;
    this.#random = random;
    this.#stopWant = proofs.onWant((origin) => {
      if (origin === relayOrigin) this.request();
    });
  }

  attemptUrl(base: string): string {
    const url = new URL(base);
    url.searchParams.set(...PASS_QUERY);
    const proof = this.#proofs.proof("host", this.#hostId, this.#relayOrigin);
    this.#proof = proof;
    if (proof !== undefined) url.searchParams.set(PROOF_QUERY, proof);
    return url.toString();
  }

  attempting(socket: WebSocket): void {
    this.#socket = socket;
    this.#served = false;
    clearTimeout(this.#retry);
  }

  challenged(): void {
    if (this.#proof !== undefined) this.#proofs.accepted(this.#relayOrigin);
  }

  frame(payload: Uint8Array): boolean {
    const decoded = decodePassPayload(payload);
    if (decoded === undefined) return false;
    this.#served = true;
    this.#proofs.received(this.#relayOrigin, decoded);
    this.#schedule(this.#deferred ? 0 : this.#jittered());
    this.#deferred = false;
    return true;
  }

  request(): void {
    if (!this.#served) {
      this.#deferred = true;
      return;
    }
    this.#schedule(0);
  }

  reconnectDelay(code: number): number | undefined {
    if (code === CloseCode.PassRefused && this.#proof !== undefined) {
      this.#proofs.refused(this.#relayOrigin, this.#proof);
      return 0;
    }
    if (code === CloseCode.RateLimited && this.#proof === undefined) {
      return REGISTRATION_MIN_MS + Math.round(this.#random() * REGISTRATION_JITTER_MS);
    }
    return undefined;
  }

  stop(): void {
    clearTimeout(this.#retry);
    this.#stopWant();
  }

  #jittered(): number {
    return RETRY_MIN_MS + Math.round(this.#random() * RETRY_JITTER_MS);
  }

  #schedule(delayMs: number): void {
    clearTimeout(this.#retry);
    this.#retry = setTimeout(() => {
      const socket = this.#socket;
      if (socket === undefined || !isOpen(socket)) return;
      if (delayMs === 0 || this.#proofs.wantsPass(this.#relayOrigin)) socket.send(encodePassRequest());
      this.#schedule(this.#jittered());
    }, delayMs);
  }
}
