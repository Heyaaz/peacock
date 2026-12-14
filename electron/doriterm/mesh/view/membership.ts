
import { fallbacks } from "../names.js";
import { type Dag, isAdmission, type Rec, type RecordSet, subjectsOf } from "./dag.js";
import type { Status } from "./status.js";

export interface MemberView {
  readonly members: readonly string[];
  readonly revoked: readonly string[];
  readonly noise: ReadonlyMap<string, string>;
  readonly rekeyed: ReadonlyMap<string, string>;
  readonly admitter: ReadonlyMap<string, string>;
  readonly governing: ReadonlyMap<string, string>;
  readonly name: ReadonlyMap<string, string>;
  readonly hostId: ReadonlyMap<string, string>;
  readonly restoredOld: ReadonlyMap<string, number>;
}

export type RuleView = Pick<MemberView, "revoked" | "governing" | "rekeyed" | "restoredOld">;

export const ruleViewOf = (v: MemberView): RuleView => ({
  revoked: v.revoked,
  governing: v.governing,
  rekeyed: v.rekeyed,
  restoredOld: v.restoredOld,
});

export interface EngineView extends MemberView {
  readonly eff: ReadonlySet<string>;
}

function latest(dag: Dag, recs: readonly Rec[]): Rec | undefined {
  const maximal: Rec[] = [];
  for (let i = recs.length - 1; i >= 0; i--) {
    const r = recs[i];
    if (r !== undefined && !maximal.some((m) => dag.inPast(m.id, r.id))) maximal.push(r);
  }
  return maximal.reduce<Rec | undefined>((min, r) => (min === undefined || r.id < min.id ? r : min), undefined);
}

function group(recs: readonly Rec[], keysOf: (r: Rec) => readonly string[]): ReadonlyMap<string, readonly Rec[]> {
  const out = new Map<string, Rec[]>();
  for (const r of recs)
    for (const k of new Set(keysOf(r))) {
      const list = out.get(k);
      if (list === undefined) out.set(k, [r]);
      else list.push(r);
    }
  return out;
}

function governingAdmissions(
  dag: Dag,
  order: readonly Rec[],
  effective: readonly Rec[],
  revokes: Grouped,
  restoredOld: ReadonlyMap<string, number>,
) {
  const admissions = group(effective.filter(isAdmission), (r) => (r.subject === undefined ? [] : [r.subject]));
  const keys = new Set(order.filter(isAdmission).flatMap((r) => (r.subject === undefined ? [] : [r.subject])));
  const out: (readonly [string, Rec])[] = [];
  for (const k of keys) {
    if (restoredOld.has(k)) continue;
    const against = revokes.get(k) ?? [];
    const gov = admissions.get(k)?.find((a) => against.every((v) => dag.inPast(a.id, v.id)));
    if (gov !== undefined) out.push([k, gov]);
  }
  const position = dag.index.position;
  return out.toSorted((a, b) => (position.get(a[1].id) ?? 0) - (position.get(b[1].id) ?? 0));
}

type Grouped = ReadonlyMap<string, readonly Rec[]>;

export function membership(dag: Dag, S: RecordSet, statuses: ReadonlyMap<string, Status>): MemberView {
  const order = dag.index.relevant.filter((id) => S.has(id)).map((id) => dag.rec(id));
  const effective = order.filter((r) => statuses.get(r.id) === "eff");
  const revokes = group(
    effective.filter((r) => r.type === "revoke"),
    subjectsOf,
  );
  const restoredOld = new Map<string, number>();
  for (const r of order) {
    const status = statuses.get(r.id);
    if (
      r.readmit !== undefined &&
      (status === "eff" || status === "restore-conflict") &&
      !restoredOld.has(r.readmit.old)
    )
      restoredOld.set(r.readmit.old, r.readmit.at);
  }
  const ordered = governingAdmissions(dag, order, effective, revokes, restoredOld);
  const members = ordered.map(([k]) => k);
  const governed = new Set(members);
  const admitted = new Set(order.filter(isAdmission).flatMap((r) => (r.subject === undefined ? [] : [r.subject])));
  const revoked = [...admitted].filter((k) => !governed.has(k) && (revokes.has(k) || restoredOld.has(k))).toSorted();
  const updates = group(
    effective.filter((r) => r.type === "rekey" || r.type === "name"),
    (r) => (r.subject === undefined ? [] : [`${r.type}:${r.subject}`]),
  );
  const noise = new Map<string, string>();
  const rekeyed = new Map<string, string>();
  const admitter = new Map<string, string>();
  const governing = new Map<string, string>();
  const name = new Map<string, string>();
  const hostId = new Map<string, string>();
  const taken = new Set<string>();
  for (const [k, gov] of ordered) {
    admitter.set(k, gov.by);
    governing.set(k, gov.id);
    const after = (type: "rekey" | "name"): readonly Rec[] =>
      (updates.get(`${type}:${k}`) ?? []).filter((r) => dag.inPast(r.id, gov.id));
    const rekey = latest(dag, after("rekey"))?.card;
    if (rekey !== undefined) rekeyed.set(k, rekey.noise);
    const card = rekey ?? gov.card;
    if (card !== undefined) noise.set(k, card.noise);
    const host = gov.card?.hostId ?? "";
    hostId.set(k, host);
    const wanted = latest(dag, after("name"))?.name ?? gov.card?.name ?? "";
    const options = [wanted, ...fallbacks(wanted, host)];
    const chosen = options.find((option) => !taken.has(option)) ?? options[options.length - 1] ?? wanted;
    taken.add(chosen);
    name.set(k, chosen);
  }
  return { members, revoked, noise, rekeyed, admitter, governing, name, hostId, restoredOld };
}

export const withEff = (v: MemberView, eff: ReadonlySet<string>): EngineView => ({
  members: v.members,
  revoked: v.revoked,
  eff,
  noise: v.noise,
  rekeyed: v.rekeyed,
  admitter: v.admitter,
  governing: v.governing,
  name: v.name,
  hostId: v.hostId,
  restoredOld: v.restoredOld,
});
