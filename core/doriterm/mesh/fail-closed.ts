
import type { Signed } from "./records/types.js";
import { Dag, type Rec, subjectsOf } from "./view/dag.js";
import { Engine, type ViewCache } from "./view/engine.js";
import { recordsOf } from "./view/rec-of.js";
import { accusers } from "./view/standing.js";
import { supportAt, verdict, voters } from "./view/testimony.js";

export interface FailClosed {
  readonly revokedKey: string;
  readonly removed: readonly string[];
}

export function failClosedOfRecords(records: readonly Rec[], cache?: ViewCache): readonly FailClosed[] {
  const e = cache?.engineFor(records) ?? new Engine(new Dag(records));
  const now = e.full();
  const S = e.dag.all();
  const current = new Set(now.members);
  const revoked = new Set(now.revoked);
  const removed = new Map<string, Set<string>>();
  const by = (key: string): Set<string> => {
    const set = removed.get(key) ?? new Set<string>();
    removed.set(key, set);
    return set;
  };
  const conflicts = [...e.dag.index.relevant]
    .filter((id) => S.has(id))
    .flatMap((id) => accusers(e, S, id).map((v) => ({ v, x: id, verdict: verdict(e, S, v, id, 1, accusers) })));
  for (const { v, x, verdict: vd } of conflicts) {
    const r = e.dag.rec(x);
    if (vd === "stands" && r.type === "revoke" && revoked.has(r.by) && now.eff.has(x) && undecided(e, S, v, x)) {
      for (const subject of subjectsOf(r)) by(r.by).add(subject);
    }
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const { v, x, verdict: vd } of conflicts) {
      const r = e.dag.rec(x);
      const accuser = e.dag.rec(v).by;
      if (vd !== "tie" || r.type !== "admit" || !revoked.has(accuser) || !by(accuser).has(r.by)) continue;
      for (const subject of subjectsOf(r)) {
        if (!by(accuser).has(subject)) {
          by(accuser).add(subject);
          grew = true;
        }
      }
    }
  }
  return [...removed]
    .map(([revokedKey, keys]) => ({ revokedKey, removed: [...keys].filter((key) => !current.has(key)) }))
    .filter((fact) => fact.removed.length > 0);
}

function undecided(e: Engine, S: ReturnType<Dag["all"]>, v: string, x: string): boolean {
  const pool = voters(e, v, x, 1);
  return supportAt(e, S, x, v, pool, 1, accusers) === 0 && supportAt(e, S, v, x, pool, 1, accusers) === 0;
}

export function failClosedOf(set: readonly Signed[], cache?: ViewCache): readonly FailClosed[] {
  const records = recordsOf(set);
  return records === undefined ? [] : failClosedOfRecords(records, cache);
}
