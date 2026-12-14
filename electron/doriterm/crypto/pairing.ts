import { base64urlDecode, base64urlEncode, concatBytes, utf8 } from "./encoding.js";
import { hostIdOf } from "./identity.js";

export const PAIRING_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_PAIRING_WEB_ORIGIN = "https://app.doriterm.com";
export const PAIRING_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const PAIRING_CODE_LENGTH = 8;
export const PAIRING_SLOT_LENGTH = 3;
export const PAIRING_CODE_ATTEMPTS = 10;
export const LINK_SECRET_LENGTH = 32;

export const generateLinkSecret = (): Uint8Array => crypto.getRandomValues(new Uint8Array(LINK_SECRET_LENGTH));

export function generatePairingCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(PAIRING_CODE_LENGTH)), (byte) =>
    PAIRING_ALPHABET.charAt(byte & 31),
  ).join("");
}

export function normalizePairingCode(input: string): string {
  if (input.length > 4 * PAIRING_CODE_LENGTH) throw new Error("a pairing code is 8 characters");
  const code = input.toUpperCase().replaceAll(/[\s-]/g, "").replaceAll("O", "0").replaceAll(/[IL]/g, "1");
  if (code.length !== PAIRING_CODE_LENGTH || [...code].some((char) => !PAIRING_ALPHABET.includes(char))) {
    throw new Error(`a pairing code is ${PAIRING_CODE_LENGTH} characters of ${PAIRING_ALPHABET}`);
  }
  return code;
}

export const formatPairingCode = (code: string): string => {
  const canonical = normalizePairingCode(code);
  return `${canonical.slice(0, 4)} ${canonical.slice(4)}`;
};

export const pairingSlotOf = (code: string): string => normalizePairingCode(code).slice(0, PAIRING_SLOT_LENGTH);

export interface PairingOffer {
  readonly code: string;
  readonly linkSecret: Uint8Array;
  readonly expiresAt: number;
}

export const createPairingOffer = (now = Date.now()): PairingOffer => ({
  code: generatePairingCode(),
  linkSecret: generateLinkSecret(),
  expiresAt: now + PAIRING_TTL_MS,
});

export type PairingGuardState = "open" | "used" | "expired";

export class PairingGuard {
  readonly offer: PairingOffer;
  #state: PairingGuardState = "open";

  constructor(offer: PairingOffer) {
    this.offer = offer;
  }

  get state(): PairingGuardState {
    return this.#state;
  }

  claim(now = Date.now()): PairingOffer | undefined {
    this.#expireAt(now);
    return this.#state === "open" ? this.offer : undefined;
  }

