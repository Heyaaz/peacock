
import {
  cardOf,
  fitsBody,
  hashOf,
  isSignature,
  isSigned,
  meshIdOf,
  parseRecord,
  verifies,
  verifyCard,
} from "./records/codec.js";
import { MAX_OPEN_RECORDS, MAX_RECORDS, type RecordBody, type Signed } from "./records/types.js";
import { verifyReadmit } from "./records/readmit.js";
import { validReadmitRecord } from "./view/engine.js";

export type DoorReason =
  | "malformed"
  | "too large"
  | "bad signature"
  | "already stored"
  | "mesh log full"
  | "a second found"
  | "another mesh"
  | "unknown signer"
  | "dangling"
  | "bad card"
  | "bad readmission proof"
  | "invalid readmission"
  | "client record author"
  | "card inviter mismatch"
  | "rekey of another member"
  | "card nonce reused";

export type HoldReason = Extract<DoorReason, "dangling" | "unknown signer">;
export type RefusalReason = Exclude<DoorReason, HoldReason>;

export type DoorResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly held: true; readonly reason: HoldReason }
  | { readonly ok: false; readonly held: false; readonly reason: RefusalReason };

const OK: DoorResult = { ok: true };
const refuse = (reason: RefusalReason): DoorResult => ({ ok: false, held: false, reason });
const hold = (reason: HoldReason): DoorResult => ({ ok: false, held: true, reason });

interface StoredIndex {
  readonly hashes: Set<string>;
  readonly signers: Set<string>;
  readonly machines: Set<string>;
  readonly nonces: Map<string, string>;
  meshId: string | undefined;
  count: number;
  first: Signed | undefined;
  last: Signed | undefined;
}

const indexes = new WeakMap<readonly Signed[], StoredIndex>();

function add(index: StoredIndex, record: Signed): void {
  index.hashes.add(hashOf(record));
  const body = parseRecord(record);
  if (body === undefined) return;
  if (body.type === "found") index.meshId = meshIdOf(record);
  if (body.type === "readmit") {
    index.signers.add(body.subject.signPub);
    index.nonces.set(body.subject.nonce, body.subject.signPub);
    return;
  }
  const raw = cardOf(body);
  const card = raw === undefined ? undefined : verifyCard(raw);
  if (card === undefined) return;
  index.nonces.set(card.nonce, card.signPub);
  if (body.type !== "rekey") {
    index.signers.add(card.signPub);
    if (card.kind !== "client") index.machines.add(card.signPub);
  }
}

function indexOf(stored: readonly Signed[]): StoredIndex {
  let index = indexes.get(stored);
  const reused =
    index !== undefined &&
    index.count <= stored.length &&
    (index.count === 0 || (stored[0] === index.first && stored[index.count - 1] === index.last));
  if (index === undefined || !reused) {
    index = {
      hashes: new Set(),
      signers: new Set(),
      machines: new Set(),
      nonces: new Map(),
      meshId: undefined,
      count: 0,
      first: undefined,
      last: undefined,
    };
    indexes.set(stored, index);
  }
  for (let i = index.count; i < stored.length; i++) {
    const record = stored[i];
    if (record !== undefined) add(index, record);
  }
  index.count = stored.length;
  index.first = stored[0];
  index.last = stored.at(-1);
  return index;
}

export function shareIndex(source: readonly Signed[], copy: readonly Signed[]): void {
  const index = indexes.get(source);
  if (index === undefined || indexes.has(copy)) return;
  indexes.set(copy, {
    ...index,
    hashes: new Set(index.hashes),
    signers: new Set(index.signers),
    machines: new Set(index.machines),
    nonces: new Map(index.nonces),
  });
}

export const holds = (stored: readonly Signed[], record: Signed): boolean => indexOf(stored).hashes.has(hashOf(record));

export function missingFor(record: Signed, stored: readonly Signed[]): readonly string[] {
  const { hashes } = indexOf(stored);
  return (parseRecord(record)?.prev ?? []).filter((hash) => !hashes.has(hash));
}

function cardCheck(body: RecordBody, meshId: string, nonces: ReadonlyMap<string, string>): DoorResult {
  if (body.type !== "found" && body.type !== "admit" && body.type !== "rekey") return OK;
  const raw = cardOf(body);
  const card = raw === undefined ? undefined : verifyCard(raw);
  if (card === undefined || card.mesh !== meshId) return refuse("bad card");
  switch (body.type) {
    case "found":
      return card.signPub === body.by && card.inviter === "-" && card.kind !== "client" ? OK : refuse("bad card");
    case "admit":
      if (card.inviter !== body.by) return refuse("card inviter mismatch");
      return nonces.has(card.nonce) ? refuse("card nonce reused") : OK;
    case "rekey":
      return card.signPub === body.by && card.inviter === body.by ? OK : refuse("rekey of another member");
  }
}

export const isRemoval = (body: RecordBody): boolean =>
  body.type === "revoke" &&
  body.subject !== undefined &&
  "reason" in body.subject &&
  body.subject.reason !== "leave" &&
  body.subject.signPubs.some((key) => key !== body.by);

export function door(record: Signed, stored: readonly Signed[]): DoorResult {
  if (!isSigned(record)) return refuse("malformed");
  if (!fitsBody(record.body)) return refuse("too large");
  if (!isSignature(record.sig)) return refuse("bad signature");
  const body = parseRecord(record);
  if (body === undefined) return refuse("malformed");
  if (!verifies("record", record, body.by)) return refuse("bad signature");
  const set = indexOf(stored);
  if (set.hashes.has(hashOf(record))) return refuse("already stored");
  if (set.hashes.size >= MAX_RECORDS) return refuse("mesh log full");
  if (set.hashes.size >= MAX_OPEN_RECORDS && !isRemoval(body)) return refuse("mesh log full");
  if (body.type === "found") {
    if (set.meshId !== undefined) return refuse("a second found");
    return body.mesh === "-" ? cardCheck(body, "-", set.nonces) : refuse("another mesh");
  }
  if (set.meshId === undefined || body.mesh !== set.meshId) return refuse("another mesh");
  if (!set.signers.has(body.by)) return hold("unknown signer");
  if (!set.machines.has(body.by)) return refuse("client record author");
  if (body.prev.some((hash) => !set.hashes.has(hash))) return hold("dangling");
  if (body.type === "readmit") {
    if (!verifyReadmit(body.mesh, body.subject)) return refuse("bad readmission proof");
    const prior = set.nonces.get(body.subject.nonce);
    if (prior !== undefined && prior !== body.subject.signPub) return refuse("card nonce reused");
    return validReadmitRecord(record, stored) ? OK : refuse("invalid readmission");
  }
  return cardCheck(body, body.mesh, set.nonces);
}
