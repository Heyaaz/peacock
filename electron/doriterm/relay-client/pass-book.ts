import { ed25519 } from "@noble/curves/ed25519.js";
import type { Unsubscribe } from "./link.js";
import { fromBase64Url, toBase64Url } from "./wire/base64url.js";
import {
  encodeProof,
  PASS_BYTES,
  passFields,
  type PassFrame,
  PROOF_BYTES,
  proofMessage,
  type ProofRole,
} from "./wire/pass.js";

export interface StoredPass {
  readonly pass: Uint8Array<ArrayBuffer>;
  readonly offsetMs: number;
  readonly receivedAt: number;
}

export interface PassStore {
  load(): ReadonlyMap<string, StoredPass>;
  save(passes: ReadonlyMap<string, StoredPass>): void;
}

export interface RelayProofs {
  presents(relayOrigin: string): boolean;
  proof(role: ProofRole, target: string, relayOrigin: string): string | undefined;
  received(relayOrigin: string, frame: PassFrame): void;
  refused(relayOrigin: string, proof: string): void;
  accepted(relayOrigin: string): void;
  wantsPass(relayOrigin: string): boolean;
  onWant(listener: (relayOrigin: string) => void): Unsubscribe;
  onPass(listener: (relayOrigin: string) => void): Unsubscribe;
}

export const PASS_LIMITS = {
  expiryMarginMs: 60_000,
  refreshAgeMs: 24 * 60 * 60_000,
  refusalLimit: 3,
  cooldownMs: 10 * 60_000,
} as const;

interface Entry extends StoredPass {
  readonly usable: boolean;
}

export interface PassBookOptions {
  readonly secretKey: Uint8Array;
  readonly store: PassStore;
  readonly now?: () => number;
  readonly log?: (line: string) => void;
}

function passOfProof(proof: string): Uint8Array | undefined {
  const bytes = fromBase64Url(proof);
  return bytes === undefined || bytes.byteLength !== PROOF_BYTES ? undefined : bytes.subarray(1, 1 + PASS_BYTES);
}

function samePass(held: Uint8Array, refused: Uint8Array | undefined): boolean {
  return (
    refused !== undefined && held.byteLength === refused.byteLength && held.every((byte, i) => byte === refused[i])
  );
}

export class PassBook implements RelayProofs {
  readonly #secretKey: Uint8Array;
  readonly #signPub: Uint8Array;
  readonly #hostIdHash: Uint8Array;
  readonly #store: PassStore;
  readonly #now: () => number;
  readonly #log: (line: string) => void;
  readonly #entries: Map<string, Entry>;
  readonly #refusals = new Map<string, number>();
  readonly #cooldownUntil = new Map<string, number>();
  readonly #wantListeners = new Set<(relayOrigin: string) => void>();
  readonly #passListeners = new Set<(relayOrigin: string) => void>();

  private constructor(options: PassBookOptions, hostIdHash: Uint8Array) {
    this.#secretKey = options.secretKey.slice();
    this.#signPub = ed25519.getPublicKey(this.#secretKey);
    this.#hostIdHash = hostIdHash;
    this.#store = options.store;
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? (() => undefined);
    const loaded = [...options.store.load()].filter(([, stored]) => {
      const fields = passFields(stored.pass);
      return fields !== undefined && fields.hostIdHash.every((byte, index) => byte === hostIdHash[index]);
    });
    this.#entries = new Map(loaded.map(([origin, stored]) => [origin, { ...stored, usable: true }]));
  }

  static async create(options: PassBookOptions): Promise<PassBook> {
    const signPub = ed25519.getPublicKey(options.secretKey);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", signPub));
    return new PassBook(options, digest.slice(0, 16));
  }

  #presentable(relayOrigin: string, now: number): Entry | undefined {
    if ((this.#cooldownUntil.get(relayOrigin) ?? 0) > now) return undefined;
    const entry = this.#entries.get(relayOrigin);
    const fields = entry === undefined ? undefined : passFields(entry.pass);
    if (entry === undefined || !entry.usable || fields === undefined) return undefined;
    return fields.expiresAt * 1000 - (now + entry.offsetMs) < PASS_LIMITS.expiryMarginMs ? undefined : entry;
  }

  presents(relayOrigin: string): boolean {
    return this.#presentable(relayOrigin, this.#now()) !== undefined;
  }

  proof(role: ProofRole, target: string, relayOrigin: string): string | undefined {
    const now = this.#now();
    const entry = this.#presentable(relayOrigin, now);
    if (entry === undefined) return undefined;
    const ts = now + entry.offsetMs;
    const nonce = crypto.getRandomValues(new Uint8Array(16));
    const { body, message } = proofMessage({
      pass: entry.pass,
      signPub: this.#signPub,
      relayOrigin,
      role,
      target,
      ts,
      nonce,
    });
    return toBase64Url(encodeProof(body, ed25519.sign(message, this.#secretKey)));
  }

  received(relayOrigin: string, frame: PassFrame): void {
    const fields = frame.pass === undefined ? undefined : passFields(frame.pass);
    const ours = fields !== undefined && fields.hostIdHash.every((byte, index) => byte === this.#hostIdHash[index]);
    if (frame.pass === undefined || fields === undefined || !ours || fields.expiresAt * 1000 <= frame.relayNowMs)
      return;
    const now = this.#now();
    this.#entries.set(relayOrigin, {
      pass: frame.pass,
      offsetMs: frame.relayNowMs - now,
      receivedAt: now,
      usable: true,
    });
    const kept = [...this.#entries].filter(([, entry]) => entry.usable);
    this.#store.save(
      new Map(kept.map(([origin, { pass, offsetMs, receivedAt }]) => [origin, { pass, offsetMs, receivedAt }])),
    );
    for (const listener of this.#passListeners) listener(relayOrigin);
  }

  refused(relayOrigin: string, proof: string): void {
    const entry = this.#entries.get(relayOrigin);
    if (entry === undefined || !entry.usable || !samePass(entry.pass, passOfProof(proof))) return;
    this.#entries.set(relayOrigin, { ...entry, usable: false });
    const refusals = (this.#refusals.get(relayOrigin) ?? 0) + 1;
    if (refusals >= PASS_LIMITS.refusalLimit) {
      this.#cooldownUntil.set(relayOrigin, this.#now() + PASS_LIMITS.cooldownMs);
      this.#refusals.delete(relayOrigin);
      this.#log(`relay refuses this host's passes; using the address path for 10 minutes (${relayOrigin})`);
    } else this.#refusals.set(relayOrigin, refusals);
    for (const listener of this.#wantListeners) listener(relayOrigin);
  }

  accepted(relayOrigin: string): void {
    this.#refusals.delete(relayOrigin);
  }

  wantsPass(relayOrigin: string): boolean {
    const entry = this.#entries.get(relayOrigin);
    return entry === undefined || !entry.usable || this.#now() - entry.receivedAt > PASS_LIMITS.refreshAgeMs;
  }

  onWant(listener: (relayOrigin: string) => void): Unsubscribe {
    this.#wantListeners.add(listener);
    return () => this.#wantListeners.delete(listener);
  }

  onPass(listener: (relayOrigin: string) => void): Unsubscribe {
    this.#passListeners.add(listener);
    return () => this.#passListeners.delete(listener);
  }
}
