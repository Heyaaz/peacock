
const ATTEMPTS = 3;

export type NativeCryptoKey = Parameters<typeof globalThis.crypto.subtle.deriveBits>[1];
type Curve = "Ed25519" | "X25519";
type CurveUsage = "sign" | "verify" | "deriveBits";

export async function generateKeyPair(
  subtle: { generateKey(algorithm: Curve | { readonly name: Curve }, extractable: boolean, usages: CurveUsage[]): Promise<unknown> },
  algorithm: Curve | { readonly name: Curve },
  usages: readonly CurveUsage[],
): Promise<{ readonly privateKey: NativeCryptoKey; readonly publicKey: NativeCryptoKey }> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- a retry follows only a refused attempt
      const pair = await subtle.generateKey(algorithm, false, [...usages]);
      if (typeof pair !== "object" || pair === null || !("privateKey" in pair)) throw new Error("generateKey returned a single key, not a key pair");
      return pair as { readonly privateKey: NativeCryptoKey; readonly publicKey: NativeCryptoKey };
    } catch (error) {
      const refused = error instanceof DOMException && error.name === "OperationError";
      if (!refused || attempt >= ATTEMPTS) throw error;
    }
  }
}
