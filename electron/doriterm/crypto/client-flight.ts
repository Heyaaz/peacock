import { concatBytes } from "./encoding.js";
import { checkHybridReplySize, HYBRID_PATTERNS, HybridKind } from "./hybrid-kinds.js";
import { cpaceInitiate } from "./cpace.js";
import { prologueFor } from "./identity.js";
import { checkReplySize, SessionKind, SID_LENGTH } from "./kinds.js";
import { Handshake, type KemTestOptions } from "./noise/handshake.js";
import { kemIdOf } from "./noise/kem.js";
import { codePairingInputs, codePairingPsk, linkPairingPsk } from "./pairing-keys.js";
import { decodeReplyPayload, encodePairingHello, encodeSessionHello, PayloadError, type Stream } from "./payloads.js";
import type { StaticKey } from "./static-key.js";

/**
 * What a client offers beyond X25519 (contract v1.14): `opt-in` sends `"pq":1` on an X25519 kind so a host that
 * publishes a suite record hands it over; `hybrid` dials a hybrid kind: session-pq (`0x05`) with the record's
 * `kemKey`, session-pq-eph (`0x08`) without one, and pair-code-pq or pair-link-pq for a pairing.
 */
export type ClientSuite =
  | { readonly kind: "opt-in" }
  | { readonly kind: "hybrid"; readonly kemKey?: Uint8Array | undefined };

/** How a device pairs: with the typed code (CPace) or with the link secret from the pairing URL. */
export type PairingSecret =
  | { readonly mode: "code"; readonly code: string; readonly name: string }
  | { readonly mode: "link"; readonly linkSecret: Uint8Array; readonly name: string };

export interface ClientFlightOptions {
  readonly hostId: string;
  readonly staticKey: StaticKey;
  /** The host's Noise static public key. */
  readonly remoteStatic: Uint8Array;
  /** Present to pair; absent for every session after pairing. */
  readonly pairing?: PairingSecret | undefined;
  /** Session only: the first stream bytes (at most 4096), sent inside message 1. */
  readonly early?: Uint8Array | undefined;
  /** What the session carries (absent: the hc stream; a pairing takes only `"mesh"`, a machine join). */
  readonly stream?: Stream | undefined;
  /** Whether to advertise Noise-record batching capability (`"batch":1`) in message 1. */
  readonly recordBatching?: boolean | undefined;
  readonly suite?: ClientSuite | undefined;
}

/** Fixed randomness, for tests only (not exported from the package). */
export interface ClientFlightTestOptions {
  readonly ephemeralSecret?: Uint8Array;
  readonly cpaceScalar?: bigint;
  readonly sid?: Uint8Array;
  readonly kem?: KemTestOptions;
}

export interface ClientFlight {
  /** The session's role: a session, or a pairing by typed code or by link, whichever kind byte carried it. */
  readonly kind: SessionKind;
  readonly suite: "x25519" | "hybrid";
  /** The first message to send: the kind byte, the CPace sid and share for a typed code, and Noise message 1. */
  readonly first: Uint8Array;
  /** Reads the host's first message; returns the finished handshake, LAN URLs, and negotiated batching state. */
  reply(bytes: Uint8Array): Promise<{
    readonly handshake: Handshake;
    readonly lanUrls: readonly string[];
    readonly recordBatching: boolean;
    /** The host's suite record from message 2, unverified: the caller checks it against the host it knows. */
    readonly suiteRecord: Uint8Array | undefined;
  }>;
}

