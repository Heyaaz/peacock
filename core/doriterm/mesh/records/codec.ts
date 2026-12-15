import { base32Encode, base64urlDecode, base64urlEncode, hostIdOf } from "../../crypto/index.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { checkName } from "../names.js";
import { isObject, type JsonObject, parseIJsonObject } from "./json.js";
import { parseReadmit, readmittedCard, verifyReadmit } from "./readmit.js";
import { isKey, isNonce, signWith, verifiesWith } from "./signature.js";
import {
  type CardBody,
  MAX_BODY_BYTES,
  MAX_PREV,
  MAX_REVOKE_SUBJECTS,
  MEMBER_KINDS,
  type MemberKind,
  READMIT_RECORD_VERSION,
  RECORD_TYPES,
  type RecordBody,
  type RecordType,
  REVOKE_REASONS,
  type Signed,
  type Subject,
} from "./types.js";

const RECORD_PREFIX = "doriface-mesh/1";
const CARD_PREFIX = "doriface-mesh/1 card";
const encoder = new TextEncoder();

export { isKey, isSignature } from "./signature.js";

export const fitsBody = (text: string): boolean =>
  text.length <= MAX_BODY_BYTES && encoder.encode(text).byteLength <= MAX_BODY_BYTES;

export function verifies(prefix: "record" | "card", signed: Signed, signPub: string): boolean {
  return verifiesWith(prefix === "record" ? RECORD_PREFIX : CARD_PREFIX, signed, signPub);
}

export const encodeBody = (body: RecordBody | CardBody): string => JSON.stringify(body);
const hashes = new WeakMap<Signed, string>();
const bodies = new WeakMap<Signed, RecordBody | null>();

export function hashOf(record: Signed): string {
  const known = hashes.get(record);
  if (known !== undefined) return known;
  const hash = base64urlEncode(sha256(encoder.encode(record.body)));
  hashes.set(record, hash);
  return hash;
}
export const meshIdOf = (found: Signed): string => base32Encode(sha256(encoder.encode(found.body)).subarray(0, 16));

export const signRecord = (body: RecordBody, signSecret: Uint8Array): Signed =>
  signWith(RECORD_PREFIX, encodeBody(body), signSecret);
export const signCard = (body: CardBody, signSecret: Uint8Array): Signed =>
  signWith(CARD_PREFIX, encodeBody(body), signSecret);

export const isSigned = (value: unknown): value is Signed =>
  isObject(value) && typeof value["body"] === "string" && typeof value["sig"] === "string";
const isRecordType = (value: unknown): value is RecordType => RECORD_TYPES.some((type) => type === value);
const distinct = (items: readonly string[]): boolean => new Set(items).size === items.length;
const strings = (value: unknown): readonly string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === "string") ? value : undefined;

function subjectOf(type: Exclude<RecordType, "readmit">, raw: unknown): Subject | undefined | false {
  if (type === "ack") return raw === undefined ? undefined : false;
  if (!isObject(raw)) return false;
  if (type === "found" || type === "admit" || type === "rekey") {
    return isSigned(raw["card"]) ? { card: raw["card"] } : false;
  }
  if (type === "revoke") {
    const keys = strings(raw["signPubs"]);
    const reason = REVOKE_REASONS.find((r) => r === raw["reason"]);
    const ok = keys !== undefined && keys.length >= 1 && keys.length <= MAX_REVOKE_SUBJECTS;
    return ok && reason !== undefined && distinct(keys) && keys.every(isKey) ? { signPubs: keys, reason } : false;
  }
  const { signPub, name } = raw;
  return isKey(signPub) && typeof name === "string" && checkName(name) ? { signPub, name } : false;
}

function recordBodyOf(body: JsonObject): RecordBody | undefined {
  const { v, mesh, type, by, n, prev, at } = body;
  if (typeof mesh !== "string" || !isRecordType(type) || !isKey(by)) return undefined;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || (at !== undefined && typeof at !== "string")) {
    return undefined;
  }
  const parents = strings(prev);
  if (parents === undefined || !distinct(parents) || !parents.every(isKey)) return undefined;
  const founding = type === "found";
  if (founding ? parents.length !== 0 || n !== 1 : parents.length < 1 || parents.length > MAX_PREV) return undefined;
  const header = { mesh, by, n, prev: parents, ...(at === undefined ? {} : { at }) };
  if (type === "readmit") {
    const subject = parseReadmit(body["subject"]);
    return v === READMIT_RECORD_VERSION && subject !== undefined ? { ...header, v, type, subject } : undefined;
  }
  if (v !== 2) return undefined;
  const subject = subjectOf(type, body["subject"]);
  if (subject === false) return undefined;
  return {
    ...header,
    v,
    type,
    ...(subject === undefined ? {} : { subject }),
  };
}

export function parseRecord(record: Signed): RecordBody | undefined {
  if (!isSigned(record)) return undefined;
  const known = bodies.get(record);
  if (known !== undefined) return known ?? undefined;
  const json = fitsBody(record.body) ? parseIJsonObject(record.body) : undefined;
  const body = json === undefined ? undefined : recordBodyOf(json);
  bodies.set(record, body ?? null);
  return body;
}

function cardBodyOf(body: JsonObject): CardBody | undefined {
  const { v, kind, mesh, inviter, nonce, hostId, signPub, noisePub, devicePub, name, hcId } = body;
  if (v !== 1 && v !== 2) return undefined;
  const memberKind: MemberKind | undefined = v === 1 ? "machine" : MEMBER_KINDS.find((known) => known === kind);
  if (memberKind === undefined) return undefined;
  if (!isKey(signPub) || !isKey(noisePub) || (devicePub !== undefined && !isKey(devicePub))) {
    return undefined;
  }
  if (memberKind === "client" && devicePub === undefined) return undefined;
  if (typeof mesh !== "string" || typeof inviter !== "string" || typeof nonce !== "string") return undefined;
  if (!isNonce(nonce) || typeof hostId !== "string" || typeof hcId !== "string") return undefined;
  if (typeof name !== "string" || !checkName(name)) return undefined;
  if (hostIdOf(base64urlDecode(signPub)) !== hostId) return undefined;
  return {
    v,
    kind: memberKind,
    mesh,
    inviter,
    nonce,
    hostId,
    signPub,
    noisePub,
    ...(devicePub === undefined ? {} : { devicePub }),
    name,
    hcId,
  };
}

const checkedCards = new Map<string, CardBody | null>();
const MAX_CHECKED_CARDS = 4096;

export function verifyCard(card: Signed): CardBody | undefined {
  if (!isSigned(card) || !fitsBody(card.body)) return undefined;
  const key = `${card.sig}.${hashOf(card)}`;
  const known = checkedCards.get(key);
  if (known !== undefined) return known ?? undefined;
  const raw = parseIJsonObject(card.body);
  const body = raw === undefined ? undefined : cardBodyOf(raw);
  const checked = body !== undefined && verifies("card", card, body.signPub) ? body : undefined;
  if (checkedCards.size >= MAX_CHECKED_CARDS) checkedCards.delete(checkedCards.keys().next().value ?? "");
  checkedCards.set(key, checked ?? null);
  return checked;
}

export function cardOf(body: RecordBody): Signed | undefined {
  const subject = body.subject;
  return subject !== undefined && "card" in subject ? subject.card : undefined;
}

export function memberCardOf(body: RecordBody): CardBody | undefined {
  if (body.type === "readmit")
    return verifyReadmit(body.mesh, body.subject) ? readmittedCard(body.mesh, body.by, body.subject) : undefined;
  const card = cardOf(body);
  return card === undefined ? undefined : verifyCard(card);
}
