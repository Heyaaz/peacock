
import { type Bits, Reach } from "./reach.js";

export interface Top {
  readonly n: number;
  readonly at: readonly string[];
}

export interface ChainRec {
  readonly id: string;
  readonly by: string;
  readonly n: number;
  readonly prev: readonly string[];
}

const EMPTY: readonly string[] = [];
const EMPTY_BITS: Bits = new Uint32Array(0);
const bitsKeyCache = new WeakMap<Bits, string>();

const unique = (items: readonly string[]): readonly string[] => {
  if (items.length <= 1) return items;
  if (items.length === 2) {
    const a = items[0];
    return a === items[1] ? (a === undefined ? EMPTY : [a]) : items;
  }
  return [...new Set(items)];
};

const higher = (a: Top | undefined, b: Top | undefined): Top | undefined => {
  if (a === undefined || (b !== undefined && b.n > a.n)) return b;
  if (b === undefined || b.n < a.n || b === a) return a;
  if (a.at.length === 1 && b.at.length === 1) {
    const x = a.at[0];
    const y = b.at[0];
    if (x !== undefined && y !== undefined) return x === y ? a : { n: a.n, at: [x, y] };
  }
  return { n: a.n, at: [...new Set([...a.at, ...b.at])] };
};

function listOf(lists: Map<string, string[]>, key: string): string[] {
  let list = lists.get(key);
  if (list === undefined) {
    list = [];
    lists.set(key, list);
  }
  return list;
}

const hasOtherBits = (own: Bits, other: Bits, mask: Bits): boolean => {
  const limit = Math.min(other.length, mask.length);
  for (let k = 0; k < limit; k++) {
    if (((other[k] ?? 0) & ~(own[k] ?? 0) & (mask[k] ?? 0)) !== 0) return true;
  }
  return false;
};

export class History {
  readonly reach = new Reach();
  readonly #source = new Map<string, ChainRec>();
  readonly #bySigner = new Map<string, string[]>();
  readonly #revoking = new Map<string, string[]>();
  readonly #tops = new Map<string, ReadonlyMap<string, Top>>();
  readonly #ownTop = new Map<string, Top>();
  readonly #closedRelevant = new Map<string, readonly string[]>();
  readonly #relevantHeads = new Map<string, readonly string[]>();
  readonly #witnessable = new Map<string, Bits>();
  #relevant: Bits = EMPTY_BITS;
  #acks: Bits = EMPTY_BITS;
  #version = 0;

  get version(): number {
    return this.#version;
  }

  get hasRevokes(): boolean {
    return this.#revoking.size > 0;
  }

  has(id: string): boolean {
    return this.reach.arrival(id) !== undefined;
  }