/** Builds the client's first message for its kind (contract v1.3 "Session kinds", v1.14 "Post-quantum key exchange"). */
export async function clientFlight(
  opts: ClientFlightOptions,
  test: ClientFlightTestOptions = {},
): Promise<ClientFlight> {
  const pairing = opts.pairing;
  const hybrid = opts.suite?.kind === "hybrid";
  const kemKey = opts.suite?.kind === "hybrid" ? opts.suite.kemKey : undefined;
  const base = {
    role: "initiator",
    staticKey: opts.staticKey,
    remoteStatic: opts.remoteStatic,
    ephemeralSecret: test.ephemeralSecret,
    remoteKem: kemKey,
    kemTest: test.kem,
  } as const;
  const helloOptions = { recordBatching: opts.recordBatching === true, pq: opts.suite?.kind === "opt-in" };
  if (pairing === undefined) {
    if (hybrid && kemKey === undefined && (opts.early?.byteLength ?? 0) > 0) {
      throw new PayloadError("session-pq-eph carries no early bytes");
    }
    const wire = !hybrid ? SessionKind.Session : kemKey === undefined ? HybridKind.SessionPqEph : HybridKind.SessionPq;
    const kemId = wire === HybridKind.SessionPq && kemKey !== undefined ? kemIdOf(kemKey) : new Uint8Array(0);
    const pattern = wire === SessionKind.Session ? "IK" : HYBRID_PATTERNS[wire];
    const handshake = new Handshake({ ...base, pattern, prologue: prologueFor(opts.hostId, wire, kemId) });
    const message1 = await handshake.writeMessage(encodeSessionHello(opts.early, opts.stream, helloOptions));
    return finishing(SessionKind.Session, wire, handshake, concatBytes(Uint8Array.of(wire), kemId, message1), opts);
  }
  if (opts.stream !== undefined && opts.stream !== "mesh") {
    throw new PayloadError(`stream "${opts.stream}" is not valid on a pairing`);
  }
  const hello = encodePairingHello(pairing.name, opts.stream, helloOptions);
  if (pairing.mode === "link") {
    const wire = hybrid ? HybridKind.PairLinkPq : SessionKind.PairLink;
    const prologue = prologueFor(opts.hostId, wire);
    const psk = linkPairingPsk(pairing.linkSecret, opts.hostId, opts.remoteStatic);
    const pattern = hybrid ? HYBRID_PATTERNS[HybridKind.PairLinkPq] : "IKpsk2";
    const handshake = new Handshake({ ...base, remoteKem: undefined, pattern, prologue, psk });
    const first = concatBytes(Uint8Array.of(wire), await handshake.writeMessage(hello));
    return finishing(SessionKind.PairLink, wire, handshake, first, opts);
  }
  const wire = hybrid ? HybridKind.PairCodePq : SessionKind.PairCode;
  const sid = test.sid ?? crypto.getRandomValues(new Uint8Array(SID_LENGTH));
  const cpace = cpaceInitiate(
    { ...codePairingInputs(pairing.code, opts.hostId, opts.remoteStatic), sid },
    test.cpaceScalar === undefined ? {} : { scalar: test.cpaceScalar },
  );
  const prologue = prologueFor(opts.hostId, wire, concatBytes(sid, cpace.share));
  const pattern = hybrid ? HYBRID_PATTERNS[HybridKind.PairCodePq] : "IKpsk2";
  const handshake = new Handshake({ ...base, remoteKem: undefined, pattern, prologue });
  const msg1 = await handshake.writeMessage(hello);
  const first = concatBytes(Uint8Array.of(wire), sid, cpace.share, msg1);
  return finishing(SessionKind.PairCode, wire, handshake, first, opts, (yb) =>
    handshake.setPsk(codePairingPsk(cpace.finish(yb))),
  );
}

/** The reply step: check the size, split off `Yb` for a typed code and set the psk from it, then read message 2. */
function finishing(
  kind: SessionKind,
  wire: number,
  handshake: Handshake,
  first: Uint8Array,
  opts: ClientFlightOptions,
  withShare?: (yb: Uint8Array) => void,
): ClientFlight {
  const hybrid = wire !== kind;
  const offerBatch = opts.recordBatching === true;
  const askedForRecord = opts.suite !== undefined;
  return {
    kind,
    suite: hybrid ? "hybrid" : "x25519",
    first,
    async reply(bytes) {
      if (hybrid)
        checkHybridReplySize(wire === HybridKind.PairCodePq ? HybridKind.PairCodePq : HybridKind.SessionPq, bytes);
      else checkReplySize(kind, bytes, { record: askedForRecord });
      let message2 = bytes;
      if (withShare !== undefined) {
        withShare(bytes.subarray(0, 32));
        message2 = bytes.subarray(32);
      }
      const reply = decodeReplyPayload(await handshake.readMessage(message2), { record: askedForRecord });
      if (hybrid && reply.record === undefined)
        throw new PayloadError("a hybrid reply carries the host's suite record");
      return {
        handshake,
        lanUrls: reply.lanUrls,
        recordBatching: offerBatch && reply.recordBatching,
        suiteRecord: reply.record,
      };
    },
  };
}
