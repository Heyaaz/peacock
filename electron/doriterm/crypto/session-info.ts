import type { SessionKind } from "./kinds.js";
import type { Stream } from "./payloads.js";

export interface SessionInfo {
  readonly kind: SessionKind;
  readonly remoteStatic: Uint8Array;
  readonly handshakeHash: Uint8Array;
  readonly peerName: string | undefined;
  readonly lanUrls: readonly string[];
  readonly stream: Stream | undefined;
  readonly recordBatching?: boolean;
  readonly suite?: "hybrid" | undefined;
  readonly suiteRecord?: Uint8Array | undefined;
}

export interface EstablishedSession extends SessionInfo {
  readonly sessionSecret: Uint8Array;
}
