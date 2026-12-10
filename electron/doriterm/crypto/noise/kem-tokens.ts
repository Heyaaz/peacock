import { TAG_LENGTH } from "./cipher-state.js";
import { KEM_CIPHERTEXT_LENGTH, KEM_PUBLIC_LENGTH, kemDecapsulate, kemEncapsulate, kemKeygen } from "./kem.js";
import type { SymmetricState } from "./symmetric-state.js";

/** An ML-KEM public key as `e1` puts it on the wire. */
export const SEALED_KEM_KEY_LENGTH = KEM_PUBLIC_LENGTH + TAG_LENGTH;
/** An ML-KEM ciphertext as `skem` and `ekem1` put it on the wire. */
export const SEALED_KEM_CIPHERTEXT_LENGTH = KEM_CIPHERTEXT_LENGTH + TAG_LENGTH;

/** `e1`, sending: a fresh ML-KEM key pair whose public key goes out encrypted and hashed; the secret stays here. */
export function sendKemKey(state: SymmetricState, seed?: Uint8Array): { sealed: Uint8Array; secretKey: Uint8Array } {
  const pair = kemKeygen(seed);
  return { sealed: state.encryptAndHash(pair.publicKey), secretKey: pair.secretKey };
}

/** `e1`, receiving: the peer's ML-KEM public key. */
export const receiveKemKey = (state: SymmetricState, sealed: Uint8Array): Uint8Array => state.decryptAndHash(sealed);

/** `skem` and `ekem1`, sending: encapsulates to `publicKey`, sends the ciphertext encrypted and hashed, mixes the secret. */
export function sendEncapsulation(state: SymmetricState, publicKey: Uint8Array, message?: Uint8Array): Uint8Array {
  const { ciphertext, sharedSecret } = kemEncapsulate(publicKey, message);
  const sealed = state.encryptAndHash(ciphertext);
  state.mixKey(sharedSecret);
  return sealed;
}

/** `skem` and `ekem1`, receiving: decapsulates with `secretKey` and mixes the secret into the chaining key. */
export function receiveEncapsulation(state: SymmetricState, sealed: Uint8Array, secretKey: Uint8Array): void {
  state.mixKey(kemDecapsulate(state.decryptAndHash(sealed), secretKey));
}
