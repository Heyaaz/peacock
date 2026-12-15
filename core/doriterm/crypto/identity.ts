import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base32Encode, concatBytes, utf8 } from "./encoding.js";

export interface KeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export interface HostIdentity {
  readonly hostId: string;
  readonly sign: KeyPair;
  readonly noise: KeyPair;
}

export const generateX25519 = (): KeyPair => x25519.keygen();
export const x25519FromSecret = (secretKey: Uint8Array): KeyPair => ({
  publicKey: x25519.getPublicKey(secretKey),
  secretKey,
});

export const generateEd25519 = (): KeyPair => ed25519.keygen();
export const ed25519FromSecret = (secretKey: Uint8Array): KeyPair => ({
  publicKey: ed25519.getPublicKey(secretKey),
  secretKey,
});

export const hostIdOf = (signPub: Uint8Array): string => base32Encode(sha256(signPub).subarray(0, 16));

export function fingerprintOf(noiseStaticPub: Uint8Array): string {
  const hex = Array.from(sha256(noiseStaticPub).subarray(0, 20), (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
  return Array.from({ length: 10 }, (_, i) => hex.slice(i * 4, i * 4 + 4)).join(" ");
}

export function hostIdentityFromSecrets(signSecret: Uint8Array, noiseSecret: Uint8Array): HostIdentity {
  const sign = ed25519FromSecret(signSecret);
  return { hostId: hostIdOf(sign.publicKey), sign, noise: x25519FromSecret(noiseSecret) };
}

export function generateHostIdentity(): HostIdentity {
  return hostIdentityFromSecrets(generateEd25519().secretKey, generateX25519().secretKey);
}

export const prologueFor = (hostId: string, kind: number, extra: Uint8Array = new Uint8Array(0)): Uint8Array =>
  concatBytes(utf8("doriface/1"), utf8(hostId), Uint8Array.of(kind), extra);
