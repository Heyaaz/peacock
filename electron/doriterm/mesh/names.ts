
export { checkName, idShaped } from "../crypto/index.js";

export const FALLBACK_LENGTHS = [4, 8, 12] as const;

export const fallbacks = (name: string, hostId: string): readonly string[] =>
  FALLBACK_LENGTHS.map((k) => `${name.slice(0, 31 - k)}-${hostId.slice(0, k)}`);
