
import type { Signed } from "../records/types.js";
import { bitsKey } from "./chain.js";
import { Dag, headsKey, type PastSet, type Rec, type RecordSet } from "./dag.js";
import { type EngineView, membership, type RuleView, withEff } from "./membership.js";
import { recordsOf } from "./rec-of.js";
import { type Evaluation, Shared } from "./shared.js";
import { type Status, status } from "./status.js";
import { valid } from "./structure.js";

export class Engine {
  readonly dag: Dag;
  readonly #shared: Shared;

  constructor(dag: Dag, shared = new Shared(dag.history)) {
    if (shared.history !== dag.history) throw new Error("an engine shares state only with its own history");
    this.dag = dag;
    this.#shared = shared;
  }

  once<T>(kind: string, key: string, compute: () => T): T {
    return this.#shared.once(kind, key, compute);
  }

  growing(key: string, source: readonly string[], test: (id: string) => boolean): readonly string[] {
    return this.#shared.growing(key, source, test);
  }

  cached<T>(S: RecordSet, kind: string, key: string, compute: () => T): T {
    return this.#shared.cached(S, kind, key, compute);
  }

  full(): EngineView {
    const S = this.dag.all();
    const { heads, context } = this.#keysOf(S);
    const key = context();
    const decided = this.#shared.decide(heads, key, () => this.#evaluateClosed(S));
    const acks = this.#shared.ackStatuses(
      key,
      this.dag.index.order,
      (added) => (ack) => added.every((w) => this.dag.inPast(w, ack)),
    );
    return withEff(decided.view, this.#eff(S, decided.statuses, acks));
  }

  before(id: string): RuleView | undefined {
    return this.#before(id);
  }

  pastView(id: string): EngineView | undefined {
    if (this.#before(id) === undefined) return undefined;
    const past = this.#past(id);
    const { view, statuses } = this.#evaluate(past);
    return withEff(view, this.#eff(past, statuses));
  }

  keyOf(S: PastSet): string {
    return headsKey(this.#headsOf(S));
  }

  view(S: PastSet): RuleView {
    const { heads, context } = this.#keysOf(S);
    return this.#shared.view(heads, context, () => this.#evaluateClosed(S));
  }

  #past(id: string): RecordSet {
    void this.dag.index;
    const reach = this.dag.history.reach;
    return { has: (p) => reach.inPast(id, p) };
  }

  #before(id: string): RuleView | undefined {
    return this.#shared.before(id, () => {
      const prev = [...new Set(this.dag.rec(id).prev)];
      const heads = prev.filter((p) => !prev.some((q) => this.dag.inPast(q, p)));
      if (heads.length === 0) return undefined;
      const h = this.dag.history;
      const context = () => `${headsKey(h.relevantHeads(id))}|${bitsKey(h.witnessable(id))}`;
      return this.#shared.view(headsKey(heads), context, () => this.#evaluate(this.#past(id)));
    });
  }

  #headsOf(S: PastSet): readonly string[] {
    return this.#shared.headsOf(S, () => {
      const ids = this.dag.index.order.filter((id) => S.has(id));
      const named = new Set(ids.flatMap((id) => this.dag.rec(id).prev));
      return ids.filter((id) => !named.has(id));
    });
  }

  #keysOf(S: PastSet): { readonly heads: string; readonly context: () => string } {
    const heads = this.#headsOf(S);
    const h = this.dag.history;
    void this.dag.index;
    return {
      heads: headsKey(heads),
      context: () => `${headsKey(h.maximalRelevant(heads))}|${bitsKey(h.witnessableOf(heads))}`,
    };
  }

  #evaluateClosed(S: PastSet): Evaluation {
    for (const id of this.dag.index.order) if (S.has(id)) valid(this, id);
    return this.#evaluate(S);
  }

  #evaluate(S: RecordSet): Evaluation {
    const statuses = new Map<string, Status>();
    for (const id of this.dag.index.relevant) if (S.has(id)) statuses.set(id, status(this, S, id, statuses));
    return { view: membership(this.dag, S, statuses), statuses };
  }

  #eff(S: RecordSet, decided: ReadonlyMap<string, Status>, acks?: Map<string, Status>): ReadonlySet<string> {
    const out = new Set<string>();
    for (const id of this.dag.index.order) {
      if (!S.has(id)) continue;
      if ((decided.get(id) ?? this.#ackStatus(S, id, decided, acks)) === "eff") out.add(id);
    }
    return out;
  }

  #ackStatus(S: RecordSet, id: string, decided: ReadonlyMap<string, Status>, acks?: Map<string, Status>): Status {
    const known = acks?.get(id);
    if (known !== undefined) return known;
    const judged = status(this, S, id, decided);
    acks?.set(id, judged);
    return judged;
  }
}

export class ViewCache {
  #shared: Shared | undefined;

  engineFor(records: readonly Rec[]): Engine {
    const prior = this.#shared;
    if (prior !== undefined && prior.history.accepts(records))
      return new Engine(new Dag(records, prior.history), prior);
    const dag = new Dag(records);
    this.#shared = new Shared(dag.history);
    return new Engine(dag, this.#shared);
  }

  clear(): void {
    this.#shared = undefined;
  }
}

export const viewOfRecords = (records: readonly Rec[], cache?: ViewCache): EngineView =>
  (cache?.engineFor(records) ?? new Engine(new Dag(records))).full();

export interface View {
  readonly members: ReadonlySet<string>;
  readonly revoked: ReadonlySet<string>;
  readonly noise: ReadonlyMap<string, string>;
  readonly admitter: ReadonlyMap<string, string>;
  readonly governing: ReadonlyMap<string, string>;
  readonly name: ReadonlyMap<string, string>;
  readonly eff: ReadonlySet<string>;
  readonly restoredOld?: ReadonlyMap<string, number> | undefined;
}

const EMPTY: View = {
  members: new Set(),
  revoked: new Set(),
  noise: new Map(),
  admitter: new Map(),
  governing: new Map(),
  name: new Map(),
  eff: new Set(),
};

export function viewOf(set: readonly Signed[], cache?: ViewCache): View {
  const records = recordsOf(set);
  if (records === undefined) return EMPTY;
  const v = viewOfRecords(records, cache);
  return {
    members: new Set(v.members),
    revoked: new Set(v.revoked),
    noise: v.noise,
    admitter: v.admitter,
    governing: v.governing,
    name: v.name,
    eff: v.eff,
    ...(v.restoredOld.size === 0 ? {} : { restoredOld: v.restoredOld }),
  };
}

export function validReadmitRecord(candidate: Signed, set: readonly Signed[]): boolean {
  const records = recordsOf([...set, candidate]);
  if (records === undefined) return false;
  const record = records.at(-1);
  if (record?.type !== "readmit") return false;
  const dag = new Dag(records);
  void dag.index;
  return valid(new Engine(dag), record.id);
}
