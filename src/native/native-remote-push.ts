import { REMOTE_PUSH_API, type RemotePushPayload } from "../../shared/remote-push";

export const MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE = 4;
const MAX_ENDPOINT_LENGTH = 2048;
const PUSH_TTL_SECONDS = 6 * 60 * 60;
const VAPID_TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;
const VAPID_SUBJECT = "mailto:peacock-remote@example.com";
const RECORD_SIZE = 4096;
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/u;

const PUSH_SERVICE_HOSTS: ReadonlyArray<{ host: string; subdomains: boolean }> = [
  { host: "push.apple.com", subdomains: true },
  { host: "fcm.googleapis.com", subdomains: false },
  { host: "updates.push.services.mozilla.com", subdomains: false },
  { host: "notify.windows.com", subdomains: true },
];

export { REMOTE_PUSH_API };

export function allowedPushEndpoint(value: unknown): URL | undefined {
  if (typeof value !== "string" || !value || value.length > MAX_ENDPOINT_LENGTH) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username || url.password || url.hash) return undefined;
  const hostname = url.hostname;
  const known = PUSH_SERVICE_HOSTS.some(
    ({ host, subdomains }) => hostname === host || (subdomains && hostname.endsWith("." + host)),
  );
  return known ? url : undefined;
}

export interface StoredPushSubscription {
  deviceId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  createdAt: string;
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

interface PushFile {
  version: 1;
  vapid?: VapidKeys;
  subscriptions: StoredPushSubscription[];
}

export interface PushRequest {
  endpoint: URL;
  headers: Record<string, string>;
  body: Uint8Array;
}

export type PushTransport = (request: PushRequest) => Promise<{ status: number }>;
export type PushDeliveryResult = "sent" | "expired" | "failed";

export interface PushStorage {
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
}

export interface NativeRemotePushOptions {
  storage: PushStorage;
  transport: PushTransport;
  knownDevices?: () => Promise<ReadonlySet<string>>;
  now?: () => number;
  log?: (message: string) => void;
  subtle?: SubtleCrypto;
  random?: (length: number) => Uint8Array;
}

const encoder = new TextEncoder();

export function base64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let index = 0; index < bytes.length; index += chunk) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunk));
  }
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

