import { createDecipheriv, createECDH, hkdfSync, randomBytes, verify, createPublicKey } from "node:crypto";
import { describe, expect, it } from "vitest";
import { encryptPushPayload as electronEncrypt } from "../../electron/remote/push";
import {
  MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE,
  NativeRemotePush,
  allowedPushEndpoint,
  base64urlDecode,
  base64urlEncode,
  createVapidKeys,
  encryptPushPayload,
  vapidAuthorization,
  type PushRequest,
  type PushStorage,
} from "./native-remote-push";

const subtle = globalThis.crypto.subtle;

function memoryStorage(initial?: string): PushStorage & { text: string | null; writes: number } {
  const storage = {
    text: initial ?? null,
    writes: 0,
    async read() {
      return storage.text;
    },
    async write(text: string) {
      storage.text = text;
      storage.writes += 1;
    },
  };
  return storage;
}

function userAgent() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    ecdh,
    auth,
    subscription(endpoint = "https://web.push.apple.com/" + randomBytes(6).toString("hex")) {
      return {
        endpoint,
        expirationTime: null,
        keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
      };
    },
  };
}

function decrypt(body: Uint8Array, ua: ReturnType<typeof userAgent>): string {
  const buffer = Buffer.from(body);
  const salt = buffer.subarray(0, 16);
  const idLength = buffer[20]!;
  const serverPublic = buffer.subarray(21, 21 + idLength);
  const sealed = buffer.subarray(21 + idLength);
  const shared = ua.ecdh.computeSecret(serverPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), ua.ecdh.getPublicKey(), serverPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, ua.auth, keyInfo, 32));
  const key = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "latin1"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "latin1"), 12));
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const padded = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  return padded.subarray(0, padded.lastIndexOf(0x02)).toString("utf8");
}

function recordingTransport(status: number | ((request: PushRequest) => number) = 201) {
  const requests: PushRequest[] = [];
  return {
    requests,
    transport: async (request: PushRequest) => {
      requests.push(request);
      return { status: typeof status === "function" ? status(request) : status };
    },
  };
}

function build(options: { storage?: ReturnType<typeof memoryStorage>; status?: number | ((request: PushRequest) => number); known?: Set<string>; logs?: string[] } = {}) {
  const storage = options.storage ?? memoryStorage();
  const recorder = recordingTransport(options.status);
  const push = new NativeRemotePush({
    storage,
    transport: recorder.transport,
    now: () => 1_700_000_000_000,
    log: (message) => options.logs?.push(message),
    ...(options.known ? { knownDevices: async () => options.known! } : {}),
  });
  return { push, storage, recorder };
}

