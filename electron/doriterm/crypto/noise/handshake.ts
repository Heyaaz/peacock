import { x25519 } from "@noble/curves/ed25519.js";
import { concatBytes, utf8 } from "../encoding.js";
import { generateX25519, type KeyPair, x25519FromSecret } from "../identity.js";
import type { StaticKey } from "../static-key.js";
import { type CipherState, MAX_MESSAGE, TAG_LENGTH } from "./cipher-state.js";
import {
  receiveEncapsulation,
  receiveKemKey,
  SEALED_KEM_CIPHERTEXT_LENGTH,
  SEALED_KEM_KEY_LENGTH,
  sendEncapsulation,
  sendKemKey,
} from "./kem-tokens.js";
import { SymmetricState } from "./symmetric-state.js";

/** IK, IKpsk2, and their hybrid forms (contract v1.14): `hfs` adds `e1`/`ekem1`, `skem` the host's static ML-KEM key. */
export type Pattern = "IK" | "IKpsk2" | "IKhfs" | "IKpsk2hfs" | "IKhfsskem";
export type Role = "initiator" | "responder";

export const PROTOCOL_NAMES = {
  IK: "Noise_IK_25519_ChaChaPoly_BLAKE2s",
  IKpsk2: "Noise_IKpsk2_25519_ChaChaPoly_BLAKE2s",
  IKhfs: "Noise_IKhfs_25519+MLKEM768_ChaChaPoly_BLAKE2s",
  IKpsk2hfs: "Noise_IKpsk2hfs_25519+MLKEM768_ChaChaPoly_BLAKE2s",
  IKhfsskem: "Noise_IKhfsskem_25519+MLKEM768_ChaChaPoly_BLAKE2s",
} as const;

const usesPsk = (pattern: Pattern): boolean => pattern === "IKpsk2" || pattern === "IKpsk2hfs";
const isHybrid = (pattern: Pattern): boolean => pattern !== "IK" && pattern !== "IKpsk2";

/** Fixed ML-KEM randomness, for test vectors only: the `e1` key seed (64 bytes) and each encapsulation's message (32). */
export interface KemTestOptions {
  readonly seed?: Uint8Array | undefined;
  readonly skemMessage?: Uint8Array | undefined;
  readonly ekemMessage?: Uint8Array | undefined;
}

const KEY_LENGTH = 32;
const SESSION_SECRET_LABEL = utf8("doriface-session-secret-v1");

export interface HandshakeOptions {
  readonly pattern: Pattern;
  readonly role: Role;
  readonly prologue: Uint8Array;
  /** The local static key; its DH may be async (a WebCrypto key). */
  readonly staticKey: StaticKey;
  /** The responder's static public key; required for the initiator, learned from message 1 by the responder. */
  readonly remoteStatic?: Uint8Array | undefined;
  /** Required for IKpsk2 before message 2 is written or read; the responder may set it after reading message 1. */
  readonly psk?: Uint8Array | undefined;
  /** Fixed ephemeral secret, for test vectors only. */
  readonly ephemeralSecret?: Uint8Array | undefined;
  /** IKhfsskem initiator: the host's current static ML-KEM public key, from its suite record. */
  readonly remoteKem?: Uint8Array | undefined;
  /** IKhfsskem responder: the static ML-KEM secret key the first message's kemId named. */
  readonly localKem?: Uint8Array | undefined;
  readonly kemTest?: KemTestOptions | undefined;
}

export interface HandshakeResult {
  readonly send: CipherState;
  readonly receive: CipherState;
  readonly handshakeHash: Uint8Array;
  /** A secret only the two ends hold, from the key schedule; what keys derived beyond the transport (resume) come from. */
  readonly sessionSecret: Uint8Array;
  readonly remoteStatic: Uint8Array;
}

/**
 * The two-message IK handshake (`-> e, es, s, ss` / `<- e, ee, se`), optionally with `psk` after message 2.
 * Each instance runs exactly one handshake; any authentication failure throws and leaves it unusable.
 */
