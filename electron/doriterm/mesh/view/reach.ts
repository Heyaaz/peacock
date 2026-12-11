// The reachability of a DAG as one bitset per record. Bitsets are indexed by arrival, so a grown record set extends
// them instead of rebuilding them.

import { DagError } from "./dag-error.js";

export type Bits = Uint32Array;

const EMPTY_BITS: Bits = new Uint32Array(0);

export const bitAt = (bits: Bits, i: number): boolean => ((bits[i >>> 5] ?? 0) & (1 << (i & 31))) !== 0;

/**
 * A past-closed set of one Reach as its arrival bits: membership and size, n/32 words instead of a Set of ids. Records
 * appended later are never in it (their bits lie past its words), so it stays exact as the history grows.
 */
export class PastBits {
  readonly size: number;
  readonly #reach: Reach;
  readonly #bits: Bits;

  constructor(reach: Reach, bits: Bits) {
    this.#reach = reach;
    this.#bits = bits;
    let size = 0;
    for (let k = 0; k < bits.length; k++) {
      for (let w = bits[k] ?? 0; w !== 0; w &= w - 1) size++;
    }
    this.size = size;
  }

  has(id: string): boolean {
    const i = this.#reach.arrival(id);
    if (i === undefined) return false;
    const wi = i >>> 5;
    return wi < this.#bits.length && ((this.#bits[wi] ?? 0) & (1 << (i & 31))) !== 0;
  }
}

/** Append-only ancestry: `inPast(of, id)` is `id ∈ past(of)`, in constant time, for every record appended so far. */
export class Reach {
  readonly #arrival = new Map<string, number>();
  readonly #rows: Bits[] = [];
  #words = 8;
  readonly #emptyPast = new PastBits(this, EMPTY_BITS);
  #lastOf: string | undefined;
  #lastAt = -1;
  #lastRow: Bits | undefined;

  get words(): number {
    return this.#words;
  }

  arrival(id: string): number | undefined {
    return this.#arrival.get(id);
  }

  /** Adds a record whose prev records were all appended before it; a prev that was not is a broken caller. */
  append(id: string, prev: readonly string[]): number {
    this.#lastOf = undefined;
    this.#lastAt = -1;
    this.#lastRow = undefined;
    const i = this.#rows.length;
    if (i >= this.#words * 32) this.#words *= 2;
    const rowWords = i === 0 ? 0 : ((i - 1) >>> 5) + 1;
    const row = rowWords === 0 ? EMPTY_BITS : new Uint32Array(rowWords);
    for (let pIdx = 0; pIdx < prev.length; pIdx++) {
      const p = prev[pIdx];
      if (p === undefined) continue;
      const at = this.#arrival.get(p);
      const parent = at === undefined ? undefined : this.#rows[at];
      if (at === undefined || parent === undefined) throw new DagError("dangling prev", `${id} -> ${p} before it`);
      if (pIdx === 0) row.set(parent);
      else for (let w = 0; w < parent.length; w++) row[w] = (row[w] ?? 0) | (parent[w] ?? 0);
      const wi = at >>> 5;
      row[wi] = (row[wi] ?? 0) | (1 << (at & 31));
    }
    this.#arrival.set(id, i);
    this.#rows.push(row);
    return i;
  }

  /** past(id) ∪ {id} as a bitset (a fresh copy). */
  closed(id: string): Bits {
    const at = this.#arrival.get(id);
    const out = new Uint32Array(this.#words);
    if (at !== undefined) {
      const row = this.#rows[at];
      if (row !== undefined) out.set(row);
      const wi = at >>> 5;
      out[wi] = (out[wi] ?? 0) | (1 << (at & 31));
    }
    return out;
  }

  /** past(a) ∩ past(b) as bits. */
  common(a: string, b: string): PastBits {
    const aAt = this.#arrival.get(a);
    if (aAt === undefined) return this.#emptyPast;
    const bAt = this.#arrival.get(b);
    if (bAt === undefined) return this.#emptyPast;
    const minAt = aAt < bAt ? aAt : bAt;
    if (minAt === 0) return this.#emptyPast;
    const ra = this.#rows[aAt];
    const rb = this.#rows[bAt];
    if (ra === undefined || rb === undefined) return this.#emptyPast;
    const words = Math.min(ra.length, rb.length, ((minAt - 1) >>> 5) + 1);
    const out = new Uint32Array(words);
    for (let w = 0; w < words; w++) out[w] = (ra[w] ?? 0) & (rb[w] ?? 0);
    return new PastBits(this, out);
  }

  inPast(of: string, id: string): boolean {
    if (of === id) return false;
    let ofAt: number;
    let row: Bits | undefined;
    if (of === this.#lastOf) {
      ofAt = this.#lastAt;
      row = this.#lastRow;
    } else {
      const found = this.#arrival.get(of);
      if (found === undefined) return false;
      ofAt = found;
      row = this.#rows[ofAt];
      this.#lastOf = of;
      this.#lastAt = ofAt;
      this.#lastRow = row;
    }
    if (ofAt === 0 || row === undefined) return false;
    const i = this.#arrival.get(id);
    return i !== undefined && i < ofAt && ((row[i >>> 5] ?? 0) & (1 << (i & 31))) !== 0;
  }

  inPastAt(of: string, i: number): boolean {
    const ofAt = this.#arrival.get(of);
    if (ofAt === undefined || i >= ofAt) return false;
    const row = this.#rows[ofAt];
    return row !== undefined && ((row[i >>> 5] ?? 0) & (1 << (i & 31))) !== 0;
  }
}
