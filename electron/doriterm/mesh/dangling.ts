
import { door, holds, missingFor, type RefusalReason, shareIndex } from "./door.js";
import { cardOf, hashOf, isSigned, parseRecord, verifyCard } from "./records/codec.js";
import { MAX_DANGLING, type Signed } from "./records/types.js";

export interface DoorMerge {
  readonly stored: readonly Signed[];
  readonly dangling: readonly Signed[];
  readonly added: readonly Signed[];
  readonly refused: readonly { readonly record: Signed; readonly reason: RefusalReason }[];
  readonly dropped: readonly Signed[];
}

const copy = (record: Signed): string => `${hashOf(record)} ${record.sig}`;

function admittedKey(record: Signed): string | undefined {
  const body = parseRecord(record);
  if (body?.type === "readmit") return body.subject.signPub;
  if (body?.type !== "found" && body?.type !== "admit") return undefined;
  const card = cardOf(body);
  return card === undefined ? undefined : verifyCard(card)?.signPub;
}

export function mergeAtDoor(
  stored: readonly Signed[],
  dangling: readonly Signed[],
  incoming: readonly Signed[],
): DoorMerge {
  const set: Signed[] = [...stored];
  shareIndex(stored, set);
  const seen = new Set<string>();
  const held = new Map<string, { readonly record: Signed; readonly age: number }>();
  const waiting = new Map<string, string[]>();
  const added: Signed[] = [];
  const refused: { record: Signed; reason: RefusalReason }[] = [];
  const queue: { readonly record: Signed; readonly age: number }[] = [];
  let age = 0;
  for (const record of [...dangling, ...incoming]) {
    if (!isSigned(record)) {
      refused.push({ record, reason: "malformed" });
      continue;
    }
    const key = copy(record);
    if (seen.has(key) || holds(set, record)) continue;
    seen.add(key);
    queue.push({ record, age: age++ });
  }
  const wake = (key: string): void => {
    for (const hash of waiting.get(key) ?? []) {
      const entry = held.get(hash);
      if (entry === undefined) continue;
      held.delete(hash);
      queue.push(entry);
    }
    waiting.delete(key);
  };
  for (let next = 0; next < queue.length; next++) {
    const entry = queue[next];
    if (entry === undefined) break;
    const { record } = entry;
    const result = door(record, set);
    if (result.ok) {
      set.push(record);
      added.push(record);
      wake(`prev:${hashOf(record)}`);
      const key = admittedKey(record);
      if (key !== undefined) wake(`signer:${key}`);
    } else if (result.held) {
      const key =
        result.reason === "unknown signer" ? `signer:${parseRecord(record)?.by}` : `prev:${missingFor(record, set)[0]}`;
      held.set(hashOf(record), entry);
      waiting.set(key, [...(waiting.get(key) ?? []), hashOf(record)]);
    } else refused.push({ record, reason: result.reason });
  }
  const pool = [...held.values()].toSorted((a, b) => a.age - b.age).map((h) => h.record);
  const cut = Math.max(0, pool.length - MAX_DANGLING);
  return { stored: set, dangling: pool.slice(cut), added, refused, dropped: pool.slice(0, cut) };
}
