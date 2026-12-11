import { assertCpaceShare, cpaceRespond } from "./cpace.js";
import { concatBytes } from "./encoding.js";
import {
  HYBRID_PATTERNS,
  HybridKind,
  hybridPrologue,
  isHybridKind,
  kemKeyFor,
  splitHybridFirstMessage,
} from "./hybrid-kinds.js";
import { prologueFor } from "./identity.js";
import { SessionKind, splitFirstMessage } from "./kinds.js";
import { CloseCode, SecureLinkError } from "./link.js";
import { Handshake, type KemTestOptions } from "./noise/handshake.js";
import type { KemKeyPair } from "./noise/kem.js";
import { codePairingInputs, codePairingPsk, linkPairingPsk } from "./pairing-keys.js";
import { decodeHello, encodeReply, fitLanUrls, type Hello } from "./payloads.js";
import type { StaticKey } from "./static-key.js";

/**
 * What a host that speaks the hybrid kinds holds (contract v1.14): its signed suite record, and its static ML-KEM keys,
 * the current one and, during a rotation's grace, the previous one. A host without it reads hybrid kinds as unknown.
 */
export interface HostSuite {
  readonly record: Uint8Array;
  readonly kemKeys: readonly KemKeyPair[];
}

/** A client's first message, read and authenticated by the host but not answered yet. */
export interface ReadFlight {
  /** The session's role, whichever kind byte carried it. */
  readonly role: SessionKind;
  readonly suite: "x25519" | "hybrid";
  /** A typed-code pairing's CPace sid and share. */
  readonly cpace: { readonly sid: Uint8Array; readonly ya: Uint8Array } | undefined;
  readonly handshake: Handshake;
  readonly hello: Hello;
  readonly remoteStatic: Uint8Array;
}

/** What the host pairs with, chosen by its authorization; a session needs nothing. */
export type HostPairingSecret =
  | { readonly mode: "code"; readonly code: string }
  | { readonly mode: "link"; readonly linkSecret: Uint8Array };

/** Fixed randomness, for tests only (not exported from the package). */
export interface HostFlightTestOptions {
  readonly ephemeralSecret?: Uint8Array;
  readonly cpaceScalar?: bigint;
  readonly kem?: KemTestOptions;
}

const HYBRID_ROLES = {
  [HybridKind.SessionPq]: SessionKind.Session,
  [HybridKind.PairCodePq]: SessionKind.PairCode,
  [HybridKind.PairLinkPq]: SessionKind.PairLink,
  [HybridKind.SessionPqEph]: SessionKind.Session,
} as const;

/**
 * Reads a client's first message: splits it by kind, checks a typed code's CPace share before any Noise work, then
 * reads message 1 under the kind's prologue and decodes its payload. Nothing here depends on a pairing secret, so a
 * caller may refuse afterwards without having tested any code. Throws on any failure; a session-pq message naming no
 * static ML-KEM key this host holds throws 4414 before any KEM work.
 */
export async function readClientFlight(
  bytes: Uint8Array,
  hostId: string,
  staticKey: StaticKey,
  test: HostFlightTestOptions = {},
  suite?: HostSuite,
): Promise<ReadFlight> {
  if (suite !== undefined && isHybridKind(bytes[0])) return readHybridFlight(bytes, hostId, staticKey, test, suite);
  const message = splitFirstMessage(bytes);
  const cpace = message.kind === SessionKind.PairCode ? { sid: message.sid, ya: message.ya } : undefined;
  if (cpace !== undefined) assertCpaceShare(cpace.ya);
  const pattern = message.kind === SessionKind.Session ? "IK" : "IKpsk2";
  const handshake = new Handshake({
    pattern,
    role: "responder",
    prologue: prologueFor(hostId, message.kind, cpace === undefined ? undefined : concatBytes(cpace.sid, cpace.ya)),
    staticKey,
    ephemeralSecret: test.ephemeralSecret,
  });
  const hello = decodeHello(pattern, await handshake.readMessage(message.noise));
  return { role: message.kind, suite: "x25519", cpace, handshake, hello, remoteStatic: remoteOf(handshake) };
}

