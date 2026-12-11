// R3 testimony: who may vote on a conflict, whose records testify, and the verdict of one accuser on one record, at
// level 0 (every valid accuser) or level 1 (accusers with standing). The level's accusers come in as `acc`, so this
// module reads no level's outcome itself.

import { type PastSet, type RecordSet, subjectsOf } from "./dag.js";
import type { Engine } from "./engine.js";
import { common, commonMembers, forks, lineage, valid } from "./structure.js";

export type Level = 0 | 1;
export type Verdict = "defeated" | "tie" | "stands";
/** The accusers of a level: accusers0 at level 0, the accusers with standing at level 1. */
export type AccusersOf = (e: Engine, S: RecordSet, id: string) => readonly string[];

interface Testimony {
  readonly e: Engine;
  readonly S: RecordSet;
  readonly level: Level;
  readonly acc: AccusersOf;
}

interface WiEngineCache {
  version: number;
  readonly byA: Map<string, Map<string, Map<string, readonly string[]>>>;
}

const NONE: readonly string[] = [];
const wiByEngine = new WeakMap<Engine, WiEngineCache>();

/**
 * voters(v, x) = CM(v, x) \ {x.by, v.by} \ { g.by : g ∈ lineage(x.by, view(past(x)), C) ∪ lineage(v.by, view(past(v)), C) };
 * voters1(v, x) = voters(v, x) \ v.subjects.
 */
export function voters(e: Engine, v: string, x: string, level: Level): readonly string[] {
  return e.once("vo", `${level}:${v}:${x}`, () => votersOnce(e, v, x, level));
}

function addLineageSigners(e: Engine, excluded: Set<string>, key: string, id: string, C: PastSet): void {
  const chain = lineage(e, key, e.before(id), C);
  if (chain === undefined) return;
  for (let i = 0; i < chain.length; i++) {
    const g = chain[i];
    if (g !== undefined) excluded.add(e.dag.rec(g).by);
  }
}

function votersOnce(e: Engine, v: string, x: string, level: Level): readonly string[] {
  const rv = e.dag.rec(v);
  const rx = e.dag.rec(x);
  const C = common(e, v, x);
  const cm = commonMembers(e, v, x);
  if (cm.length === 0) return NONE;
  const excluded = new Set<string>();
  excluded.add(rx.by);
  excluded.add(rv.by);
  if (level === 1) {
    const subs = subjectsOf(rv);
    for (let i = 0; i < subs.length; i++) {
      const s = subs[i];
      if (s !== undefined) excluded.add(s);
    }
  }
  addLineageSigners(e, excluded, rx.by, x, C);
  addLineageSigners(e, excluded, rv.by, v, C);
  const out: string[] = [];
  for (let i = 0; i < cm.length; i++) {
    const k = cm[i];
    if (k !== undefined && !excluded.has(k)) out.push(k);
  }
  return out;
}

/**
 * silences0(r, w) = r.by ∉ revoked(view(past(w))) and accusers0(r) = ∅ and the whole lineage of r.by outside C(r, w)
 * is unaccused at level 0; silences(r, w) is the same at level 1 without the "already revoked" escape.
 */
function silences(t: Testimony, r: string, w: string): boolean {
  const { e, S, acc } = t;
  const by = e.dag.rec(r).by;
  if (t.level === 0) {
    const revoked = e.before(w)?.revoked;
    if (revoked !== undefined && revoked.includes(by)) return false;
  }
  if (acc(e, S, r).length > 0) return false;
  const chain = lineage(e, by, e.before(r), common(e, r, w));
  if (chain === undefined) return false;
  for (let i = 0; i < chain.length; i++) {
    const g = chain[i];
    if (g !== undefined && acc(e, S, g).length > 0) return false;
  }
  return true;
}