describe("push endpoint allow-list", () => {
  it("accepts only known push services over plain https", () => {
    expect(allowedPushEndpoint("https://web.push.apple.com/x")?.hostname).toBe("web.push.apple.com");
    expect(allowedPushEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBeDefined();
    expect(allowedPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBeDefined();
    expect(allowedPushEndpoint("https://wns2.notify.windows.com/x")).toBeDefined();
    for (const bad of [
      "http://web.push.apple.com/x",
      "https://web.push.apple.com:8443/x",
      "https://user@web.push.apple.com/x",
      "https://web.push.apple.com/x#frag",
      "https://evil.example.com/x",
      "https://fcm.googleapis.com.evil.test/x",
      "https://sub.fcm.googleapis.com/x",
      "",
      42,
    ]) {
      expect(allowedPushEndpoint(bad)).toBeUndefined();
    }
  });
});

describe("web push payload encryption", () => {
  it("matches the Electron implementation byte for byte for the same inputs", async () => {
    const ua = userAgent();
    const server = createECDH("prime256v1");
    server.generateKeys();
    const salt = randomBytes(16);
    const point = server.getPublicKey();
    const jwk: JsonWebKey = {
      kty: "EC",
      crv: "P-256",
      d: server.getPrivateKey().toString("base64url"),
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33, 65).toString("base64url"),
      ext: true,
    };
    const plaintext = Buffer.from(JSON.stringify({ kind: "permission", sessionId: "session-1" }));
    const expected = electronEncrypt(
      plaintext,
      { p256dh: ua.ecdh.getPublicKey(), auth: ua.auth },
      { salt, serverPrivateKey: server.getPrivateKey() },
    );
    const actual = await encryptPushPayload(
      subtle,
      plaintext,
      { p256dh: new Uint8Array(ua.ecdh.getPublicKey()), auth: new Uint8Array(ua.auth) },
      { salt: new Uint8Array(salt), serverPrivateJwk: jwk },
    );
    expect(Buffer.from(actual).equals(expected)).toBe(true);
  });

  it("produces a message the subscriber can decrypt", async () => {
    const ua = userAgent();
    const plaintext = new TextEncoder().encode(JSON.stringify({ kind: "completed", sessionId: "s" }));
    const body = await encryptPushPayload(subtle, plaintext, {
      p256dh: new Uint8Array(ua.ecdh.getPublicKey()),
      auth: new Uint8Array(ua.auth),
    });
    expect(decrypt(body, ua)).toBe('{"kind":"completed","sessionId":"s"}');
  });

  it("refuses payloads that do not fit in one record", async () => {
    const ua = userAgent();
    await expect(
      encryptPushPayload(subtle, new Uint8Array(4096), {
        p256dh: new Uint8Array(ua.ecdh.getPublicKey()),
        auth: new Uint8Array(ua.auth),
      }),
    ).rejects.toThrow("Push payload is too large");
  });
});

describe("vapid", () => {
  it("signs a token the public key verifies", async () => {
    const keys = await createVapidKeys(subtle);
    expect(base64urlDecode(keys.publicKey)).toHaveLength(65);
    const point = base64urlDecode(keys.publicKey);
    const signing = await subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", d: keys.privateKey, x: base64urlEncode(point.subarray(1, 33)), y: base64urlEncode(point.subarray(33, 65)), ext: true },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
    const header = await vapidAuthorization(subtle, "https://web.push.apple.com", keys.publicKey, signing, 1_700_000_000_000);
    const match = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/u.exec(header);
    expect(match).not.toBeNull();
    const [, head, claims, signature, publicKey] = match!;
    expect(publicKey).toBe(keys.publicKey);
    expect(JSON.parse(Buffer.from(claims!, "base64url").toString())).toEqual({
      aud: "https://web.push.apple.com",
      exp: 1_700_000_000 + 12 * 60 * 60,
      sub: "mailto:peacock-remote@example.com",
    });
    const keyObject = createPublicKey({
      key: { kty: "EC", crv: "P-256", x: base64urlEncode(point.subarray(1, 33)), y: base64urlEncode(point.subarray(33, 65)) },
      format: "jwk",
    });
    const ok = verify("sha256", Buffer.from(head + "." + claims), { key: keyObject, dsaEncoding: "ieee-p1363" }, Buffer.from(signature!, "base64url"));
    expect(ok).toBe(true);
  });
});

describe("push subscriptions", () => {
  it("creates a persistent public key once", async () => {
    const { push, storage } = build();
    const first = await push.publicKey();
    expect(base64urlDecode(first)).toHaveLength(65);
    expect(await push.publicKey()).toBe(first);
    const reloaded = build({ storage });
    expect(await reloaded.push.publicKey()).toBe(first);
  });

  it("rejects unsupported endpoints and malformed keys", async () => {
    const { push } = build();
    const ua = userAgent();
    await expect(push.subscribe("dev", { ...ua.subscription(), endpoint: "https://evil.example.com/x" })).rejects.toThrow(
      "This push service is not supported",
    );
    await expect(push.subscribe("dev", { endpoint: "https://web.push.apple.com/x", keys: { p256dh: base64urlEncode(randomBytes(65)), auth: base64urlEncode(randomBytes(16)) } })).rejects.toThrow(
      "The subscription key is invalid",
    );
    const good = ua.subscription();
    await expect(push.subscribe("dev", { ...good, keys: { ...good.keys, auth: base64urlEncode(randomBytes(8)) } })).rejects.toThrow(
      "The subscription secret is invalid",
    );
    await expect(push.subscribe("dev", null)).rejects.toThrow("This push service is not supported");
    expect(await push.list()).toEqual([]);
  });

  it("replaces a resubscribed endpoint and keeps only the newest few per device", async () => {
    const { push } = build();
    const same = userAgent().subscription("https://web.push.apple.com/same");
    await push.subscribe("dev", same);
    await push.subscribe("dev", same);
    expect(await push.list()).toHaveLength(1);
    for (let index = 0; index < MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE + 2; index += 1) {
      await push.subscribe("dev", userAgent().subscription("https://web.push.apple.com/n" + index));
    }
    const listed = await push.list();
    expect(listed).toHaveLength(MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE);
    expect(listed.some((subscription) => subscription.endpoint.endsWith("/same"))).toBe(false);
    expect(listed.at(-1)?.endpoint).toBe("https://web.push.apple.com/n" + (MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE + 1));
  });

  it("keeps every subscription when several arrive at once", async () => {
    const { push, storage } = build();
    const ones = Array.from({ length: 3 }, () => userAgent().subscription());
    await Promise.all(ones.map((subscription, index) => push.subscribe("dev-" + index, subscription)));
    expect(await push.list()).toHaveLength(3);
    expect(JSON.parse(storage.text!).subscriptions).toHaveLength(3);
  });

  it("unsubscribes only the caller's endpoint and requires an endpoint", async () => {
    const { push } = build();
    const mine = userAgent().subscription();
    await push.subscribe("dev", mine);
    await expect(push.unsubscribe("dev", {})).rejects.toThrow("An endpoint is required");
    await push.unsubscribe("other", { endpoint: mine.endpoint });
    expect(await push.list()).toHaveLength(1);
    await push.unsubscribe("dev", { endpoint: mine.endpoint });
    expect(await push.list()).toHaveLength(0);
  });

  it("drops every subscription of a removed device", async () => {
    const { push } = build();
    await push.subscribe("a", userAgent().subscription());
    await push.subscribe("a", userAgent().subscription());
    await push.subscribe("b", userAgent().subscription());
    expect(await push.removeDevice("a")).toBe(2);
    expect((await push.list()).map((subscription) => subscription.deviceId)).toEqual(["b"]);
  });

  it("restores subscriptions from storage and ignores invalid rows", async () => {
    const first = build();
    const ua = userAgent();
    await first.push.subscribe("dev", ua.subscription());
    const stored = JSON.parse(first.storage.text!);
    stored.subscriptions.push({ deviceId: "x", endpoint: "https://evil.example.com/x", p256dh: "a", auth: "b", createdAt: "t" });
    const reloaded = build({ storage: memoryStorage(JSON.stringify(stored)) });
    expect(await reloaded.push.list()).toHaveLength(1);
    const broken = build({ storage: memoryStorage("not json") });
    expect(await broken.push.list()).toEqual([]);
  });
});

describe("push delivery", () => {
  it("sends an encrypted, signed message to every subscription", async () => {
    const { push, recorder } = build();
    const ua = userAgent();
    await push.subscribe("dev", ua.subscription("https://web.push.apple.com/one"));
    const results = await push.send({ kind: "permission", sessionId: "session-1" });
    expect(results).toEqual(["sent"]);
    const [request] = recorder.requests;
    expect(request!.endpoint.href).toBe("https://web.push.apple.com/one");
    expect(request!.headers["Content-Encoding"]).toBe("aes128gcm");
    expect(request!.headers.Urgency).toBe("high");
    expect(request!.headers.TTL).toBe(String(6 * 60 * 60));
    expect(request!.headers["Content-Length"]).toBe(String(request!.body.byteLength));
    expect(request!.headers.Authorization).toMatch(/^vapid t=.+\..+\..+, k=.+$/u);
    expect(JSON.parse(decrypt(request!.body, ua))).toEqual({ kind: "permission", sessionId: "session-1" });
    await push.send({ kind: "completed", sessionId: "session-2" });
    expect(recorder.requests[1]!.headers.Urgency).toBe("normal");
  });

  it("does nothing without subscribers", async () => {
    const { push, recorder } = build();
    expect(await push.send({ kind: "failed", sessionId: "s" })).toEqual([]);
    expect(recorder.requests).toHaveLength(0);
  });

  it("removes expired subscriptions and keeps ones that merely failed", async () => {
    const logs: string[] = [];
    const { push, storage } = build({ status: (request) => (request.endpoint.pathname === "/gone" ? 410 : request.endpoint.pathname === "/busy" ? 503 : 201), logs });
    await push.subscribe("dev", userAgent().subscription("https://web.push.apple.com/gone"));
    await push.subscribe("dev", userAgent().subscription("https://web.push.apple.com/busy"));
    await push.subscribe("dev", userAgent().subscription("https://web.push.apple.com/fine"));
    expect(await push.send({ kind: "completed", sessionId: "s" })).toEqual(["expired", "failed", "sent"]);
    expect((await push.list()).map((subscription) => new URL(subscription.endpoint).pathname)).toEqual(["/busy", "/fine"]);
    expect(JSON.parse(storage.text!).subscriptions).toHaveLength(2);
    expect(logs.some((line) => line.includes("(410)"))).toBe(true);
    expect(logs.some((line) => line.includes("failed with 503"))).toBe(true);
  });

  it("reports a transport failure without throwing", async () => {
    const storage = memoryStorage();
    const push = new NativeRemotePush({
      storage,
      transport: async () => {
        throw new Error("offline");
      },
    });
    await push.subscribe("dev", userAgent().subscription());
    expect(await push.send({ kind: "failed", sessionId: "s" })).toEqual(["failed"]);
    expect(await push.list()).toHaveLength(1);
  });

  it("skips subscriptions of devices that no longer exist", async () => {
    const known = new Set(["alive"]);
    const { push, recorder, storage } = build({ known });
    await push.subscribe("alive", userAgent().subscription("https://web.push.apple.com/alive"));
    await push.subscribe("revoked", userAgent().subscription("https://web.push.apple.com/revoked"));
    expect(await push.send({ kind: "completed", sessionId: "s" })).toEqual(["sent"]);
    expect(recorder.requests.map((request) => request.endpoint.pathname)).toEqual(["/alive"]);
    expect(JSON.parse(storage.text!).subscriptions).toHaveLength(1);
  });
});