  signedBy(by: string): readonly string[] {
    return listOf(this.#bySigner, by);
  }

  revoking(key: string): readonly string[] {
    return listOf(this.#revoking, key);
  }

  accepts(records: readonly ChainRec[]): boolean {
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      if (r !== undefined && (this.#source.get(r.id) ?? r) !== r) return false;
    }
    return true;
  }

  ownTop(id: string): Top | undefined {
    return this.#ownTop.get(id);
  }

  relevantHeads(id: string): readonly string[] {
    return this.#relevantHeads.get(id) ?? EMPTY;
  }

  witnessable(id: string): Bits {
    return this.#witnessable.get(id) ?? EMPTY_BITS;
  }

  append(r: ChainRec, relevant: boolean, revokes: readonly string[]): void {
    this.#version++;
    const prev = unique(r.prev);
    this.#source.set(r.id, r);
    listOf(this.#bySigner, r.by).push(r.id);
    if (revokes.length === 1) {
      const k = revokes[0];
      if (k !== undefined) listOf(this.#revoking, k).push(r.id);
    } else if (revokes.length > 1) {
      for (const k of revokes.length === 2 && revokes[0] !== revokes[1] ? revokes : new Set(revokes)) {
        listOf(this.#revoking, k).push(r.id);
      }
    }
    const at = this.reach.append(r.id, prev);
    if (relevant) this.#relevant = this.#mark(this.#relevant, at);
    else this.#acks = this.#mark(this.#acks, at);
    const p0 = prev[0];
    const base = p0 === undefined ? undefined : this.#tops.get(p0);
    const merged = base === undefined ? new Map<string, Top>() : new Map(base);
    for (let i = 1; i < prev.length; i++) {
      const p = prev[i];
      const pt = p === undefined ? undefined : this.#tops.get(p);
      if (pt === undefined) continue;
      for (const [by, top] of pt) {
        const best = higher(merged.get(by), top);
        if (best !== undefined) merged.set(by, best);
      }
    }
    const own = merged.get(r.by);
    if (own !== undefined) this.#ownTop.set(r.id, own);
    if (own === undefined || r.n > own.n) merged.set(r.by, { n: r.n, at: [r.id] });
    else if (r.n === own.n && !own.at.includes(r.id)) merged.set(r.by, { n: own.n, at: [...own.at, r.id] });
    this.#tops.set(r.id, merged);
    const heads = this.maximalRelevant(prev);
    if (heads.length > 0) this.#relevantHeads.set(r.id, heads);
    this.#closedRelevant.set(r.id, relevant ? [r.id] : heads);
    const wb = this.witnessableOf(prev);
    if (wb.length > 0) this.#witnessable.set(r.id, wb);
  }

  maximalRelevant(heads: readonly string[]): readonly string[] {
    if (heads.length === 0) return EMPTY;
    if (heads.length === 1) return (heads[0] === undefined ? undefined : this.#closedRelevant.get(heads[0])) ?? EMPTY;
    if (heads.length === 2 && heads[0] !== undefined && heads[1] !== undefined) {
      const r0 = this.#closedRelevant.get(heads[0]);
      if (r0 !== undefined && r0 === this.#closedRelevant.get(heads[1])) return r0;
    }
    const seen = new Set<string>();
    const candidates: string[] = [];
    for (const h of heads) {
      for (const id of this.#closedRelevant.get(h) ?? EMPTY) {
        if (!seen.has(id)) {
          seen.add(id);
          candidates.push(id);
        }
      }
    }
    if (candidates.length <= 1) return candidates;
    const out: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (c === undefined) continue;
      let shadowed = false;
      for (let j = 0; j < candidates.length; j++) {
        const d = candidates[j];
        if (i !== j && d !== undefined && this.reach.inPast(d, c)) {
          shadowed = true;
          break;
        }
      }
      if (!shadowed) out.push(c);
    }
    return out.toSorted();
  }

  witnessableOf(heads: readonly string[]): Bits {
    if (heads.length === 0) return EMPTY_BITS;
    if (heads.length === 1) return (heads[0] === undefined ? undefined : this.#witnessable.get(heads[0])) ?? EMPTY_BITS;
    const words = this.reach.words;
    const out = new Uint32Array(words);
    const closed: Bits[] = [];
    for (const p of heads) {
      const wb = this.#witnessable.get(p);
      if (wb !== undefined) for (let k = 0; k < wb.length; k++) out[k] = (out[k] ?? 0) | (wb[k] ?? 0);
      closed.push(this.reach.closed(p));
    }
    const ackLen = this.#acks.length;
    for (let i = 0; i < heads.length; i++) {
      const own = closed[i];
      if (own === undefined) continue;
      const aLimit = Math.min(own.length, ackLen);
      for (let j = 0; j < heads.length; j++) {
        const other = closed[j];
        if (i === j || other === undefined || !hasOtherBits(own, other, this.#relevant)) continue;
        for (let k = 0; k < aLimit; k++) {
          out[k] = (out[k] ?? 0) | ((own[k] ?? 0) & ~(other[k] ?? 0) & (this.#acks[k] ?? 0));
        }
      }
    }
    let last = -1;
    for (let k = words - 1; k >= 0; k--) {
      if ((out[k] ?? 0) !== 0) {
        last = k;
        break;
      }
    }
    if (last < 0) return EMPTY_BITS;
    return last === words - 1 ? out : out.slice(0, last + 1);
  }

  #mark(bits: Bits, at: number): Bits {
    let out = bits;
    if (bits.length * 32 <= at) {
      out = new Uint32Array(this.reach.words);
      out.set(bits);
    }
    const wi = at >>> 5;
    out[wi] = (out[wi] ?? 0) | (1 << (at & 31));
    return out;
  }
}

export function bitsKey(bits: Bits): string {
  const len = bits.length;
  if (len === 0) return "";
  const cached = bitsKeyCache.get(bits);
  if (cached !== undefined) return cached;
  let out = "";
  for (let k = 0; k < len; k++) {
    const w = bits[k];
    if (w !== undefined && w !== 0) {
      const part = `${k}.${w >>> 0}`;
      out = out === "" ? part : `${out},${part}`;
    }
  }
  bitsKeyCache.set(bits, out);
  return out;
}
