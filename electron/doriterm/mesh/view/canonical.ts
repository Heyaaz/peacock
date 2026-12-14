import { hashOf, isSigned, parseRecord } from "../records/codec.js";
import type { Signed } from "../records/types.js";
import { kahn } from "./dag.js";

export function canonicalOrder(set: readonly Signed[]): readonly Signed[] {
  const byHash = new Map(set.filter(isSigned).map((record) => [hashOf(record), record]));
  const parents = new Map(
    [...byHash].map(([hash, record]) => [hash, (parseRecord(record)?.prev ?? []).filter((p) => byHash.has(p))]),
  );
  return kahn(parents).flatMap((hash) => byHash.get(hash) ?? []);
}
