import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import type { RemotePushPayload } from "../../shared/remote-push.js";

/**
 * The host side of Web Push (#305): the VAPID key pair, the phones' subscriptions,
 * and the encrypted POST that wakes one.
 *
 * Node's own crypto does the work. The standard needs ECDH and ECDSA on P-256,
 * HKDF and AES-128-GCM, all of which ship with Node, so no web-push package is
 * pulled in for a few dozen lines of RFC 8291 and RFC 8292.
 *
 * Three rules shape it:
 *
 * 1. The host only ever POSTs to a known push service over HTTPS, and never
 *    follows a redirect. A subscription is a URL the phone hands over; taken as
 *    is, it would let any paired device aim the Mac at an address of its choice.
 * 2. A subscription belongs to one paired device and goes when the device goes.
 *    The owner's tailnet identity cannot subscribe: it is not one device and
 *    cannot be revoked as one.
 * 3. The body is `{kind, sessionId}` and nothing else. The phone shows a fixed
 *    sentence for the kind and reads the session itself once tapped.
 */

/** A phone that reinstalls the app gets a new endpoint; a few are kept so the old one can lapse on its own. */
export const MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE = 4;
const MAX_ENDPOINT_LENGTH = 2048;
/** How long a push service keeps an undelivered notice. A turn that ended hours ago is still worth hearing about. */
const PUSH_TTL_SECONDS = 6 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;
/** RFC 8292 caps a VAPID token at 24 hours; half of that leaves room for a skewed clock. */
const VAPID_TOKEN_LIFETIME_SECONDS = 12 * 60 * 60;
/**
 * The contact RFC 8292 asks for. It is sent to every push service, so it names no
 * user, machine, or tailnet: a generic mailbox on a reserved domain.
 */
const VAPID_SUBJECT = "mailto:peacock-remote@example.com";
const RECORD_SIZE = 4096;
const BASE64URL = /^[A-Za-z0-9_-]+={0,2}$/u;

/**
 * The push services browsers subscribe through. A host on this list is matched
 * exactly, or as a parent domain when `subdomains` is set.
 */
const PUSH_SERVICE_HOSTS: ReadonlyArray<{ host: string; subdomains: boolean }> = [
  // Safari and every iOS home-screen app, Chrome on iOS included (web.push.apple.com).
  { host: "push.apple.com", subdomains: true },
  // Chrome and the Chromium browsers on Android and desktop.
  { host: "fcm.googleapis.com", subdomains: false },
  // Firefox.
  { host: "updates.push.services.mozilla.com", subdomains: false },
  // Edge on Windows (wns2-*.notify.windows.com).
  { host: "notify.windows.com", subdomains: true },
];

/**
 * The endpoint as a URL the host may POST to, or undefined.
 *
 * https only, on the default port, with no credentials or fragment, on a known
 * push service. The URL parser has already lowercased and punycoded the host, so
 * the suffix check cannot be fooled by case or a look-alike; a trailing dot or an
 * IP literal simply does not match.
 */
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
    ({ host, subdomains }) => hostname === host || (subdomains && hostname.endsWith(`.${host}`)),
  );
  return known ? url : undefined;
}

export interface StoredPushSubscription {
  deviceId: string;
  endpoint: string;
  /** The phone's P-256 public key, uncompressed, base64url. */
  p256dh: string;
  /** The phone's 16-byte authentication secret, base64url. */
  auth: string;
  createdAt: string;
}

interface VapidKeys {
  /** Uncompressed P-256 point, base64url: the `applicationServerKey` a phone subscribes with. */
  publicKey: string;
  /** The private scalar `d`, base64url. */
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
  body: Buffer;
}

/** Delivers one encrypted POST and reports the push service's status. It must not follow redirects. */
export type PushTransport = (request: PushRequest) => Promise<{ status: number }>;

export type PushDeliveryResult = "sent" | "expired" | "failed";

/** What the server's push routes need; the class below is the only implementation. */
export interface RemotePushRegistry {
  publicKey(): string;
  subscribe(deviceId: string, body: unknown): void;
  unsubscribe(deviceId: string, body: unknown): void;
}