async function readHybridFlight(
  bytes: Uint8Array,
  hostId: string,
  staticKey: StaticKey,
  test: HostFlightTestOptions,
  suite: HostSuite,
): Promise<ReadFlight> {
  const message = splitHybridFirstMessage(bytes);
  let localKem: Uint8Array | undefined;
  if (message.kind === HybridKind.SessionPq) {
    localKem = kemKeyFor(message.kemId, suite.kemKeys)?.secretKey;
    if (localKem === undefined)
      throw new SecureLinkError(CloseCode.StaleSuiteRecord, "no static ML-KEM key by that id");
  }
  const cpace = message.kind === HybridKind.PairCodePq ? { sid: message.sid, ya: message.ya } : undefined;
  if (cpace !== undefined) assertCpaceShare(cpace.ya);
  const handshake = new Handshake({
    pattern: HYBRID_PATTERNS[message.kind],
    role: "responder",
    prologue: hybridPrologue(hostId, message),
    staticKey,
    localKem,
    ephemeralSecret: test.ephemeralSecret,
    kemTest: test.kem,
  });
  const role = HYBRID_ROLES[message.kind];
  const payload = await handshake.readMessage(message.noise);
  const hello = decodeHello(role === SessionKind.Session ? "IK" : "IKpsk2", payload, {
    early: message.kind !== HybridKind.SessionPqEph,
  });
  return { role, suite: "hybrid", cpace, handshake, hello, remoteStatic: remoteOf(handshake) };
}

function remoteOf(handshake: Handshake): Uint8Array {
  const remoteStatic = handshake.remoteStatic;
  if (remoteStatic === undefined) throw new Error("message 1 carried no static key");
  return remoteStatic;
}

/**
 * Answers an authorized first message: for a pairing, the psk from the secret the host chose (CPace for a typed code,
 * keyed by the code), then message 2 with the LAN URLs, preceded by `Yb` for a typed code. The suite record follows the
 * line for a hybrid kind and for a hello that carried `"pq":1`, and for nothing else (contract v1.14).
 */
export async function answerClientFlight(
  flight: ReadFlight,
  hostId: string,
  staticKey: StaticKey,
  secret: HostPairingSecret | undefined,
  lanUrls: readonly string[],
  test: HostFlightTestOptions = {},
  recordBatching = false,
  record?: Uint8Array,
): Promise<Uint8Array> {
  const { role, handshake, cpace } = flight;
  let share: Uint8Array = new Uint8Array(0);
  if (role === SessionKind.PairLink) {
    if (secret?.mode !== "link") throw new Error("a link pairing needs the offer's link secret");
    handshake.setPsk(linkPairingPsk(secret.linkSecret, hostId, staticKey.publicKey));
  } else if (role === SessionKind.PairCode && cpace !== undefined) {
    if (secret?.mode !== "code") throw new Error("a typed-code pairing needs the offer's code");
    const inputs = { ...codePairingInputs(secret.code, hostId, staticKey.publicKey), sid: cpace.sid };
    const answer = cpaceRespond(inputs, cpace.ya, test.cpaceScalar === undefined ? {} : { scalar: test.cpaceScalar });
    handshake.setPsk(codePairingPsk(answer.isk));
    share = answer.share;
  }
  if (flight.suite === "hybrid" && record === undefined) throw new Error("a hybrid reply carries the suite record");
  const sent = flight.suite === "hybrid" || flight.hello.pq === true ? record : undefined;
  const options = { recordBatching, pq: sent !== undefined };
  const replyPayload =
    recordBatching || sent !== undefined
      ? encodeReply(fitLanUrls(lanUrls, options), { recordBatching }, sent)
      : encodeReply(lanUrls);
  return concatBytes(share, await handshake.writeMessage(replyPayload));
}