/** testifies(w) = valid(w) and ¬∃ r ∈ accusers(w): silences(r, w). */
function testifies(t: Testimony, w: string): boolean {
  return t.e.cached(t.S, `t${t.level}`, w, () => {
    if (!valid(t.e, w)) return false;
    const acc = t.acc(t.e, t.S, w);
    for (let i = 0; i < acc.length; i++) {
      const r = acc[i];
      if (r !== undefined && silences(t, r, w)) return false;
    }
    return true;
  });
}

/** saw(p, a, b) = ∃ w ∈ S, w.by == p, a ∈ past(w), b ∉ past(w), testifies(w). */
function saw(t: Testimony, p: string, a: string, b: string): boolean {
  const ws = witnesses(t.e, p, a, b);
  for (let i = 0; i < ws.length; i++) {
    const w = ws[i];
    if (w !== undefined && t.S.has(w) && testifies(t, w)) return true;
  }
  return false;
}

/** The records anywhere in the history by p with a in their past and b not: saw's candidates, kept if in S. */
function witnesses(e: Engine, p: string, a: string, b: string): readonly string[] {
  let cache = wiByEngine.get(e);
  if (cache === undefined) {
    void e.dag.index;
    cache = { version: e.dag.history.version, byA: new Map() };
    wiByEngine.set(e, cache);
  } else {
    const version = e.dag.history.version;
    if (cache.version !== version) {
      cache.version = version;
      cache.byA.clear();
    }
  }
  let byB = cache.byA.get(a);
  if (byB === undefined) {
    byB = new Map();
    cache.byA.set(a, byB);
  }
  let byP = byB.get(b);
  if (byP === undefined) {
    byP = new Map();
    byB.set(b, byP);
  } else {
    const hit = byP.get(p);
    if (hit !== undefined) return hit;
  }
  const h = e.dag.history;
  const signed = h.signedBy(p);
  if (signed.length === 0) {
    byP.set(p, NONE);
    return NONE;
  }
  const reach = h.reach;
  const aAt = reach.arrival(a);
  const bAt = reach.arrival(b);
  const list =
    aAt === undefined
      ? NONE
      : e.growing(
          `wi:${p}:${a}:${b}`,
          signed,
          (w) => reach.inPastAt(w, aAt) && (bAt === undefined || !reach.inPastAt(w, bAt)),
        );
  byP.set(p, list);
  return list;
}

/** support(a, b) = |{ p ∈ pool : saw(p, a, b) and not saw(p, b, a) }|. */
function support(t: Testimony, a: string, b: string, pool: readonly string[]): number {
  let count = 0;
  for (let i = 0; i < pool.length; i++) {
    const p = pool[i];
    if (p !== undefined && saw(t, p, a, b) && !saw(t, p, b, a)) count++;
  }
  return count;
}

export const supportAt = (
  e: Engine,
  S: RecordSet,
  a: string,
  b: string,
  pool: readonly string[],
  level: Level,
  acc: AccusersOf,
): number => support({ e, S, level, acc }, a, b, pool);

/**
 * verdict(v, x): defeated on a fork or strictly more testimony for v; at level 1 a non-revoke with no testimony either
 * way (0:0) is a tie (fail closed); otherwise it stands.
 */
export function verdict(e: Engine, S: RecordSet, v: string, x: string, level: Level, acc: AccusersOf): Verdict {
  return e.cached(S, `vd${level}`, `${v}:${x}`, (): Verdict => {
    if (forks(e, v, x)) return "defeated";
    const t: Testimony = { e, S, level, acc };
    const pool = voters(e, v, x, level);
    let forX = 0;
    let forV = 0;
    for (let i = 0; i < pool.length; i++) {
      const p = pool[i];
      if (p === undefined) continue;
      const sawXV = saw(t, p, x, v);
      const sawVX = saw(t, p, v, x);
      if (sawXV && !sawVX) forX++;
      else if (sawVX && !sawXV) forV++;
    }
    if (forV > forX) return "defeated";
    const isRevoke = e.dag.rec(x).type === "revoke";
    return level === 1 && !isRevoke && forX === 0 && forV === 0 ? "tie" : "stands";
  });
}