export interface RemotePushOptions {
  filePath: string;
  transport?: PushTransport;
  now?: () => number;
  log?: (message: string) => void;
}

export class RemotePush implements RemotePushRegistry {
  private readonly filePath: string;
  private readonly transport: PushTransport;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private vapid?: VapidKeys;
  private signingKey?: KeyObject;
  private subscriptions: StoredPushSubscription[] = [];

  constructor(options: RemotePushOptions) {
    this.filePath = options.filePath;
    this.transport = options.transport ?? createPushTransport();
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? (() => undefined);
    this.load();
  }

  /** The key a phone subscribes with. Created on first use, so a host that never pairs a phone writes nothing. */
  publicKey(): string {
    return this.keys().publicKey;
  }

  list(): StoredPushSubscription[] {
    return this.subscriptions.map((subscription) => ({ ...subscription }));
  }

  /**
   * Adds or refreshes one device's subscription, from the browser's own
   * `PushSubscription.toJSON()`.
   *
   * An endpoint belongs to one browser install, so if another device record held
   * it (the same home-screen app, paired again), it moves here: revoking the old
   * record must not silence the new one, and one browser must not hear a push twice.
   */
  subscribe(deviceId: string, body: unknown): void {
    const parsed = parseSubscription(body);
    this.keys();
    const kept = this.subscriptions.filter((subscription) => subscription.endpoint !== parsed.endpoint);
    const mine = kept.filter((subscription) => subscription.deviceId === deviceId);
    // The oldest go first: a phone that reinstalled the app has stopped using them.
    const dropped = new Set(mine.slice(0, Math.max(0, mine.length - (MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE - 1))));
    this.subscriptions = [
      ...kept.filter((subscription) => !dropped.has(subscription)),
      { deviceId, ...parsed, createdAt: new Date(this.now()).toISOString() },
    ];
    this.persist();
  }

  /** Drops one subscription of this device. Another device's endpoint is left alone whatever the body says. */
  unsubscribe(deviceId: string, body: unknown): void {
    const endpoint = typeof body === "object" && body !== null ? (body as { endpoint?: unknown }).endpoint : undefined;
    if (typeof endpoint !== "string" || !endpoint) throw new Error("An endpoint is required");
    const before = this.subscriptions.length;
    this.subscriptions = this.subscriptions.filter(
      (subscription) => !(subscription.deviceId === deviceId && subscription.endpoint === endpoint),
    );
    if (this.subscriptions.length !== before) this.persist();
  }

  /** Forgets every subscription of a revoked or removed device. */
  removeDevice(deviceId: string): number {
    const before = this.subscriptions.length;
    this.subscriptions = this.subscriptions.filter((subscription) => subscription.deviceId !== deviceId);
    const removed = before - this.subscriptions.length;
    if (removed) this.persist();
    return removed;
  }

  /** Keeps only devices that still exist; a record removed while the app was closed must not keep receiving. */
  retainDevices(exists: (deviceId: string) => boolean): void {
    const before = this.subscriptions.length;
    this.subscriptions = this.subscriptions.filter((subscription) => exists(subscription.deviceId));
    if (this.subscriptions.length !== before) this.persist();
  }

  /**
   * Sends one push to every subscription.
   *
   * Each delivery stands alone: a slow or failing push service does not hold up
   * the others. A 404 or 410 means the subscription is gone for good (the app was
   * removed, or the user turned notifications off in the OS) and it is dropped.
   */
  async send(payload: RemotePushPayload): Promise<PushDeliveryResult[]> {
    const targets = [...this.subscriptions];
    if (!targets.length) return [];
    // Exactly these two keys: a field added here would leave the tailnet.
    const body = Buffer.from(JSON.stringify({ kind: payload.kind, sessionId: payload.sessionId }), "utf8");
    const results = await Promise.all(targets.map((subscription) => this.deliver(subscription, body, payload.kind)));
    const expired = new Set(targets.filter((_subscription, index) => results[index] === "expired"));
    if (expired.size) {
      this.subscriptions = this.subscriptions.filter((subscription) => !expired.has(subscription));
      this.persist();
    }
    return results;
  }

