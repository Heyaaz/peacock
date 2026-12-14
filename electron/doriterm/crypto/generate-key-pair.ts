import type { webcrypto } from "node:crypto";

const ATTEMPTS = 3;

type Curve = "Ed25519" | "X25519";
type CurveUsage = "sign" | "verify" | "deriveBits";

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
