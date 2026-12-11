import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesEqual, concatBytes, utf8 } from "./encoding.js";
import { ed25519FromSecret, hostIdOf } from "./identity.js";
import { KEM_ID_LENGTH, KEM_PUBLIC_LENGTH, kemIdOf } from "./noise/kem.js";

/**
 * A host's suite record (contract v1.14 "Post-quantum key exchange"): fixed binary, signed with the host's Ed25519
 * signing key, carrying that key so a paired device verifies it against the hostId it already stores.
 */
export interface SuiteRecord {
  readonly hostId: string;
  readonly signPub: Uint8Array;
  readonly seq: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly suites: { readonly x25519: boolean; readonly hybrid: boolean };
  readonly requireHybrid: boolean;
  readonly kemId: Uint8Array;
  readonly kemKey: Uint8Array;
}

/** What a host signs: the key fields \`signPub\` and \`kemId\` are derived from its secrets, never given. */
export type SuiteRecordInput = Omit<SuiteRecord, "signPub" | "kemId">;

export type SuiteRecordRefusal = "length" | "version" | "host" | "signature" | "fields" | "kem-id" | "stale";
export type SuiteRecordResult =
  | { readonly ok: true; readonly record: SuiteRecord }
  | { readonly ok: false; readonly reason: SuiteRecordRefusal };

const VERSION = 1;
const HOST_ID_LENGTH = 26;
const SIGNATURE_LENGTH = 64;
const SIGNED_LABEL = utf8("doriterm suite record v1");
const MAX_LIFETIME_MS = 35 * 86_400_000;
const X25519_BIT = 0b01;
const HYBRID_BIT = 0b10;

const at = {
  hostId: 1,
  signPub: 27,
  seq: 59,
  issuedAt: 67,
  expiresAt: 75,
  suites: 83,
  require: 84,
  kemId: 85,
} as const;
const KEM_KEY_AT = at.kemId + KEM_ID_LENGTH;
const BODY_LENGTH = KEM_KEY_AT + KEM_PUBLIC_LENGTH;

/** 1349 bytes: the record has one fixed layout. */
export const SUITE_RECORD_LENGTH = BODY_LENGTH + SIGNATURE_LENGTH;
/** The most a record may take on the wire; a message 2 bound counts it at this size. */
export const SUITE_RECORD_MAX = 1536;

const refuse = (reason: SuiteRecordRefusal): SuiteRecordResult => ({ ok: false, reason });
const safe = (value: bigint | undefined): value is bigint =>
  value !== undefined && value <= BigInt(Number.MAX_SAFE_INTEGER);

const u64 = (value: number): Uint8Array => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value), true);
  return bytes;
};

export function encodeSuiteRecord(input: SuiteRecordInput, signSecret: Uint8Array): Uint8Array {
  const hostId = utf8(input.hostId);
  if (hostId.byteLength !== HOST_ID_LENGTH) throw new RangeError("a hostId is 26 ASCII characters");
  const suites = (input.suites.x25519 ? X25519_BIT : 0) | (input.suites.hybrid ? HYBRID_BIT : 0);
  const body = concatBytes(
    Uint8Array.of(VERSION),
    hostId,
    ed25519FromSecret(signSecret).publicKey,
    u64(input.seq),
    u64(input.issuedAt),
    u64(input.expiresAt),
    Uint8Array.of(suites, input.requireHybrid ? 1 : 0),
    kemIdOf(input.kemKey),
    input.kemKey,
  );
  if (body.byteLength !== BODY_LENGTH) throw new RangeError("an ML-KEM-768 public key is 1184 bytes");
  return concatBytes(body, ed25519.sign(concatBytes(SIGNED_LABEL, body), signSecret));
}

/**
 * Reads a record for the host a device knows as \`expect.hostId\`. It is refused unless its signing key hashes to that
 * hostId and the record names it, the signature verifies under that key, its fields keep the contract, its kemId is its
 * key's id, and its seq is not below \`expect.minSeq\`, the last one this device accepted.
 */
export function readSuiteRecord(
  bytes: Uint8Array,
  expect: { readonly hostId: string; readonly minSeq?: number | undefined },
): SuiteRecordResult {
  if (bytes.byteLength !== SUITE_RECORD_LENGTH) return refuse("length");
  if (bytes[0] !== VERSION) return refuse("version");
  const body = bytes.subarray(0, BODY_LENGTH);
  const signPub = bytes.slice(at.signPub, at.seq);
  const hostId = new TextDecoder().decode(bytes.subarray(at.hostId, at.signPub));
  if (hostIdOf(signPub) !== expect.hostId || hostId !== expect.hostId) return refuse("host");
  if (!ed25519.verify(bytes.subarray(BODY_LENGTH), concatBytes(SIGNED_LABEL, body), signPub))
    return refuse("signature");

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const [seq, issuedAt, expiresAt] = [at.seq, at.issuedAt, at.expiresAt].map((offset) =>
    view.getBigUint64(offset, true),
  );
  const suites = bytes[at.suites] ?? 0;
  const require = bytes[at.require] ?? 0;
  if (!safe(seq) || !safe(issuedAt) || !safe(expiresAt)) return refuse("fields");
  if (expiresAt <= issuedAt || expiresAt - issuedAt > BigInt(MAX_LIFETIME_MS)) return refuse("fields");
  if (suites === 0 || (suites & ~(X25519_BIT | HYBRID_BIT)) !== 0) return refuse("fields");
  if (require > 1 || (require === 1 && (suites & HYBRID_BIT) === 0)) return refuse("fields");

  const kemId = bytes.slice(at.kemId, KEM_KEY_AT);
  const kemKey = bytes.slice(KEM_KEY_AT, BODY_LENGTH);
  if (!bytesEqual(kemIdOf(kemKey), kemId)) return refuse("kem-id");
  if (expect.minSeq !== undefined && Number(seq) < expect.minSeq) return refuse("stale");
  return {
    ok: true,
    record: {
      hostId,
      signPub,
      seq: Number(seq),
      issuedAt: Number(issuedAt),
      expiresAt: Number(expiresAt),
      suites: { x25519: (suites & X25519_BIT) !== 0, hybrid: (suites & HYBRID_BIT) !== 0 },
      requireHybrid: require === 1,
      kemId,
      kemKey,
    },
  };
}

/** A record's static ML-KEM key may serve a session-pq dial only before the record expires. */
export const usableForSessionPq = (record: SuiteRecord, now: number): boolean => now < record.expiresAt;
