
import type { MemberKind, RecordType, RevokeReason } from "../records/types.js";
import { History } from "./chain.js";
import { DagError } from "./dag-error.js";

export interface Card {
  readonly by: string;
  readonly hostId: string;
  readonly inviter: string;
  readonly noise: string;
  readonly name: string;
  readonly nonce: string;
  readonly kind?: MemberKind | undefined;
}

export interface Rec {
  readonly id: string;
  readonly type: RecordType;
  readonly by: string;
  readonly n: number;
  readonly prev: readonly string[];
  readonly subject?: string;
  readonly subjects?: readonly string[];
  readonly card?: Card;
  readonly name?: string;
  readonly reason?: RevokeReason;
  readonly readmit?: {
    readonly old: string;
    readonly at: number;
    readonly continuity: boolean;
    readonly approver?: string | undefined;
  };
}

export const subjectsOf = (r: Rec): readonly string[] => r.subjects ?? (r.subject === undefined ? [] : [r.subject]);
export const isAdmission = (r: Rec): boolean => r.type === "found" || r.type === "admit" || r.type === "readmit";

export interface RecordSet {
  has(id: string): boolean;
}

export interface PastSet extends RecordSet {
  readonly size: number;
}

export const headsKey = (heads: Iterable<string>): string => [...heads].toSorted().join("\u0000");

export class Dag {
  readonly byId: ReadonlyMap<string, Rec>;
  readonly found: Rec;
  readonly history: History;
  readonly #past = new Map<string, ReadonlySet<string>>();
  #index: Index | undefined;

  constructor(records: readonly Rec[], history = new History()) {
    this.byId = new Map(records.map((r) => [r.id, r]));
    if (this.byId.size !== records.length) throw new DagError("duplicate id", `${records.length} records`);
    const founds = records.filter((r) => r.type === "found");
    const found = founds[0];
    if (founds.length !== 1 || found === undefined) throw new DagError("found count", `${founds.length}`);
    this.found = found;
    for (const r of records)
      for (const p of r.prev) if (!this.byId.has(p)) throw new DagError("dangling prev", `${r.id} -> ${p}`);
    this.history = history;
  }

  rec(id: string): Rec {
    const r = this.byId.get(id);
    if (r === undefined) throw new DagError("unknown id", id);
    return r;
  }

  all(): ReadonlySet<string> {
    return new Set(this.byId.keys());
  }

  past(id: string): ReadonlySet<string> {
    const cached = this.#past.get(id);
    if (cached !== undefined) return cached;
    const out = new Set<string>();
    const stack = [...this.rec(id).prev];
    for (let p = stack.pop(); p !== undefined; p = stack.pop()) {
      if (out.has(p)) continue;
      out.add(p);
      stack.push(...this.rec(p).prev);
    }
    this.#past.set(id, out);
    return out;
  }

  conc(a: string, b: string): boolean {
    return a !== b && !this.inPast(a, b) && !this.inPast(b, a);
  }

  get index(): Index {
    if (this.#index !== undefined) return this.#index;
    const order = kahn(new Map([...this.byId].map(([id, r]) => [id, r.prev])));
    if (order.length !== this.byId.size) throw new DagError("dangling prev", "no ready record");
    for (const id of order) {
      if (this.history.has(id)) continue;
      const r = this.rec(id);
      this.history.append(r, isRelevant(r), r.type === "revoke" ? subjectsOf(r) : []);
    }
    this.#index = indexOf(this, order);
    return this.#index;
  }

  common(a: string, b: string): PastSet {
    if (this.#index === undefined) void this.index;
    return this.history.reach.common(a, b);
  }

  inPast(of: string, id: string): boolean {
    if (this.#index === undefined) void this.index;
    return this.history.reach.inPast(of, id);
  }
}

export function kahn(parents: ReadonlyMap<string, readonly string[]>): readonly string[] {
  const waiting = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const [id, prev] of parents) {
    waiting.set(id, prev.length);
    for (const p of prev) {
      const list = children.get(p);
      if (list === undefined) children.set(p, [id]);
      else list.push(id);
    }
  }
  const ready = [...waiting].filter(([, count]) => count === 0).map(([id]) => id);
  ready.sort();
  const order: string[] = [];
  while (ready.length > 0) {
    const next = ready.shift();
    if (next === undefined) break;
    order.push(next);
    for (const child of children.get(next) ?? []) {
      const left = (waiting.get(child) ?? 1) - 1;
      waiting.set(child, left);
      if (left === 0) ready.splice(sortedIndex(ready, child), 0, child);
    }
  }
  return order;
}

function sortedIndex(sorted: readonly string[], id: string): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid] ?? "") < id) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export interface Index {
  readonly order: readonly string[];
  readonly position: ReadonlyMap<string, number>;
  readonly relevant: readonly string[];
  readonly admissions: readonly string[];
  readonly bySigner: ReadonlyMap<string, readonly string[]>;
}

export const isRelevant = (r: Rec): boolean => r.type !== "ack";

function indexOf(dag: Dag, order: readonly string[]): Index {
  const bySigner = new Map<string, string[]>();
  for (const id of order) {
    const by = dag.rec(id).by;
    const list = bySigner.get(by);
    if (list === undefined) bySigner.set(by, [id]);
    else list.push(id);
  }
  return {
    order,
    position: new Map(order.map((id, i) => [id, i])),
    relevant: order.filter((id) => isRelevant(dag.rec(id))),
    admissions: order.filter((id) => isAdmission(dag.rec(id))),
    bySigner,
  };
}