export class Handshake {
  readonly #options: HandshakeOptions;
  readonly #symmetric: SymmetricState;
  #remoteStatic: Uint8Array | undefined;
  #remoteEphemeral: Uint8Array | undefined;
  #ephemeral: KeyPair | undefined;
  #psk: Uint8Array | undefined;
  /** Initiator, hybrid: the secret of the `e1` key. Responder, hybrid: the peer's `e1` public key. */
  #kemEphemeral: Uint8Array | undefined;
  #step = 0;
  #failed = false;
  #finished = false;

  constructor(options: HandshakeOptions) {
    if (options.psk !== undefined) assertPsk(options.psk);
    if (options.pattern === "IKhfsskem" && options.role === "initiator" && options.remoteKem === undefined) {
      throw new Error("an IKhfsskem initiator needs the host's static ML-KEM key");
    }
    this.#options = options;
    this.#psk = options.psk;
    this.#symmetric = new SymmetricState(PROTOCOL_NAMES[options.pattern]);
    this.#symmetric.mixHash(options.prologue);
    const responderStatic = options.role === "initiator" ? options.remoteStatic : options.staticKey.publicKey;
    if (responderStatic === undefined) throw new Error("the initiator needs the responder's static key");
    this.#remoteStatic = options.role === "initiator" ? responderStatic : undefined;
    this.#symmetric.mixHash(responderStatic);
  }

  get remoteStatic(): Uint8Array | undefined {
    return this.#remoteStatic;
  }

  get pattern(): Pattern {
    return this.#options.pattern;
  }

  setPsk(psk: Uint8Array): void {
    assertPsk(psk);
    this.#psk = psk;
  }

  writeMessage(payload: Uint8Array): Promise<Uint8Array> {
    this.#enter(this.#options.role === "initiator" ? 0 : 1);
    return this.#latch(this.#write(payload));
  }

  readMessage(message: Uint8Array): Promise<Uint8Array> {
    this.#enter(this.#options.role === "responder" ? 0 : 1);
    return this.#latch(this.#read(message));
  }

