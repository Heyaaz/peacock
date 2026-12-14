import { ristretto255, ristretto255_hasher } from "@noble/curves/ed25519.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8 } from "./encoding.js";

export const CPACE_SUITE = "CPACE-RISTR255-SHA512";

const DSI = utf8("CPaceRistretto255");
const DSI_ISK = utf8("CPaceRistretto255_ISK");
const S_IN_BYTES = 128;
const EMPTY = new Uint8Array(0);

type Point = ReturnType<typeof ristretto255.Point.fromBytes>;

export function prependLen(data: Uint8Array): Uint8Array {
  const length: number[] = [];
  let rest = data.byteLength;
  do {
    const low = rest & 0x7f;
    rest >>>= 7;
    length.push(rest === 0 ? low : low | 0x80);
  } while (rest !== 0);
  return concatBytes(Uint8Array.from(length), data);
}

export const lvCat = (...fields: readonly Uint8Array[]): Uint8Array => concatBytes(...fields.map(prependLen));

export function generatorString(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array): Uint8Array {
  const zpad = Math.max(0, S_IN_BYTES - prependLen(prs).byteLength - prependLen(DSI).byteLength - 1);
  return lvCat(DSI, prs, new Uint8Array(zpad), ci, sid);
}

export function cpaceGenerator(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array): Point {
  const derive = ristretto255_hasher.deriveToCurve;
  if (derive === undefined) throw new Error("this @noble/curves has no ristretto255 element derivation");
  return derive(sha512(generatorString(prs, ci, sid)));
}

const scalarOf = (bytes: Uint8Array): bigint => bytes.reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n);

export function sampleScalar(
  random: (bytes: Uint8Array) => Uint8Array = (bytes) => {
    const buf = new Uint8Array(bytes.byteLength);
    crypto.getRandomValues(buf);
    bytes.set(buf);
    return bytes;
  },
): bigint {
  const bytes = random(new Uint8Array(32));
  bytes[31] = (bytes[31] ?? 0) & 0x0f;
  const scalar = scalarOf(bytes);
  return scalar === 0n ? sampleScalar(random) : scalar;
}

export function scalarMultVfy(scalar: bigint, encoded: Uint8Array): Uint8Array {
  let point: Point;
  try {
    point = ristretto255.Point.fromBytes(encoded);
  } catch (error) {
    throw new CpaceError("the peer's CPace share is not a ristretto255 encoding", { cause: error });
  }
  if (point.is0()) throw new CpaceError("the peer's CPace share is the identity");
  const shared = point.multiply(scalar);
  if (shared.is0()) throw new CpaceError("the CPace secret point is the identity");
  return shared.toBytes();
}

export const cpaceIsk = (
  sid: Uint8Array,
  k: Uint8Array,
  ya: Uint8Array,
  ada: Uint8Array,
  yb: Uint8Array,
  adb: Uint8Array,
): Uint8Array => sha512(concatBytes(lvCat(DSI_ISK, sid, k), lvCat(ya, ada), lvCat(yb, adb)));

export class CpaceError extends Error {
  override readonly name = "CpaceError";
}

export interface CpaceInputs {
  readonly prs: Uint8Array;
  readonly ci: Uint8Array;
  readonly sid: Uint8Array;
}

export interface CpaceTestOptions {
  readonly scalar?: bigint;
}

export function assertCpaceShare(share: Uint8Array): void {
  scalarMultVfy(1n, share);
}

export function cpaceInitiate(
  inputs: CpaceInputs,
  options: CpaceTestOptions = {},
): { readonly share: Uint8Array; finish(peerShare: Uint8Array): Uint8Array } {
  const scalar = options.scalar ?? sampleScalar();
  const share = cpaceGenerator(inputs.prs, inputs.ci, inputs.sid).multiply(scalar).toBytes();
  return {
    share,
    finish: (peerShare) => cpaceIsk(inputs.sid, scalarMultVfy(scalar, peerShare), share, EMPTY, peerShare, EMPTY),
  };
}

export function cpaceRespond(
  inputs: CpaceInputs,
  peerShare: Uint8Array,
  options: CpaceTestOptions = {},
): { readonly share: Uint8Array; readonly isk: Uint8Array } {
  assertCpaceShare(peerShare);
  const scalar = options.scalar ?? sampleScalar();
  const share = cpaceGenerator(inputs.prs, inputs.ci, inputs.sid).multiply(scalar).toBytes();
  const k = scalarMultVfy(scalar, peerShare);
  return { share, isk: cpaceIsk(inputs.sid, k, peerShare, EMPTY, share, EMPTY) };
}
