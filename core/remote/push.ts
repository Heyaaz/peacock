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


export const MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE = 4;
const MAX_ENDPOINT_LENGTH = 2048;
const PUSH_TTL_SECONDS = 6 * 60 * 60;
const SEND_TIMEOUT_MS = 10_000;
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
  body: Buffer;
}

export type PushTransport = (request: PushRequest) => Promise<{ status: number }>;

export type PushDeliveryResult = "sent" | "expired" | "failed";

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

  publicKey(): string {
    return this.keys().publicKey;
  }

  list(): StoredPushSubscription[] {
    return this.subscriptions.map((subscription) => ({ ...subscription }));
  }

  subscribe(deviceId: string, body: unknown): void {
    const parsed = parseSubscription(body);
    this.keys();
    const kept = this.subscriptions.filter((subscription) => subscription.endpoint !== parsed.endpoint);
    const mine = kept.filter((subscription) => subscription.deviceId === deviceId);
    const dropped = new Set(mine.slice(0, Math.max(0, mine.length - (MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE - 1))));
    this.subscriptions = [
      ...kept.filter((subscription) => !dropped.has(subscription)),
      { deviceId, ...parsed, createdAt: new Date(this.now()).toISOString() },
    ];
    this.persist();
  }

  unsubscribe(deviceId: string, body: unknown): void {
    const endpoint = typeof body === "object" && body !== null ? (body as { endpoint?: unknown }).endpoint : undefined;
    if (typeof endpoint !== "string" || !endpoint) throw new Error("An endpoint is required");
    const before = this.subscriptions.length;
    this.subscriptions = this.subscriptions.filter(
      (subscription) => !(subscription.deviceId === deviceId && subscription.endpoint === endpoint),
    );
    if (this.subscriptions.length !== before) this.persist();
  }

  removeDevice(deviceId: string): number {
    const before = this.subscriptions.length;
    this.subscriptions = this.subscriptions.filter((subscription) => subscription.deviceId !== deviceId);
    const removed = before - this.subscriptions.length;
    if (removed) this.persist();
    return removed;
  }

  retainDevices(exists: (deviceId: string) => boolean): void {
    const before = this.subscriptions.length;
    this.subscriptions = this.subscriptions.filter((subscription) => exists(subscription.deviceId));
    if (this.subscriptions.length !== before) this.persist();
  }

  async send(payload: RemotePushPayload): Promise<PushDeliveryResult[]> {
    const targets = [...this.subscriptions];
    if (!targets.length) return [];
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
          Urgency: kind === "permission" ? "high" : "normal",
        },
        body,
      });
      if (status >= 200 && status < 300) return "sent";
      if (status === 404 || status === 410) {
        this.log(`push subscription expired at ${endpoint.hostname} (${status}); removed`);
        return "expired";
      }
      this.log(`push to ${endpoint.hostname} failed with ${status}`);
      return "failed";
    } catch (error) {
      this.log(`push to ${endpoint.hostname} failed: ${error instanceof Error ? error.message : String(error)}`);
      return "failed";
    }
  }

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
      return;
    }
    const vapid = parsed.vapid;
    if (vapid && validVapidKeys(vapid)) this.vapid = { publicKey: vapid.publicKey, privateKey: vapid.privateKey };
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

export function vapidAuthorization(audience: string, publicKey: string, privateKey: KeyObject, now: number): string {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  const unsigned = `${encode({ typ: "JWT", alg: "ES256" })}.${encode({
    aud: audience,
    exp: Math.floor(now / 1000) + VAPID_TOKEN_LIFETIME_SECONDS,
    sub: VAPID_SUBJECT,
  })}`;
  const signature = sign("sha256", Buffer.from(unsigned, "utf8"), { key: privateKey, dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${signature.toString("base64url")}, k=${publicKey}`;
}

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
  const sealed = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([0x02])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(serverPublicKey.length, 20);
  return Buffer.concat([header, serverPublicKey, sealed]);
}

type RequestImplementation = (url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;

export function createPushTransport(
  requestImpl: RequestImplementation = httpsRequest,
  timeoutMs = SEND_TIMEOUT_MS,
): PushTransport {
  return ({ endpoint, headers, body }) =>
    new Promise((resolve, reject) => {
      const request = requestImpl(endpoint, { method: "POST", headers, timeout: timeoutMs }, (response) => {
        response.resume();
        resolve({ status: response.statusCode ?? 0 });
      });
      request.on("timeout", () => request.destroy(new Error("push service did not answer in time")));
      request.on("error", reject);
      request.end(body);
    });
}