  private async deliver(
    subscription: StoredPushSubscription,
    plaintext: Buffer,
    kind: RemotePushPayload["kind"],
  ): Promise<PushDeliveryResult> {
    // Checked again at send time: the file is the host's, but it is still a file.
    const endpoint = allowedPushEndpoint(subscription.endpoint);
    if (!endpoint) return "expired";
    try {
      const body = encryptPushPayload(plaintext, {
        p256dh: Buffer.from(subscription.p256dh, "base64url"),
        auth: Buffer.from(subscription.auth, "base64url"),
      });
      const { status } = await this.transport({
        endpoint,
        headers: {
          Authorization: this.authorization(endpoint),
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          "Content-Length": String(body.byteLength),
          TTL: String(PUSH_TTL_SECONDS),
          // A pending approval blocks the run; a finished turn can wait for the phone's next wake.
          Urgency: kind === "permission" ? "high" : "normal",
        },
        body,
      });
      if (status >= 200 && status < 300) return "sent";
      if (status === 404 || status === 410) {
        this.log(`push subscription expired at ${endpoint.hostname} (${status}); removed`);
        return "expired";
      }
      // A redirect is refused like any other failure: the endpoint was checked, its target was not.
      this.log(`push to ${endpoint.hostname} failed with ${status}`);
      return "failed";
    } catch (error) {
      this.log(`push to ${endpoint.hostname} failed: ${error instanceof Error ? error.message : String(error)}`);
      return "failed";
    }
  }

  /** RFC 8292: a short-lived ES256 token for this push service's origin, and the key it is signed with. */
  private authorization(endpoint: URL): string {
    const keys = this.keys();
    return vapidAuthorization(endpoint.origin, keys.publicKey, this.privateKey(), this.now());
  }

  private keys(): VapidKeys {
    if (this.vapid) return this.vapid;
    this.vapid = createVapidKeys();
    this.signingKey = undefined;
    this.persist();
    return this.vapid;
  }

  private privateKey(): KeyObject {
    this.signingKey ??= vapidSigningKey(this.keys());
    return this.signingKey;
  }

