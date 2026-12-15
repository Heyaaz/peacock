
export const PASS_BYTES = 58;
export const PASS_VERSION = 1;
export const PROOF_VERSION = 1;
export const PROOF_CONTEXT = "doriface-relay-proof-v1";
export const PROOF_BODY_BYTES = 1 + PASS_BYTES + 32 + 8 + 16;
export const PROOF_BYTES = PROOF_BODY_BYTES + 64;
export const PASS_QUERY = ["pass", "1"] as const;
export const PROOF_QUERY = "proof";

export type ProofRole = "host" | "client";

export interface PassFrame {
  readonly relayNowMs: number;
  readonly pass?: Uint8Array<ArrayBuffer> | undefined;
}

export interface PassFields {
  readonly kid: number;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly hostIdHash: Uint8Array<ArrayBuffer>;
}

export function decodePassPayload(payload: Uint8Array): PassFrame | undefined {
  if (payload.byteLength !== 8 && payload.byteLength !== 8 + PASS_BYTES) return undefined;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const relayNowMs = Number(view.getBigUint64(0));
  return payload.byteLength === 8 ? { relayNowMs } : { relayNowMs, pass: payload.slice(8) };
}

export function passFields(pass: Uint8Array): PassFields | undefined {
  if (pass.byteLength !== PASS_BYTES || pass[0] !== PASS_VERSION) return undefined;
  const view = new DataView(pass.buffer, pass.byteOffset, pass.byteLength);
  return {
    kid: view.getUint8(1),
    issuedAt: view.getUint32(2),
    expiresAt: view.getUint32(6),
    hostIdHash: pass.slice(10, 26),
  };
}

const encoder = new TextEncoder();

function concat(...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

export interface ProofInput {
  readonly pass: Uint8Array;
  readonly signPub: Uint8Array;
  readonly relayOrigin: string;
  readonly role: ProofRole;
  readonly target: string;
  readonly ts: number;
  readonly nonce: Uint8Array;
}

export function proofMessage(input: ProofInput): { readonly body: Uint8Array; readonly message: Uint8Array } {
  const ts = new Uint8Array(8);
  new DataView(ts.buffer).setBigUint64(0, BigInt(Math.floor(input.ts)));
  const body = concat(new Uint8Array([PROOF_VERSION]), input.pass, input.signPub, ts, input.nonce);
  const zero = new Uint8Array([0]);
  const message = concat(
    encoder.encode(PROOF_CONTEXT + input.relayOrigin),
    zero,
    encoder.encode(input.role),
    zero,
    encoder.encode(input.target),
    zero,
    body,
  );
  return { body, message };
}

export function encodeProof(body: Uint8Array, signature: Uint8Array): Uint8Array<ArrayBuffer> {
  return concat(body, signature);
}
