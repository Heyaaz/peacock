// The engine state that outlives one evaluation: results about records and their pasts, which no later record can
// change, and the evaluations of contexts (see the header of engine.ts). Engines over sets of one History share it.
// Nothing here may hold an Engine, a Dag or a closure over one: a ViewCache keeps this for a mesh's life, and each
// merge builds a new Dag of the whole set.

import type { History } from "./chain.js";
import type { PastSet, RecordSet } from "./dag.js";
import { type MemberView, type RuleView, ruleViewOf } from "./membership.js";
import type { Status } from "./status.js";

/** One evaluation of a context: its view and the statuses of its non-ack records, plain data. */
export interface Evaluation {
  readonly view: MemberView;
  readonly statuses: ReadonlyMap<string, Status>;
}

/** The statuses of the last full view's context: the only ones kept, because only a full view reads eff. */
interface Decided {
  readonly context: string;
  readonly evaluation: Evaluation;
}

type Tables = Map<string, Map<string, unknown>>;

interface PerSet {
  a0?: Map<string, unknown>;
  a1?: Map<string, unknown>;
  c0?: Map<string, unknown>;
  st?: Map<string, unknown>;
  t0?: Map<string, unknown>;
  t1?: Map<string, unknown>;
  vd0?: Map<string, unknown>;
  vd1?: Map<string, unknown>;
  own?: Map<string, unknown>;
  authority?: Map<string, unknown>;
  extra?: Tables;
}

/** The ack statuses of the last full views of one context, and every record those views held. */
interface KeptAcks {
  readonly context: string;
  readonly seen: Set<string>;
  readonly statuses: Map<string, Status>;
}

const UNDEFINED = Symbol("undefined");
const EMPTY: readonly string[] = [];

function perSetTable(tables: PerSet, kind: string): Map<string, unknown> {
  if (kind === "a0") return (tables.a0 ??= new Map());
  if (kind === "a1") return (tables.a1 ??= new Map());
  if (kind === "c0") return (tables.c0 ??= new Map());
  if (kind === "st") return (tables.st ??= new Map());
  if (kind === "t0") return (tables.t0 ??= new Map());
  if (kind === "t1") return (tables.t1 ??= new Map());
  if (kind === "vd0") return (tables.vd0 ??= new Map());
  if (kind === "vd1") return (tables.vd1 ??= new Map());
  if (kind === "own") return (tables.own ??= new Map());
  if (kind === "authority") return (tables.authority ??= new Map());
  tables.extra ??= new Map();
  return Shared.table(tables.extra, kind);
}

export class Shared {
  readonly history: History;
  readonly #va = new Map<string, unknown>();
  readonly #pa = new Map<string, unknown>();
  readonly #c = new Map<string, unknown>();
  readonly #fk = new Map<string, unknown>();
  readonly #vo = new Map<string, unknown>();
  readonly #once: Tables = new Map();
  readonly #perSet = new WeakMap<RecordSet, PerSet>();
  readonly #heads = new WeakMap<PastSet, readonly string[]>();
  readonly #before = new Map<string, RuleView | null>();
  /** The rule view of each set evaluated so far, under the set's heads, and of each context. No statuses. */
  readonly #views = new Map<string, RuleView>();
  readonly #contexts = new Map<string, RuleView>();
  #decided: Decided | undefined;
  #acks: KeptAcks | undefined;
  readonly #growing = new Map<string, { readonly list: string[]; scanned: number }>();

  constructor(history: History) {
    this.history = history;
  }

  static table(tables: Tables, kind: string): Map<string, unknown> {
    let t = tables.get(kind);
    if (t === undefined) {
      t = new Map();
      tables.set(kind, t);
    }
    return t;
  }

  static memo<T>(store: Map<string, unknown>, key: string, compute: () => T): T {
    // A key is only ever stored by the computation that names it, so its value has that computation's type.
    const hit = store.get(key);
    if (hit !== undefined) return (hit === UNDEFINED ? undefined : hit) as T;
    const value = compute();
    store.set(key, value === undefined ? UNDEFINED : value);
    return value;
  }

