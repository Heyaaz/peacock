import type { SessionKind } from "./kinds.js";
import type { Stream } from "./payloads.js";

export interface SessionInfo {
  readonly kind: SessionKind;
  readonly remoteStatic: Uint8Array;
  readonly handshakeHash: Uint8Array;
  /** Responder, pairing sessions: the device name from message 1. */
  readonly peerName: string | undefined;
  /** Initiator: the host's LAN URLs from message 2 (IP literals). */
  readonly lanUrls: readonly string[];
  /** What the plaintext carries: absent (the hc stream, or a device pairing), `"hc"` or `"mesh"`. */
  readonly stream: Stream | undefined;
  /** True when both peers negotiated Noise-record batching (`"batch":1`) in the handshake. */
  readonly recordBatching?: boolean;
  /** `"hybrid"` when the session's keys came from a hybrid X25519 + ML-KEM-768 kind (contract v1.14); absent: X25519. */
  readonly suite?: "hybrid" | undefined;
  /** Initiator: the host's suite record from message 2, as sent and unverified; the caller checks it (`readSuiteRecord`). */
  readonly suiteRecord?: Uint8Array | undefined;
}

/** What a finished handshake hands the session: its public info plus the secret its resume keys come from. */
export interface EstablishedSession extends SessionInfo {
  readonly sessionSecret: Uint8Array;
}