  use(now = Date.now()): boolean {
    this.#expireAt(now);
    if (this.#state !== "open") return false;
    this.#state = "used";
    return true;
  }

  #expireAt(now: number): void {
    if (this.#state === "open" && now >= this.offer.expiresAt) this.#state = "expired";
  }
}

export function encodePairSlot(slot: string, noiseStaticPub: Uint8Array): Uint8Array {
  const validSlot = slot.length === PAIRING_SLOT_LENGTH && [...slot].every((char) => PAIRING_ALPHABET.includes(char));
  if (!validSlot || noiseStaticPub.byteLength !== 32)
    throw new Error("PAIR_SLOT carries a 3-character slot and a 32-byte key");
  return concatBytes(utf8(slot), noiseStaticPub);
}

export const PAIR_SLOT_CLEAR = new Uint8Array(0);

export interface PairingTarget {
  readonly hostId: string;
  readonly noiseStaticPub: Uint8Array;
  readonly signPub: Uint8Array;
  readonly linkSecret: Uint8Array;
  readonly relayUrl: string;
  readonly mesh?: boolean | undefined;
  readonly agent?: boolean | undefined;
}

export interface PairingLink extends PairingTarget {
  readonly webOrigin: string;
}

export interface ParsedPairingLink extends PairingTarget {
  readonly webOrigin?: string | undefined;
}

export const PAIRING_DEEP_LINK_PREFIX = "doriface://pair";

const WEBSOCKET_SCHEME: Readonly<Record<string, string>> = {
  "https:": "wss:",
  "wss:": "wss:",
  "http:": "ws:",
  "ws:": "ws:",
};

export function relayWebSocketUrl(relayUrl: string): string {
  if (!URL.canParse(relayUrl)) throw new Error(`the relay is not a URL: ${relayUrl}`);
  const url = new URL(relayUrl);
  const scheme = WEBSOCKET_SCHEME[url.protocol];
  if (scheme === undefined) throw new Error(`a relay URL is http(s) or ws(s), got ${url.protocol}`);
  return `${scheme}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
}

export function pairingWebOrigin(webOrigin: string): string {
  const url = URL.canParse(webOrigin) ? new URL(webOrigin) : undefined;
  if (url?.protocol !== "https:" && url?.protocol !== "http:") throw new Error("the web origin must be an HTTP(S) URL");
  return url.origin;
}

export function buildPairingUrl(link: PairingLink): string {
  return `${pairingWebOrigin(link.webOrigin)}/pair#${pairingFragment(link)}`;
}

export function buildPairingDeepLink(link: PairingTarget): string {
  return `${PAIRING_DEEP_LINK_PREFIX}#${pairingFragment(link)}`;
}

function pairingFragment(link: PairingTarget): string {
  return new URLSearchParams({
    h: link.hostId,
    k: base64urlEncode(link.noiseStaticPub),
    s: base64urlEncode(link.signPub),
    p: base64urlEncode(link.linkSecret),
    r: relayWebSocketUrl(link.relayUrl),
    ...(link.mesh === true ? { m: "1" } : {}),
    ...(link.agent === true ? { a: "1" } : {}),
  }).toString();
}

function isPairingDeepLink(url: URL): boolean {
  return (
    url.protocol === "doriface:" &&
    url.host.toLowerCase() === "pair" &&
    (url.pathname === "" || url.pathname === "/") &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    url.search === ""
  );
}

export function parsePairingLink(url: string): ParsedPairingLink {
  const parsed = new URL(url);
  const deep = parsed.protocol === "doriface:";
  if (deep && !isPairingDeepLink(parsed)) throw new Error("a pairing deep link is doriface://pair#…");
  if (!deep) pairingWebOrigin(url);
  const fragment = new URLSearchParams(parsed.hash.slice(1));
  const get = (key: string): string => {
    const value = fragment.get(key);
    if (value === null || value === "") throw new Error(`the pairing URL lacks ${key}=`);
    return value;
  };
  const key = (name: string): Uint8Array => {
    const encoded = get(name);
    if (encoded.length !== 43) throw new Error("the pairing URL has a bad key");
    return base64urlDecode(encoded);
  };
  if (!fragment.has("p") && fragment.has("c")) {
    throw new Error("this pairing link comes from an older host; issue a new pairing link there");
  }
  const noiseStaticPub = key("k");
  const signPub = key("s");
  const hostId = get("h");
  if (hostIdOf(signPub) !== hostId) throw new Error("the pairing URL's hostId does not match its signing key");
  const linkSecret = key("p");
  const relayUrl = relayWebSocketUrl(get("r"));
  return {
    ...(deep ? {} : { webOrigin: parsed.origin }),
    hostId,
    noiseStaticPub,
    signPub,
    linkSecret,
    relayUrl,
    mesh: fragment.get("m") === "1",
    agent: fragment.get("a") === "1",
  };
}

export function parsePairingUrl(url: string): PairingLink {
  const link = parsePairingLink(url);
  if (link.webOrigin === undefined) throw new Error("the pairing URL is a doriface:// deep link, not a web page");
  return { ...link, webOrigin: link.webOrigin };
}