  once<T>(kind: string, key: string, compute: () => T): T {
    let store: Map<string, unknown>;
    if (kind === "va") store = this.#va;
    else if (kind === "pa") store = this.#pa;
    else if (kind === "c") store = this.#c;
    else if (kind === "fk") store = this.#fk;
    else if (kind === "vo") store = this.#vo;
    else store = Shared.table(this.#once, kind);
    return Shared.memo(store, key, compute);
  }

  /**
   * The records of `source` (an append-only list of the history) that pass `test`, extended by the records appended
   * since the last call. Callers filter the result by their set, so records outside it are harmless.
   */
  growing(key: string, source: readonly string[], test: (id: string) => boolean): readonly string[] {
    const len = source.length;
    if (len === 0) return EMPTY;
    let entry = this.#growing.get(key);
    if (entry === undefined) {
      entry = { list: [], scanned: 0 };
      this.#growing.set(key, entry);
    }
    const list = entry.list;
    for (let i = entry.scanned; i < len; i++) {
      const id = source[i];
      if (id !== undefined && test(id)) list.push(id);
    }
    entry.scanned = len;
    return list;
  }

  cached<T>(S: RecordSet, kind: string, key: string, compute: () => T): T {
    let tables = this.#perSet.get(S);
    if (tables === undefined) {
      tables = {};
      this.#perSet.set(S, tables);
    }
    return Shared.memo(perSetTable(tables, kind), key, compute);
  }

  headsOf(S: PastSet, compute: () => readonly string[]): readonly string[] {
    const known = this.#heads.get(S);
    if (known !== undefined) return known;
    const heads = compute();
    this.#heads.set(S, heads);
    return heads;
  }

  before(id: string, compute: () => RuleView | undefined): RuleView | undefined {
    const hit = this.#before.get(id);
    if (hit !== undefined) return hit === null ? undefined : hit;
    const view = compute();
    this.#before.set(id, view ?? null);
    return view;
  }

  /** The view of the set with these heads: the one of its context, evaluated once with the first such set. */
  view(heads: string, context: () => string, evaluate: () => Evaluation): RuleView {
    const known = this.#views.get(heads);
    if (known !== undefined) return known;
    const key = context();
    let view = this.#contexts.get(key);
    if (view === undefined) {
      view = ruleViewOf(evaluate().view);
      this.#contexts.set(key, view);
    }
    this.#views.set(heads, view);
    return view;
  }

  /**
   * The ack statuses decided by earlier full views of this context, for a full view of `ids` (#86). An ack's status
   * depends on its context (the non-ack records and the acks concurrent with them, so its accusers, their standing and
   * the governing statuses) and on the records that saw one of the ack and an accuser but not the other. With the
   * context unchanged, every record added since sees every non-ack record of the set, so it testifies about an ack
   * only when the ack is not in its past: `holds(added)` keeps exactly the acks every added record has in its past.
   * Another context, or a set missing a record an earlier view held, starts the statuses over.
   */
  ackStatuses(
    context: string,
    ids: readonly string[],
    holds: (added: readonly string[]) => (ack: string) => boolean,
  ): Map<string, Status> {
    const kept = this.#acks;
    if (kept === undefined || kept.context !== context) {
      const fresh: KeptAcks = { context, seen: new Set(ids), statuses: new Map() };
      this.#acks = fresh;
      return fresh.statuses;
    }
    const added: string[] = [];
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (id !== undefined && !kept.seen.has(id)) added.push(id);
    }
    if (kept.seen.size + added.length !== ids.length) {
      const fresh: KeptAcks = { context, seen: new Set(ids), statuses: new Map() };
      this.#acks = fresh;
      return fresh.statuses;
    }
    if (added.length > 0) {
      const stays = holds(added);
      for (const ack of kept.statuses.keys()) if (!stays(ack)) kept.statuses.delete(ack);
      for (let i = 0; i < added.length; i++) {
        const id = added[i];
        if (id !== undefined) kept.seen.add(id);
      }
    }
    return kept.statuses;
  }

  /**
   * A full view's evaluation with its statuses. A merge that leaves the context as it was (an ack that witnesses no
   * conflict) reuses the last one; any other context is evaluated again, and replaces it.
   */
  decide(heads: string, context: string, evaluate: () => Evaluation): Evaluation {
    let decided = this.#decided;
    let rv: RuleView | undefined;
    if (decided === undefined || decided.context !== context) {
      const evaluation = evaluate();
      decided = { context, evaluation };
      this.#decided = decided;
      rv = this.#contexts.get(context);
      if (rv === undefined) {
        rv = ruleViewOf(evaluation.view);
        this.#contexts.set(context, rv);
      }
    }
    if (!this.#views.has(heads)) {
      rv ??= this.#contexts.get(context);
      if (rv === undefined) {
        rv = ruleViewOf(decided.evaluation.view);
        this.#contexts.set(context, rv);
      }
      this.#views.set(heads, rv);
    }
    return decided.evaluation;
  }
}