  private load(): void {
    let parsed: Partial<PushFile>;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, "utf8")) as Partial<PushFile>;
    } catch {
      // No file is a host that has not offered push yet.
      return;
    }
    const vapid = parsed.vapid;
    if (vapid && validVapidKeys(vapid)) this.vapid = { publicKey: vapid.publicKey, privateKey: vapid.privateKey };
    // A subscription is bound to the key it was made with; without that key it can never be used again.
    if (!this.vapid || !Array.isArray(parsed.subscriptions)) return;
    this.subscriptions = parsed.subscriptions.filter(storedSubscription);
  }

  private persist(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const payload: PushFile = {
      version: 1,
      ...(this.vapid ? { vapid: this.vapid } : {}),
      subscriptions: this.subscriptions,
    };
    const temporaryPath = `${this.filePath}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporaryPath, this.filePath);
  }
}

/** The fields of `PushSubscription.toJSON()` the host keeps, each checked. */
function parseSubscription(body: unknown): Omit<StoredPushSubscription, "deviceId" | "createdAt"> {
  const value = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  const endpoint = allowedPushEndpoint(value.endpoint);
  if (!endpoint) throw new Error("This push service is not supported");
  const keys = typeof value.keys === "object" && value.keys !== null ? (value.keys as Record<string, unknown>) : {};
  const p256dh = decodeKey(keys.p256dh);
  const auth = decodeKey(keys.auth);
  if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 0x04 || !onCurve(p256dh))
    throw new Error("The subscription key is invalid");
  if (!auth || auth.length !== 16) throw new Error("The subscription secret is invalid");
  return {
    endpoint: String(value.endpoint),
    p256dh: p256dh.toString("base64url"),
    auth: auth.toString("base64url"),
  };
}

function decodeKey(value: unknown): Buffer | undefined {
  if (typeof value !== "string" || value.length > 128 || !BASE64URL.test(value)) return undefined;
  return Buffer.from(value.replace(/=+$/u, ""), "base64url");
}

/** True when the bytes are a point on P-256: a phone's key that is not would fail every encryption later. */
function onCurve(point: Buffer): boolean {
  try {
    const probe = createECDH("prime256v1");
    probe.generateKeys();
    probe.computeSecret(point);
    return true;
  } catch {
    return false;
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

function createVapidKeys(): VapidKeys {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = privateKey.export({ format: "jwk" });
  const x = Buffer.from(jwk.x!, "base64url");
  const y = Buffer.from(jwk.y!, "base64url");
  return {
    publicKey: Buffer.concat([Buffer.from([0x04]), x, y]).toString("base64url"),
    privateKey: jwk.d!,
  };
}

function validVapidKeys(value: unknown): value is VapidKeys {
  if (!value || typeof value !== "object") return false;
  const keys = value as Record<string, unknown>;
  if (decodeKey(keys.publicKey)?.length !== 65 || decodeKey(keys.privateKey)?.length !== 32) return false;
  try {
    vapidSigningKey(keys as unknown as VapidKeys);
    return true;
  } catch {
    return false;
  }
}

function vapidSigningKey(keys: VapidKeys): KeyObject {
  const point = Buffer.from(keys.publicKey, "base64url");
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: keys.privateKey,
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
}

/** The `Authorization` header of RFC 8292: `vapid t=<ES256 JWT>, k=<public key>`. */
export function vapidAuthorization(audience: string, publicKey: string, privateKey: KeyObject, now: number): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
    aud: audience,
    exp: Math.floor(now / 1000) + VAPID_TOKEN_LIFETIME_SECONDS,
    sub: VAPID_SUBJECT,
  })}`;
  // JOSE wants the raw r||s pair, not the DER signature Node produces by default.
  const signature = sign("sha256", Buffer.from(unsigned, "utf8"), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${signature.toString("base64url")}, k=${publicKey}`;
}

/**
 * RFC 8291 message encryption: one aes128gcm record (RFC 8188) for the phone's key.
 *
 * `salt` and `serverPrivateKey` exist for the RFC's test vector; a real push
 * always draws a fresh ephemeral key and salt.
 */
export function encryptPushPayload(
  plaintext: Buffer,
  subscription: { p256dh: Buffer; auth: Buffer },
  fixed: { salt?: Buffer; serverPrivateKey?: Buffer } = {},
): Buffer {
  const ecdh = createECDH("prime256v1");
  if (fixed.serverPrivateKey) ecdh.setPrivateKey(fixed.serverPrivateKey);
  else ecdh.generateKeys();
  const serverPublicKey = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(subscription.p256dh);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), subscription.p256dh, serverPublicKey]);
  const ikm = Buffer.from(hkdfSync("sha256", sharedSecret, subscription.auth, keyInfo, 32));
  const salt = fixed.salt ?? randomBytes(16);
  const contentKey = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "latin1"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "latin1"), 12));
  if (plaintext.byteLength + 1 + 16 > RECORD_SIZE) throw new Error("Push payload is too large");
  const cipher = createCipheriv("aes-128-gcm", contentKey, nonce);
  // 0x02 marks the last (and only) record; no further padding is needed for a fixed-shape body.
  const sealed = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([0x02])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(serverPublicKey.length, 20);
  return Buffer.concat([header, serverPublicKey, sealed]);
}

type RequestImplementation = (url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;

/**
 * The real transport: one HTTPS POST. Node's request never follows a redirect,
 * so a 3xx comes back as a status and is treated as a failure.
 */
export function createPushTransport(
  requestImpl: RequestImplementation = httpsRequest,
  timeoutMs = SEND_TIMEOUT_MS,
): PushTransport {
  return ({ endpoint, headers, body }) =>
    new Promise((resolve, reject) => {
      const request = requestImpl(endpoint, { method: "POST", headers, timeout: timeoutMs }, (response) => {
        // The body is the push service's diagnostic; only the status matters here.
        response.resume();
        resolve({ status: response.statusCode ?? 0 });
      });
      request.on("timeout", () => request.destroy(new Error("push service did not answer in time")));
      request.on("error", reject);
      request.end(body);
    });
}
