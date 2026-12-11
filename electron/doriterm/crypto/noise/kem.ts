import { blake2s } from "@noble/hashes/blake2.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";

/**
 * ML-KEM-768 (FIPS 203) from `@noble/post-quantum`, pinned to an exact version and checked against NIST's ACVP vectors
 * (vectors/mlkem768-acvp.json). Nothing here does lattice arithmetic of its own.
 */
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

/** A fresh key pair; `seed` (64 bytes, d || z) fixes it, for test vectors only. */
export const kemKeygen = (seed?: Uint8Array): KemKeyPair => ml_kem768.keygen(seed);

/**
 * Encapsulates to `publicKey`. A key of the wrong length or one that fails FIPS 203's modulus check throws. `message`
 * (32 bytes) fixes the randomness, for test vectors only.
 */
export function kemEncapsulate(publicKey: Uint8Array, message?: Uint8Array): Encapsulation {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(publicKey, message);
  return { ciphertext: cipherText, sharedSecret };
}

/** A ciphertext of the wrong length throws; a modified one yields FIPS 203's implicit-rejection secret. */
export const kemDecapsulate = (ciphertext: Uint8Array, secretKey: Uint8Array): Uint8Array =>
  ml_kem768.decapsulate(ciphertext, secretKey);

/** The id a suite record and a session-pq first message name a static key by: BLAKE2s of the key, first 16 bytes. */
export const kemIdOf = (publicKey: Uint8Array): Uint8Array => blake2s(publicKey).slice(0, KEM_ID_LENGTH);