  async #write(payload: Uint8Array): Promise<Uint8Array> {
    const e = this.#ephemeralKey();
    const parts: Uint8Array[] = [e.publicKey];
    this.#mixEphemeral(e.publicKey);
    const remoteStatic = this.#required(this.#remoteStatic, "remote static");
    const kemTest = this.#options.kemTest;
    if (this.#step === 1) {
      this.#symmetric.mixKey(dh(e, remoteStatic));
      if (this.#options.pattern === "IKhfsskem") {
        const remoteKem = this.#required(this.#options.remoteKem, "host's static ML-KEM key");
        parts.push(sendEncapsulation(this.#symmetric, remoteKem, kemTest?.skemMessage));
      }
      if (isHybrid(this.#options.pattern)) {
        const { sealed, secretKey } = sendKemKey(this.#symmetric, kemTest?.seed);
        this.#kemEphemeral = secretKey;
        parts.push(sealed);
      }
      parts.push(this.#symmetric.encryptAndHash(this.#options.staticKey.publicKey));
      this.#symmetric.mixKey(await this.#options.staticKey.dh(remoteStatic));
    } else {
      this.#symmetric.mixKey(dh(e, this.#required(this.#remoteEphemeral, "remote ephemeral")));
      if (isHybrid(this.#options.pattern)) {
        const peerKem = this.#required(this.#kemEphemeral, "remote ML-KEM key");
        parts.push(sendEncapsulation(this.#symmetric, peerKem, kemTest?.ekemMessage));
      }
      this.#symmetric.mixKey(dh(e, remoteStatic));
      this.#mixPsk();
    }
    parts.push(this.#symmetric.encryptAndHash(payload));
    const message = concatBytes(...parts);
    if (message.byteLength > MAX_MESSAGE) throw new Error("handshake message exceeds 65535 bytes");
    return message;
  }

  async #read(message: Uint8Array): Promise<Uint8Array> {
    if (message.byteLength > MAX_MESSAGE) throw new Error("handshake message exceeds 65535 bytes");
    const re = this.#slice(message, 0, KEY_LENGTH);
    this.#remoteEphemeral = re;
    this.#mixEphemeral(re);
    const s = this.#options.staticKey;
    let offset = KEY_LENGTH;
    if (this.#step === 1) {
      this.#symmetric.mixKey(await s.dh(re));
      if (this.#options.pattern === "IKhfsskem") {
        const sealed = this.#slice(message, offset, offset + SEALED_KEM_CIPHERTEXT_LENGTH);
        offset += SEALED_KEM_CIPHERTEXT_LENGTH;
        receiveEncapsulation(this.#symmetric, sealed, this.#required(this.#options.localKem, "static ML-KEM secret"));
      }
      if (isHybrid(this.#options.pattern)) {
        this.#kemEphemeral = receiveKemKey(
          this.#symmetric,
          this.#slice(message, offset, offset + SEALED_KEM_KEY_LENGTH),
        );
        offset += SEALED_KEM_KEY_LENGTH;
      }
      const rs = this.#symmetric.decryptAndHash(this.#slice(message, offset, offset + KEY_LENGTH + TAG_LENGTH));
      offset += KEY_LENGTH + TAG_LENGTH;
      this.#remoteStatic = rs;
      this.#symmetric.mixKey(await s.dh(rs));
    } else {
      this.#symmetric.mixKey(dh(this.#ephemeralKey(), re));
      if (isHybrid(this.#options.pattern)) {
        const sealed = this.#slice(message, offset, offset + SEALED_KEM_CIPHERTEXT_LENGTH);
        offset += SEALED_KEM_CIPHERTEXT_LENGTH;
        receiveEncapsulation(this.#symmetric, sealed, this.#required(this.#kemEphemeral, "ML-KEM secret"));
      }
      this.#symmetric.mixKey(await s.dh(re));
      this.#mixPsk();
    }
    return this.#symmetric.decryptAndHash(message.subarray(offset));
  }

  /** Splits into transport states once, and only after both messages succeeded. */
  finish(rekeyInterval?: number): HandshakeResult {
    if (this.#failed || this.#finished || this.#step !== 2) throw new Error("the handshake is not complete");
    this.#finished = true;
    const [first, second] = this.#symmetric.split(rekeyInterval);
    const initiator = this.#options.role === "initiator";
    return {
      send: initiator ? first : second,
      receive: initiator ? second : first,
      handshakeHash: this.#symmetric.handshakeHash,
      sessionSecret: this.#symmetric.exportSecret(SESSION_SECRET_LABEL),
      remoteStatic: this.#required(this.#remoteStatic, "remote static"),
    };
  }

  #enter(expected: number): void {
    if (this.#failed || this.#step !== expected) throw new Error("handshake message out of turn");
    this.#step++;
  }

  /** A message that fails leaves the handshake failed for good, so it can never be finished. */
  async #latch<T>(work: Promise<T>): Promise<T> {
    try {
      return await work;
    } catch (error) {
      this.#failed = true;
      throw error;
    }
  }

  #ephemeralKey(): KeyPair {
    const fixed = this.#options.ephemeralSecret;
    this.#ephemeral ??= fixed === undefined ? generateX25519() : x25519FromSecret(fixed);
    return this.#ephemeral;
  }

  #mixEphemeral(publicKey: Uint8Array): void {
    this.#symmetric.mixHash(publicKey);
    if (usesPsk(this.#options.pattern)) this.#symmetric.mixKey(publicKey);
  }

  #mixPsk(): void {
    if (!usesPsk(this.#options.pattern)) return;
    this.#symmetric.mixKeyAndHash(this.#required(this.#psk, "psk"));
  }

  #slice(message: Uint8Array, start: number, end: number): Uint8Array {
    if (message.byteLength < end) throw new Error("handshake message is truncated");
    return message.slice(start, end);
  }

  #required<T>(value: T | undefined, what: string): T {
    if (value === undefined) throw new Error(`handshake is missing the ${what}`);
    return value;
  }
}

function assertPsk(psk: Uint8Array): void {
  if (psk.byteLength !== KEY_LENGTH) throw new Error("a psk is 32 bytes");
}

/** X25519; noble rejects low-order points (an all-zero shared secret), which aborts the handshake. */
const dh = (own: KeyPair, remote: Uint8Array): Uint8Array => x25519.getSharedSecret(own.secretKey, remote);
