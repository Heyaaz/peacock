import type { webcrypto } from "node:crypto";

const ATTEMPTS = 3;

type Curve = "Ed25519" | "X25519";
type CurveUsage = "sign" | "verify" | "deriveBits";

/**
 * Generates a key pair whose private half is non-extractable. WebKit's WebCrypto now and then refuses a fresh Ed25519
 * or X25519 key with OperationError (measured in Playwright's WebKit on Linux: 4 of 400 Ed25519 and 1 of 400 X25519 keys, while
 * import, export, sign and derive never failed), and a browser join that took that as final said "The operation failed
 * for an operation-specific reason" (#3163). Each attempt draws new randomness, so it is tried again; any other error
 * (NotSupportedError: the engine has no such algorithm) is the engine's answer and stands at once.
 */
export async function generateKeyPair(
  subtle: webcrypto.SubtleCrypto,
  algorithm: Curve | { readonly name: Curve },
  usages: readonly CurveUsage[],
): Promise<webcrypto.CryptoKeyPair> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- a retry follows only a refused attempt
      const pair = await subtle.generateKey(algorithm, false, [...usages]);
      if (!("privateKey" in pair)) throw new Error("generateKey returned a single key, not a key pair");
      return pair;
    } catch (error) {
      const refused = error instanceof DOMException && error.name === "OperationError";
      if (!refused || attempt >= ATTEMPTS) throw error;
    }
  }
}
