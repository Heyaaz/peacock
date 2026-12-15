import { hkdf } from "@noble/hashes/hkdf.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { lvCat } from "./cpace.js";
import { utf8 } from "./encoding.js";
import { LINK_SECRET_LENGTH, normalizePairingCode, pairingSlotOf } from "./pairing.js";

const EMPTY = new Uint8Array(0);

export const codePairingCi = (hostId: string, noiseStaticPub: Uint8Array, slot: string): Uint8Array =>
  lvCat(
    utf8("doriface/1.3 CPace pair-code"),
    utf8("A=device"),
    utf8("B=host"),
    utf8(hostId),
    noiseStaticPub,
    utf8(slot),
  );

const AGENT_CODE = utf8("doriface/1.3 agent pairing code");

export function agentPairingCode(handshakeHash: Uint8Array): string {
  const bytes = hkdf(sha512, handshakeHash, EMPTY, AGENT_CODE, 4);
  const digits = String(
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0) % 1_000_000,
  ).padStart(6, "0");
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

export function codePairingInputs(code: string, hostId: string, noiseStaticPub: Uint8Array) {
  const canonical = normalizePairingCode(code);
  return { prs: utf8(canonical), ci: codePairingCi(hostId, noiseStaticPub, pairingSlotOf(canonical)) };
}

export const codePairingPsk = (isk: Uint8Array): Uint8Array =>
  hkdf(sha512, isk, EMPTY, utf8("doriface/1.3 pair-code psk"), 32);

export function linkPairingPsk(linkSecret: Uint8Array, hostId: string, noiseStaticPub: Uint8Array): Uint8Array {
  if (linkSecret.byteLength !== LINK_SECRET_LENGTH) throw new RangeError("a link secret is 32 bytes");
  return hkdf(sha512, linkSecret, EMPTY, lvCat(utf8("doriface/1.3 pair-link psk"), utf8(hostId), noiseStaticPub), 32);
}