export function base64urlDecode(text: string): Uint8Array {
  const padded = text.replace(/-/gu, "+").replace(/_/gu, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function decodeKey(value: unknown): Uint8Array | undefined {
  if (typeof value !== "string" || value.length > 128 || !BASE64URL.test(value)) return undefined;
  try {
    return base64urlDecode(value.replace(/=+$/u, ""));
  } catch {
    return undefined;
  }
}

function storedSubscription(value: unknown): value is StoredPushSubscription {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.deviceId === "string" &&
    Boolean(row.deviceId) &&
    allowedPushEndpoint(row.endpoint) !== undefined &&
    decodeKey(row.p256dh)?.length === 65 &&
    decodeKey(row.auth)?.length === 16 &&
    typeof row.createdAt === "string"
  );
}

function defaultRandom(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

function toBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function hkdf(
  subtle: SubtleCrypto,
  secret: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await subtle.importKey("raw", toBuffer(secret), "HKDF", false, ["deriveBits"]);
  const bits = await subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: toBuffer(salt), info: toBuffer(info) },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export async function createVapidKeys(subtle: SubtleCrypto): Promise<VapidKeys> {
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const jwk = await subtle.exportKey("jwk", pair.privateKey);
  if (!jwk.x || !jwk.y || !jwk.d) throw new Error("The notification key could not be created");
  return {
    publicKey: base64urlEncode(concat(Uint8Array.of(0x04), base64urlDecode(jwk.x), base64urlDecode(jwk.y))),
    privateKey: jwk.d,
  };
}

async function vapidSigningKey(subtle: SubtleCrypto, keys: VapidKeys): Promise<CryptoKey> {
  const point = base64urlDecode(keys.publicKey);
  return subtle.importKey(
    "jwk",
    {
      kty: "EC",
      crv: "P-256",
      d: keys.privateKey,
      x: base64urlEncode(point.subarray(1, 33)),
      y: base64urlEncode(point.subarray(33, 65)),
      ext: true,
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
}

async function validVapidKeys(subtle: SubtleCrypto, value: unknown): Promise<boolean> {
  if (!value || typeof value !== "object") return false;
  const keys = value as Record<string, unknown>;
  if (decodeKey(keys.publicKey)?.length !== 65 || decodeKey(keys.privateKey)?.length !== 32) return false;
  try {
    await vapidSigningKey(subtle, keys as unknown as VapidKeys);
    return true;
  } catch {
    return false;
  }
}

export async function vapidAuthorization(
  subtle: SubtleCrypto,
  audience: string,
  publicKey: string,
  privateKey: CryptoKey,
  now: number,
): Promise<string> {
  const encode = (value: unknown): string => base64urlEncode(encoder.encode(JSON.stringify(value)));
  const unsigned =
    encode({ typ: "JWT", alg: "ES256" }) +
    "." +
    encode({ aud: audience, exp: Math.floor(now / 1000) + VAPID_TOKEN_LIFETIME_SECONDS, sub: VAPID_SUBJECT });
  const signature = await subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    toBuffer(encoder.encode(unsigned)),
  );
  return "vapid t=" + unsigned + "." + base64urlEncode(new Uint8Array(signature)) + ", k=" + publicKey;
}

export async function encryptPushPayload(
  subtle: SubtleCrypto,
  plaintext: Uint8Array,
  subscription: { p256dh: Uint8Array; auth: Uint8Array },
  fixed: { salt?: Uint8Array; serverPrivateJwk?: JsonWebKey; random?: (length: number) => Uint8Array } = {},
): Promise<Uint8Array> {
  if (plaintext.byteLength + 1 + 16 > RECORD_SIZE) throw new Error("Push payload is too large");
  const ecdh = { name: "ECDH", namedCurve: "P-256" } as const;
  const userAgentKey = await subtle.importKey("raw", toBuffer(subscription.p256dh), ecdh, false, []);
  let serverPrivate: CryptoKey;
  let serverPublicRaw: Uint8Array;
  if (fixed.serverPrivateJwk) {
    serverPrivate = await subtle.importKey("jwk", fixed.serverPrivateJwk, ecdh, false, ["deriveBits"]);
    const { d: _secret, key_ops: _ops, ...publicJwk } = fixed.serverPrivateJwk;
    const serverPublic = await subtle.importKey("jwk", publicJwk, ecdh, true, []);
    serverPublicRaw = new Uint8Array(await subtle.exportKey("raw", serverPublic));
  } else {
    const pair = await subtle.generateKey(ecdh, true, ["deriveBits"]);
    serverPrivate = pair.privateKey;
    serverPublicRaw = new Uint8Array(await subtle.exportKey("raw", pair.publicKey));
  }
  const sharedSecret = new Uint8Array(
    await subtle.deriveBits({ name: "ECDH", public: userAgentKey }, serverPrivate, 256),
  );
  const keyInfo = concat(encoder.encode("WebPush: info\0"), subscription.p256dh, serverPublicRaw);
  const ikm = await hkdf(subtle, sharedSecret, subscription.auth, keyInfo, 32);
  const salt = fixed.salt ?? (fixed.random ?? defaultRandom)(16);
  const contentKey = await hkdf(subtle, ikm, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(subtle, ikm, salt, encoder.encode("Content-Encoding: nonce\0"), 12);
  const aesKey = await subtle.importKey("raw", toBuffer(contentKey), "AES-GCM", false, ["encrypt"]);
  const sealed = new Uint8Array(
    await subtle.encrypt(
      { name: "AES-GCM", iv: toBuffer(nonce) },
      aesKey,
      toBuffer(concat(plaintext, Uint8Array.of(0x02))),
    ),
  );
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE, false);
  header[20] = serverPublicRaw.length;
  return concat(header, serverPublicRaw, sealed);
}

export class NativeRemotePush {
  private readonly storage: PushStorage;
  private readonly transport: PushTransport;
  private readonly knownDevices: (() => Promise<ReadonlySet<string>>) | undefined;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly subtle: SubtleCrypto;
  private readonly random: (length: number) => Uint8Array;
  private vapid: VapidKeys | undefined;
  private signingKey: CryptoKey | undefined;
  private subscriptions: StoredPushSubscription[] = [];
  private loaded: Promise<void> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: NativeRemotePushOptions) {
    this.storage = options.storage;
    this.transport = options.transport;
    this.knownDevices = options.knownDevices;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => undefined);
    this.subtle = options.subtle ?? crypto.subtle;
    this.random = options.random ?? defaultRandom;
  }

  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.load()).then(task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private load(): Promise<void> {
    this.loaded ??= this.read();
    return this.loaded;
  }

  private async read(): Promise<void> {
    let parsed: Partial<PushFile>;
    try {
      const text = await this.storage.read();
      if (!text) return;
      parsed = JSON.parse(text) as Partial<PushFile>;
    } catch {
      return;
    }
    if (await validVapidKeys(this.subtle, parsed.vapid)) {
      const stored = parsed.vapid as VapidKeys;
      this.vapid = { publicKey: stored.publicKey, privateKey: stored.privateKey };
    }
    if (!this.vapid || !Array.isArray(parsed.subscriptions)) return;
    this.subscriptions = parsed.subscriptions.filter(storedSubscription);
  }

  private async persist(): Promise<void> {
    const payload: PushFile = {
      version: 1,
      ...(this.vapid ? { vapid: this.vapid } : {}),
      subscriptions: this.subscriptions,
    };
    await this.storage.write(JSON.stringify(payload, null, 2) + "\n");
  }

  private async keys(): Promise<VapidKeys> {
    if (this.vapid) return this.vapid;
    this.vapid = await createVapidKeys(this.subtle);
    this.signingKey = undefined;
    await this.persist();
    return this.vapid;
  }

  private async privateKey(): Promise<CryptoKey> {
    this.signingKey ??= await vapidSigningKey(this.subtle, await this.keys());
    return this.signingKey;
  }

  publicKey(): Promise<string> {
    return this.exclusive(async () => (await this.keys()).publicKey);
  }

  list(): Promise<StoredPushSubscription[]> {
    return this.exclusive(async () => this.subscriptions.map((subscription) => ({ ...subscription })));
  }

  subscribe(deviceId: string, body: unknown): Promise<void> {
    return this.exclusive(async () => {
      const parsed = await this.parseSubscription(body);
      await this.keys();
      const kept = this.subscriptions.filter((subscription) => subscription.endpoint !== parsed.endpoint);
      const mine = kept.filter((subscription) => subscription.deviceId === deviceId);
      const dropped = new Set(mine.slice(0, Math.max(0, mine.length - (MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE - 1))));
      this.subscriptions = [
        ...kept.filter((subscription) => !dropped.has(subscription)),
        { deviceId, ...parsed, createdAt: new Date(this.now()).toISOString() },
      ];
      await this.persist();
    });
  }

  unsubscribe(deviceId: string, body: unknown): Promise<void> {
    return this.exclusive(async () => {
      const endpoint = typeof body === "object" && body !== null ? (body as { endpoint?: unknown }).endpoint : undefined;
      if (typeof endpoint !== "string" || !endpoint) throw new Error("An endpoint is required");
      const before = this.subscriptions.length;
      this.subscriptions = this.subscriptions.filter(
        (subscription) => !(subscription.deviceId === deviceId && subscription.endpoint === endpoint),
      );
      if (this.subscriptions.length !== before) await this.persist();
    });
  }

  removeDevice(deviceId: string): Promise<number> {
    return this.exclusive(async () => {
      const before = this.subscriptions.length;
      this.subscriptions = this.subscriptions.filter((subscription) => subscription.deviceId !== deviceId);
      const removed = before - this.subscriptions.length;
      if (removed) await this.persist();
      return removed;
    });
  }

  send(payload: RemotePushPayload): Promise<PushDeliveryResult[]> {
    return this.exclusive(async () => {
      if (!this.subscriptions.length) return [];
      if (this.knownDevices) {
        const known = await this.knownDevices();
        const before = this.subscriptions.length;
        this.subscriptions = this.subscriptions.filter((subscription) => known.has(subscription.deviceId));
        if (this.subscriptions.length !== before) await this.persist();
        if (!this.subscriptions.length) return [];
      }
      const targets = [...this.subscriptions];
      const body = encoder.encode(JSON.stringify({ kind: payload.kind, sessionId: payload.sessionId }));
      const results = await Promise.all(targets.map((subscription) => this.deliver(subscription, body, payload.kind)));
      const expired = new Set(targets.filter((_subscription, index) => results[index] === "expired"));
      if (expired.size) {
        this.subscriptions = this.subscriptions.filter((subscription) => !expired.has(subscription));
        await this.persist();
      }
      return results;
    });
  }

  private async deliver(
    subscription: StoredPushSubscription,
    plaintext: Uint8Array,
    kind: RemotePushPayload["kind"],
  ): Promise<PushDeliveryResult> {
    const endpoint = allowedPushEndpoint(subscription.endpoint);
    if (!endpoint) return "expired";
    try {
      const body = await encryptPushPayload(
        this.subtle,
        plaintext,
        { p256dh: base64urlDecode(subscription.p256dh), auth: base64urlDecode(subscription.auth) },
        { random: this.random },
      );
      const keys = await this.keys();
      const { status } = await this.transport({
        endpoint,
        headers: {
          Authorization: await vapidAuthorization(this.subtle, endpoint.origin, keys.publicKey, await this.privateKey(), this.now()),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          "Content-Length": String(body.byteLength),
          TTL: String(PUSH_TTL_SECONDS),
          Urgency: kind === "permission" ? "high" : "normal",
        },
        body,
      });
      if (status >= 200 && status < 300) return "sent";
      if (status === 404 || status === 410) {
        this.log("push subscription expired at " + endpoint.hostname + " (" + status + "); removed");
        return "expired";
      }
      this.log("push to " + endpoint.hostname + " failed with " + status);
      return "failed";
    } catch (error) {
      this.log("push to " + endpoint.hostname + " failed: " + (error instanceof Error ? error.message : String(error)));
      return "failed";
    }
  }

  private async parseSubscription(
    body: unknown,
  ): Promise<Omit<StoredPushSubscription, "deviceId" | "createdAt">> {
    const value = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const endpoint = allowedPushEndpoint(value.endpoint);
    if (!endpoint) throw new Error("This push service is not supported");
    const keys = typeof value.keys === "object" && value.keys !== null ? (value.keys as Record<string, unknown>) : {};
    const p256dh = decodeKey(keys.p256dh);
    const auth = decodeKey(keys.auth);
    if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 0x04 || !(await this.onCurve(p256dh))) {
      throw new Error("The subscription key is invalid");
    }
    if (!auth || auth.length !== 16) throw new Error("The subscription secret is invalid");
    return { endpoint: String(value.endpoint), p256dh: base64urlEncode(p256dh), auth: base64urlEncode(auth) };
  }

  private async onCurve(point: Uint8Array): Promise<boolean> {
    try {
      await this.subtle.importKey("raw", toBuffer(point), { name: "ECDH", namedCurve: "P-256" }, false, []);
      return true;
    } catch {
      return false;
    }
  }
}
