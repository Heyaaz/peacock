import { ed25519 } from "@noble/curves/ed25519.js";

import { RELEASE_PUBLIC_KEYS } from "./release-keys.js";

export { RELEASE_PUBLIC_KEYS };

const decode = (text: string, length: number): Uint8Array | null => {
  const trimmed = text.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return null;
  const bytes = Uint8Array.from(atob(trimmed), (char) => char.charCodeAt(0));
  return bytes.length === length ? bytes : null;
};

const encode = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes));

export const releasePublicKey = (secretKey: Uint8Array): string => encode(ed25519.getPublicKey(secretKey));

export const signRelease = (message: Uint8Array, secretKey: Uint8Array): string =>
  `${encode(ed25519.sign(message, secretKey))}\n`;

export function verifyRelease(
  message: Uint8Array,
  signature: string,
  trusted: readonly string[] = RELEASE_PUBLIC_KEYS,
): boolean {
  const sig = decode(signature, 64);
  if (sig === null) return false;
  return trusted.some((key) => {
    const publicKey = decode(key, 32);
    if (publicKey === null) return false;
    try {
      return ed25519.verify(sig, message, publicKey);
    } catch (error) {
      if (error instanceof Error) return false;
      throw error;
    }
  });
}

export function parseReleaseSecret(text: string): Uint8Array {
  const secret = decode(text, 32);
  if (secret === null) throw new Error("the release signing key is not base64 of 32 bytes");
  return secret;
}
