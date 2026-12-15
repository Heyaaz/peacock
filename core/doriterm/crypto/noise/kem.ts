import { blake2s } from "@noble/hashes/blake2.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

export const KEM_PUBLIC_LENGTH = 1184;
export const KEM_CIPHERTEXT_LENGTH = 1088;
export const KEM_ID_LENGTH = 16;

export interface KemKeyPair {
  readonly publicKey: Uint8Array;
  readonly secretKey: Uint8Array;
}

export interface Encapsulation {
  readonly ciphertext: Uint8Array;
  readonly sharedSecret: Uint8Array;
}

export const kemKeygen = (seed?: Uint8Array): KemKeyPair => ml_kem768.keygen(seed);

export function kemEncapsulate(publicKey: Uint8Array, message?: Uint8Array): Encapsulation {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(publicKey, message);
  return { ciphertext: cipherText, sharedSecret };
}

export const kemDecapsulate = (ciphertext: Uint8Array, secretKey: Uint8Array): Uint8Array =>
  ml_kem768.decapsulate(ciphertext, secretKey);

export const kemIdOf = (publicKey: Uint8Array): Uint8Array => blake2s(publicKey).slice(0, KEM_ID_LENGTH);
