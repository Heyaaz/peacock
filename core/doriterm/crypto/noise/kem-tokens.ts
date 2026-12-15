import { TAG_LENGTH } from "./cipher-state.js";
import { KEM_CIPHERTEXT_LENGTH, KEM_PUBLIC_LENGTH, kemDecapsulate, kemEncapsulate, kemKeygen } from "./kem.js";
import type { SymmetricState } from "./symmetric-state.js";

export const SEALED_KEM_KEY_LENGTH = KEM_PUBLIC_LENGTH + TAG_LENGTH;
export const SEALED_KEM_CIPHERTEXT_LENGTH = KEM_CIPHERTEXT_LENGTH + TAG_LENGTH;

export function sendKemKey(state: SymmetricState, seed?: Uint8Array): { sealed: Uint8Array; secretKey: Uint8Array } {
  const pair = kemKeygen(seed);
  return { sealed: state.encryptAndHash(pair.publicKey), secretKey: pair.secretKey };
}

export const receiveKemKey = (state: SymmetricState, sealed: Uint8Array): Uint8Array => state.decryptAndHash(sealed);

export function sendEncapsulation(state: SymmetricState, publicKey: Uint8Array, message?: Uint8Array): Uint8Array {
  const { ciphertext, sharedSecret } = kemEncapsulate(publicKey, message);
  const sealed = state.encryptAndHash(ciphertext);
  state.mixKey(sharedSecret);
  return sealed;
}

export function receiveEncapsulation(state: SymmetricState, sealed: Uint8Array, secretKey: Uint8Array): void {
  state.mixKey(kemDecapsulate(state.decryptAndHash(sealed), secretKey));
}
