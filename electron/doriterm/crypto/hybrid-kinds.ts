import { bytesEqual, concatBytes } from "./encoding.js";
import { prologueFor } from "./identity.js";
import { SHARE_LENGTH, SID_LENGTH } from "./kinds.js";
import type { Pattern } from "./noise/handshake.js";
import { KEM_ID_LENGTH, kemIdOf, type KemKeyPair } from "./noise/kem.js";
import { SEALED_KEM_CIPHERTEXT_LENGTH } from "./noise/kem-tokens.js";
import { PayloadError } from "./payloads.js";
import { SUITE_RECORD_LENGTH, SUITE_RECORD_MAX } from "./suite-record.js";

/** The hybrid session kinds (contract v1.14 "Post-quantum key exchange"), kept apart from the X25519 kinds. */
export const HybridKind = { SessionPq: 0x05, PairCodePq: 0x06, PairLinkPq: 0x07, SessionPqEph: 0x08 } as const;
export type HybridKind = (typeof HybridKind)[keyof typeof HybridKind];

export const HYBRID_PATTERNS: Readonly<Record<HybridKind, Pattern>> = {
  [HybridKind.SessionPq]: "IKhfsskem",
  [HybridKind.PairCodePq]: "IKpsk2hfs",
  [HybridKind.PairLinkPq]: "IKpsk2hfs",
  [HybridKind.SessionPqEph]: "IKhfs",
};

/** Inclusive byte bounds of a client's first message, kind byte included (contract v1.14 "Message sizes"). */
export const HYBRID_FIRST_BOUNDS: Readonly<Record<HybridKind, readonly [number, number]>> = {
  [HybridKind.SessionPq]: [2425, 6769],
  [HybridKind.PairCodePq]: [1364, 1601],
  [HybridKind.PairLinkPq]: [1316, 1553],
  [HybridKind.SessionPqEph]: [1305, 1553],
};

/** The host's message 2 of a hybrid kind: an ephemeral key, \`ekem1\`, then the payload with its suite record and tag. */
const REPLY_MIN = 32 + SEALED_KEM_CIPHERTEXT_LENGTH + SUITE_RECORD_LENGTH + 16;
const REPLY_MAX = 32 + SEALED_KEM_CIPHERTEXT_LENGTH + 256 + SUITE_RECORD_MAX + 16;

export const isHybridKind = (byte: number | undefined): byte is HybridKind =>
  byte === HybridKind.SessionPq ||
  byte === HybridKind.PairCodePq ||
  byte === HybridKind.PairLinkPq ||
  byte === HybridKind.SessionPqEph;

export type HybridFirstMessage =
  | { readonly kind: typeof HybridKind.SessionPq; readonly kemId: Uint8Array; readonly noise: Uint8Array }
  | {
      readonly kind: typeof HybridKind.PairCodePq;
      readonly sid: Uint8Array;
      readonly ya: Uint8Array;
      readonly noise: Uint8Array;
    }
  | { readonly kind: typeof HybridKind.PairLinkPq | typeof HybridKind.SessionPqEph; readonly noise: Uint8Array };

/** Splits a hybrid first message by its kind byte; a kind that is not hybrid or a size outside its bounds throws. */
export function splitHybridFirstMessage(bytes: Uint8Array): HybridFirstMessage {
  const kind = bytes[0];
  if (!isHybridKind(kind)) throw new PayloadError("not a hybrid session kind");
  const [min, max] = HYBRID_FIRST_BOUNDS[kind];
  if (bytes.byteLength < min || bytes.byteLength > max) throw new PayloadError("first message outside its size bounds");
  if (kind === HybridKind.SessionPq) {
    return { kind, kemId: bytes.subarray(1, 1 + KEM_ID_LENGTH), noise: bytes.subarray(1 + KEM_ID_LENGTH) };
  }
  if (kind === HybridKind.PairCodePq) {
    const sid = bytes.subarray(1, 1 + SID_LENGTH);
    const ya = bytes.subarray(1 + SID_LENGTH, 1 + SID_LENGTH + SHARE_LENGTH);
    return { kind, sid, ya, noise: bytes.subarray(1 + SID_LENGTH + SHARE_LENGTH) };
  }
  return { kind, noise: bytes.subarray(1) };
}

/** The Noise prologue of a hybrid kind: the kemId for session-pq, the CPace sid and share for pair-code-pq. */
export function hybridPrologue(hostId: string, message: HybridFirstMessage): Uint8Array {
  if (message.kind === HybridKind.SessionPq) return prologueFor(hostId, message.kind, message.kemId);
  if (message.kind === HybridKind.PairCodePq)
    return prologueFor(hostId, message.kind, concatBytes(message.sid, message.ya));
  return prologueFor(hostId, message.kind);
}

/** Checks the host's first message size for a hybrid \`kind\`: pair-code-pq carries a 32-byte share before message 2. */
export function checkHybridReplySize(kind: HybridKind, bytes: Uint8Array): void {
  const share = kind === HybridKind.PairCodePq ? SHARE_LENGTH : 0;
  if (bytes.byteLength < share + REPLY_MIN || bytes.byteLength > share + REPLY_MAX) {
    throw new PayloadError("the host's reply is outside its size bounds");
  }
}

/**
 * The static ML-KEM key a session-pq first message names, among the keys the host holds (at most the current and the
 * previous one): found by id, with no trial decapsulation. Undefined means close with 4414.
 */
export const kemKeyFor = (kemId: Uint8Array, held: readonly KemKeyPair[]): KemKeyPair | undefined =>
  held.find((pair) => bytesEqual(kemIdOf(pair.publicKey), kemId));
