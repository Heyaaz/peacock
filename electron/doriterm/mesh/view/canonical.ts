import { hashOf, isSigned, parseRecord } from "../records/codec.js";
import type { Signed } from "../records/types.js";
import { kahn } from "./dag.js";

/**
 * Kahn's topological order of `set`, smallest hash first among ready records; prev outside the set is ignored, and
 * so is an element that is not a record at all.
 */
export function canonicalOrder(set: readonly Signed[]): readonly Signed[] {
  const byHash = new Map(set.filter(isSigned).map((record) => [hashOf(record), record]));
  const parents = new Map(
    [...byHash].map(([hash, record]) => [hash, (parseRecord(record)?.prev ?? []).filter((p) => byHash.has(p))]),
  );
  return kahn(parents).flatMap((hash) => byHash.get(hash) ?? []);
}
