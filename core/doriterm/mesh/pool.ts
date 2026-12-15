
import type { Signed } from "./records/types.js";
import { Dag, isAdmission, type Rec } from "./view/dag.js";
import { Engine, type ViewCache } from "./view/engine.js";
import { recordsOf } from "./view/rec-of.js";
import { lineage } from "./view/structure.js";

function positionOf(records: readonly Rec[], X: string): Rec | undefined {
  const own = records.filter((r) => r.by === X && r.type !== "found").toSorted((a, b) => b.n - a.n)[0];
  return own ?? records.find((r) => isAdmission(r) && r.subject === X);
}

export function witnessPoolOfRecords(
  records: readonly Rec[],
  revoker: string,
  subjects: readonly string[],
  cache?: ViewCache,
): ReadonlyMap<string, readonly string[]> {
  const e = cache?.engineFor(records) ?? new Engine(new Dag(records));
  const now = e.full();
  const out = new Map<string, readonly string[]>();
  const current = new Set(now.members);
  for (const X of subjects) {
    const L = positionOf(records, X);
    if (L === undefined) continue;
    const C = new Set([L.id, ...e.dag.past(L.id)]);
    const minted = new Set((lineage(e, revoker, now, C) ?? []).map((g) => e.dag.rec(g).by));
    const present = e.dag.past(L.id).size === 0 ? [] : [...e.view(e.dag.past(L.id)).governing.keys()];
    const excluded = (k: string): boolean => k === X || k === revoker || minted.has(k) || subjects.includes(k);
    out.set(
      X,
      present.filter((k) => !excluded(k) && current.has(k)),
    );
  }
  return out;
}

export function witnessPool(
  set: readonly Signed[],
  revoker: string,
  subjects: readonly string[],
  cache?: ViewCache,
): ReadonlyMap<string, readonly string[]> {
  const records = recordsOf(set);
  return records === undefined ? new Map() : witnessPoolOfRecords(records, revoker, subjects, cache);
}

export function presentAtOfRecords(records: readonly Rec[], X: string, cache?: ViewCache): readonly string[] {
  const L = positionOf(records, X);
  if (L === undefined) return [];
  const e = cache?.engineFor(records) ?? new Engine(new Dag(records));
  const past = e.dag.past(L.id);
  return past.size === 0 ? [] : [...e.view(past).governing.keys()].filter((k) => k !== X);
}

export function presentAt(set: readonly Signed[], X: string, cache?: ViewCache): readonly string[] {
  const records = recordsOf(set);
  return records === undefined ? [] : presentAtOfRecords(records, X, cache);
}
