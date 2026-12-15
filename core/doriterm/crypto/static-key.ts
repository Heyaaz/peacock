import { x25519 } from "@noble/curves/ed25519.js";
import { generateKeyPair } from "./generate-key-pair.js";
import type { KeyPair } from "./identity.js";
import type { NativeCryptoKey } from "./generate-key-pair.js";

export interface StaticKey {
  readonly publicKey: Uint8Array;
  dh(remotePublic: Uint8Array): Promise<Uint8Array>;
}

export const rawStaticKey = (pair: KeyPair): StaticKey => ({
  publicKey: pair.publicKey,
  dh: async (remotePublic) => x25519.getSharedSecret(pair.secretKey, remotePublic),
});

const X25519 = { name: "X25519" } as const;

export async function supportsWebCryptoX25519(): Promise<boolean> {
  try {
    const { staticKey } = await generateWebCryptoStaticKey();
    await staticKey.dh(x25519.getPublicKey(x25519.utils.randomSecretKey()));
    return true;
  } catch {
    return false;
  }
}

export function webCryptoStaticKey(privateKey: NativeCryptoKey, publicKey: Uint8Array): StaticKey {
  return {
    publicKey,
    async dh(remotePublic) {
      const peer = await crypto.subtle.importKey("raw", Uint8Array.from(remotePublic), X25519, true, []);
      const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: peer }, privateKey, 256));
      if (shared.every((byte) => byte === 0)) throw new Error("X25519 produced an all-zero shared secret");
      return shared;
    },
  };
}

export async function generateWebCryptoStaticKey(): Promise<{
  readonly privateKey: NativeCryptoKey;
  readonly staticKey: StaticKey;
}> {
  const pair = await generateKeyPair(crypto.subtle, X25519, ["deriveBits"]);
  const publicKey = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { privateKey: pair.privateKey, staticKey: webCryptoStaticKey(pair.privateKey, publicKey) };
}
