import { ed25519 } from "@noble/curves/ed25519.js";
import {
  fromBase64Url,
  HOST_ID_PATTERN,
  hostIdOf,
  isPairSlotExpiry,
  NOISE_STATIC_PUB_BYTES,
  normalizePairCode,
  PAIR_SLOT_SIGNATURE_BYTES,
  pairSlotOf,
  pairSlotStatement,
  SIGN_PUB_BYTES,
} from "./wire/index.js";

export interface PairSlotRecord {
  readonly hostId: string;
  readonly noiseStaticPub: Uint8Array;
  readonly signPub: Uint8Array;
  readonly expiresAt?: number;
  readonly slotSig?: Uint8Array;
}

export class PairLookupError extends Error {
  override readonly name = "PairLookupError";
  readonly status: number;

  constructor(status: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

export interface PairLookupOptions {
  readonly relayUrl: string;
  readonly code: string;
  readonly signal?: AbortSignal;
  readonly fetch?: (url: string, init?: { readonly signal?: AbortSignal }) => Promise<Response>;
  readonly now?: () => number;
}

function httpUrl(relayUrl: string): string {
  return relayUrl.replace(/^ws(s?):\/\//i, "http$1://");
}

async function jsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    throw new PairLookupError(502, "the relay's pairing answer is not JSON", { cause: error });
  }
}

function field(body: unknown, name: string): unknown {
  return typeof body === "object" && body !== null ? Object.getOwnPropertyDescriptor(body, name)?.value : undefined;
}

async function parseRecord(body: unknown): Promise<PairSlotRecord | undefined> {
  const hostId = field(body, "hostId");
  const noise = field(body, "noiseStaticPub");
  const sign = field(body, "signPub");
  if (typeof hostId !== "string" || typeof noise !== "string" || typeof sign !== "string") return undefined;
  const noiseStaticPub = fromBase64Url(noise);
  const signPub = fromBase64Url(sign);
  if (!HOST_ID_PATTERN.test(hostId) || noiseStaticPub?.byteLength !== NOISE_STATIC_PUB_BYTES) return undefined;
  if (signPub?.byteLength !== SIGN_PUB_BYTES || (await hostIdOf(signPub)) !== hostId) return undefined;
  const expiresAt = field(body, "expiresAt");
  const sig = field(body, "slotSig");
  if (expiresAt === undefined && sig === undefined) return { hostId, noiseStaticPub, signPub };
  const slotSig = typeof sig === "string" ? fromBase64Url(sig) : undefined;
  if (!isPairSlotExpiry(expiresAt) || slotSig?.byteLength !== PAIR_SLOT_SIGNATURE_BYTES) return undefined;
  return { hostId, noiseStaticPub, signPub, expiresAt, slotSig };
}

export const PAIR_OFFER_TTL_MS = 10 * 60 * 1000;
export const PAIR_SLOT_CLOCK_ALLOWANCE_MS = 10 * 60 * 1000;

export const UNSIGNED_SLOT_REASON =
  "this host did not sign its pairing key: it or its relay is older than v1.9; update doriface-host and its relay, or use its link or QR code";

export type PairSlotVerdict = "signed" | "unsigned" | "bad-signature" | "expired" | "too-far-ahead";

export function pairSlotVerdict(record: PairSlotRecord, slot: string, now: number): PairSlotVerdict {
  const { expiresAt, slotSig } = record;
  if (expiresAt === undefined || slotSig === undefined) return "unsigned";
  const statement = pairSlotStatement(slot, record.noiseStaticPub, expiresAt);
  let valid = false;
  try {
    valid = ed25519.verify(slotSig, statement, record.signPub);
  } catch {
    valid = false;
  }
  if (!valid) return "bad-signature";
  if (expiresAt < now - PAIR_SLOT_CLOCK_ALLOWANCE_MS) return "expired";
  if (expiresAt > now + PAIR_OFFER_TTL_MS + PAIR_SLOT_CLOCK_ALLOWANCE_MS) return "too-far-ahead";
  return "signed";
}

const VERDICT_REASONS: Readonly<Record<Exclude<PairSlotVerdict, "signed">, string>> = {
  unsigned: UNSIGNED_SLOT_REASON,
  "bad-signature": "the relay's pairing answer is not signed by the host it names; do not pair through this relay",
  expired: "the relay's pairing answer has expired; ask for a new code, or check this computer's clock",
  "too-far-ahead": "the relay's pairing answer expires too far ahead; check this computer's clock and the host's",
};

export function pairSlotRefusal(verdict: Exclude<PairSlotVerdict, "signed">): string {
  return VERDICT_REASONS[verdict];
}

export async function lookupPairSlot(options: PairLookupOptions): Promise<PairSlotRecord | undefined> {
  const now = options.now ?? Date.now;
  const code = normalizePairCode(options.code);
  if (code === undefined) throw new PairLookupError(400, "a pairing code is 8 characters from 0-9 and A-Z");
  const url = new URL(`/v1/pair/${pairSlotOf(code)}`, httpUrl(options.relayUrl)).toString();
  const init = options.signal === undefined ? {} : { signal: options.signal };
  const response = await (options.fetch ?? fetch)(url, init);
  if (response.status === 404) return undefined;
  if (!response.ok) throw new PairLookupError(response.status, `pairing lookup failed with HTTP ${response.status}`);
  const record = await parseRecord(await jsonBody(response));
  if (record === undefined) throw new PairLookupError(502, "the relay's pairing answer is malformed");
  const verdict = pairSlotVerdict(record, pairSlotOf(code), now());
  if (verdict !== "signed") throw new PairLookupError(502, pairSlotRefusal(verdict));
  return record;
}
