// R3 "Level 0" accusers and "Standing": which revokes may accuse. Level 0 lets every structurally valid concurrent
// revoke accuse; level 1 keeps only the accusers whose provenance survives level 0. Reads level 0 only.

import type { PastSet, RecordSet } from "./dag.js";
import type { Engine } from "./engine.js";
import { common, lineage, valid } from "./structure.js";
import { verdict } from "./testimony.js";

const NONE: readonly string[] = [];

interface CvEngineCache {
  version: number;
  hasRevokes: boolean;
  readonly map: Map<string, readonly string[]>;
  readonly single: Map<string, readonly string[]>;
}

const cvByEngine = new WeakMap<Engine, CvEngineCache>();

function cvCache(e: Engine): CvEngineCache {
  let cache = cvByEngine.get(e);
  if (cache === undefined) {
    void e.dag.index;
    const h = e.dag.history;
    cache = { version: h.version, hasRevokes: h.hasRevokes, map: new Map(), single: new Map() };
    cvByEngine.set(e, cache);
    return cache;
  }
  const h = e.dag.history;
  if (cache.version !== h.version) {
    cache.version = h.version;
    cache.hasRevokes = h.hasRevokes;
    cache.map.clear();
  }
  return cache;
}

function singleOf(cache: CvEngineCache, v: string): readonly string[] {
  let out = cache.single.get(v);
  if (out === undefined) {
    out = [v];
    cache.single.set(v, out);
  }
  return out;
}

/** The revokes anywhere in the history that name x.by and are concurrent with x; accusers0 keeps those in S. */
function concurrentRevokes(e: Engine, cache: CvEngineCache, id: string): readonly string[] {
  if (!cache.hasRevokes) {
    e.dag.rec(id);
    return NONE;
  }
  const hit = cache.map.get(id);
  if (hit !== undefined) return hit;
  const revs = e.dag.history.revoking(e.dag.rec(id).by);
  const list = revs.length === 0 ? NONE : e.growing(`cv:${id}`, revs, (vid) => e.dag.conc(vid, id));
  cache.map.set(id, list);
  return list;
}

/** accusers0(x) = { v ∈ S : v.type == revoke, x.by ∈ v.subjects, v ∥ x, valid(v) }. */
export function accusers0(e: Engine, S: RecordSet, id: string): readonly string[] {
  const cache = cvCache(e);
  const near = concurrentRevokes(e, cache, id);
  if (near.length === 0) return NONE;
  if (near.length === 1) {
    const v0 = near[0];
    return v0 !== undefined && S.has(v0) && valid(e, v0) ? singleOf(cache, v0) : NONE;
  }
  let anyInS = false;
  for (let i = 0; i < near.length; i++) {
    const vid = near[i];
    if (vid !== undefined && S.has(vid)) {
      anyInS = true;
      break;
    }
  }
  if (!anyInS) return NONE;
  return e.cached(S, "a0", id, () => {
    const out: string[] = [];
    for (let i = 0; i < near.length; i++) {
      const vid = near[i];
      if (vid !== undefined && S.has(vid) && valid(e, vid)) out.push(vid);
    }
    return out;
  });
}

export const defeats0 = (e: Engine, S: RecordSet, v: string, x: string): boolean =>
  verdict(e, S, v, x, 0, accusers0) === "defeated";

/** clean0(r, C) = ∀ g ∈ lineage(r.by, view(past(r)), C): ¬∃ u ∈ accusers0(g): defeats0(u, g). */
export function clean0(e: Engine, S: RecordSet, r: string, C: PastSet): boolean {
  return e.cached(S, "c0", `${r}:${e.keyOf(C)}`, () => {
    const chain = lineage(e, e.dag.rec(r).by, e.before(r), C);
    if (chain === undefined) return false;
    for (let i = 0; i < chain.length; i++) {
      const g = chain[i];
      if (g === undefined) continue;
      const acc0 = accusers0(e, S, g);
      for (let j = 0; j < acc0.length; j++) {
        const u = acc0[j];
        if (u !== undefined && defeats0(e, S, u, g)) return false;
      }
    }
    return true;
  });
}

/** standing(v, x) = clean0(v, C(v, x)) and ¬∃ u ∈ accusers0(v): clean0(u, C(u, v)) and defeats0(u, v). */
export function standing(e: Engine, S: RecordSet, v: string, x: string): boolean {
  return e.cached(S, "st", `${v}:${x}`, () => {
    if (!clean0(e, S, v, common(e, v, x))) return false;
    const acc0 = accusers0(e, S, v);
    for (let i = 0; i < acc0.length; i++) {
      const u = acc0[i];
      if (u !== undefined && clean0(e, S, u, common(e, u, v)) && defeats0(e, S, u, v)) return false;
    }
    return true;
  });
}

/** accusers(x) = { v ∈ accusers0(x) : standing(v, x) }. */
export function accusers(e: Engine, S: RecordSet, id: string): readonly string[] {
  const level0 = accusers0(e, S, id);
  if (level0.length === 0) return NONE;
  return e.cached(S, "a1", id, () => {
    const out: string[] = [];
    for (let i = 0; i < level0.length; i++) {
      const v = level0[i];
      if (v !== undefined && standing(e, S, v, id)) out.push(v);
    }
    return out;
  });
}
