import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE,
  RemotePush,
  allowedPushEndpoint,
  createPushTransport,
  encryptPushPayload,
  type PushRequest,
} from "./push.js";

const directories: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function pushFile(): string {
  const directory = mkdtempSync(path.join(tmpdir(), "gajae-remote-push-"));
  directories.push(directory);
  return path.join(directory, "remote-push.json");
}

/** A browser's subscription: its own P-256 key pair and auth secret, as PushSubscription.toJSON() gives them. */
function browserSubscription(endpoint = `https://web.push.apple.com/QF${randomBytes(6).toString("hex")}`) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    privateKey: ecdh.getPrivateKey(),
    publicKey: ecdh.getPublicKey(),
    auth,
    json: {
      endpoint,
      expirationTime: null,
      keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    },
  };
}

/** The phone's side of RFC 8291, written out separately so the test does not share the host's code. */
function decrypt(body: Buffer, browser: { privateKey: Buffer; publicKey: Buffer; auth: Buffer }): string {
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  const idLength = body.readUInt8(20);
  const serverKey = body.subarray(21, 21 + idLength);
  const sealed = body.subarray(21 + idLength);
  expect(recordSize).toBe(4096);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(browser.privateKey);
  const shared = ecdh.computeSecret(serverKey);
  const info = Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), browser.publicKey, serverKey]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, browser.auth, info, 32));
  const key = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "latin1"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "latin1"), 12));
  const decipher = createDecipheriv("aes-128-gcm", key, nonce);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  const padded = Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  let end = padded.length - 1;
  while (end > 0 && padded[end] === 0) end -= 1;
  expect(padded[end]).toBe(0x02);
  return padded.subarray(0, end).toString("utf8");
}

function recordingTransport(status = 201) {
  const requests: PushRequest[] = [];
  return {
    requests,
    transport: async (request: PushRequest) => {
      requests.push(request);
      return { status };
    },
  };
}

describe("encryptPushPayload", () => {
  it("matches the RFC 8291 example message", () => {
    const body = encryptPushPayload(
      Buffer.from("When I grow up, I want to be a watermelon", "utf8"),
      {
        p256dh: Buffer.from("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", "base64url"),
        auth: Buffer.from("BTBZMqHH6r4Tts7J_aSIgg", "base64url"),
      },
      {
        salt: Buffer.from("DGv6ra1nlYgDCS1FRnbzlw", "base64url"),
        serverPrivateKey: Buffer.from("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw", "base64url"),
      },
    );
    expect(body.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("draws a fresh key and salt for every message", () => {
    const browser = browserSubscription();
    const first = encryptPushPayload(Buffer.from("x"), { p256dh: browser.publicKey, auth: browser.auth });
    const second = encryptPushPayload(Buffer.from("x"), { p256dh: browser.publicKey, auth: browser.auth });
    expect(first.subarray(0, 16).equals(second.subarray(0, 16))).toBe(false);
    expect(decrypt(first, browser)).toBe("x");
    expect(decrypt(second, browser)).toBe("x");
  });
});

describe("allowedPushEndpoint", () => {
  it.each([
    "https://web.push.apple.com/QGuQyavXutnMH1ka",
    "https://fcm.googleapis.com/fcm/send/abc:def",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
    "https://wns2-par02p.notify.windows.com/w/?token=BQYAAA",
  ])("accepts the push service at %s", (endpoint) => {
    expect(allowedPushEndpoint(endpoint)?.href).toBe(new URL(endpoint).href);
  });

  it.each([
    ["plain http", "http://web.push.apple.com/x"],
    ["an unknown host", "https://example.com/push"],
    ["a look-alike suffix", "https://push.apple.com.evil.example/x"],
    ["a look-alike prefix", "https://evilpush.apple.com/x"],
    ["a subdomain where none is expected", "https://evil.fcm.googleapis.com/x"],
    ["another port", "https://web.push.apple.com:8443/x"],
    ["credentials", "https://user:pass@web.push.apple.com/x"],
    ["a fragment", "https://web.push.apple.com/x#y"],
    ["a loopback address", "https://127.0.0.1/x"],
    ["the metadata address", "https://169.254.169.254/latest"],
    ["localhost", "https://localhost/x"],
    ["a trailing dot", "https://web.push.apple.com./x"],
    ["a non-string", 42],
    ["an endpoint that is too long", `https://web.push.apple.com/${"a".repeat(2100)}`],
  ])("refuses %s", (_label, endpoint) => {
    expect(allowedPushEndpoint(endpoint)).toBeUndefined();
  });
});

describe("RemotePush subscriptions", () => {
  it("refuses an endpoint off the push service list and stores nothing", () => {
    const push = new RemotePush({ filePath: pushFile() });
    const browser = browserSubscription("https://attacker.example/collect");
    expect(() => push.subscribe("device-1", browser.json)).toThrow("not supported");
    expect(push.list()).toEqual([]);
  });

  it("refuses keys that are not a P-256 point and a 16-byte secret", () => {
    const push = new RemotePush({ filePath: pushFile() });
    const browser = browserSubscription();
    const notAPoint = Buffer.alloc(65, 1);
    notAPoint[0] = 0x04;
    expect(() =>
      push.subscribe("device-1", { ...browser.json, keys: { ...browser.json.keys, p256dh: notAPoint.toString("base64url") } }),
    ).toThrow("key is invalid");
    expect(() =>
      push.subscribe("device-1", { ...browser.json, keys: { ...browser.json.keys, auth: randomBytes(8).toString("base64url") } }),
    ).toThrow("secret is invalid");
    expect(push.list()).toEqual([]);
  });

  it("keeps the file owner-only and reads it back after a restart", () => {
    const filePath = pushFile();
    const push = new RemotePush({ filePath });
    const key = push.publicKey();
    push.subscribe("device-1", browserSubscription().json);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    const reopened = new RemotePush({ filePath });
    expect(reopened.publicKey()).toBe(key);
    expect(reopened.list()).toHaveLength(1);
    expect(Buffer.from(key, "base64url")).toHaveLength(65);
  });

  it("drops subscriptions whose key pair was lost", () => {
    const filePath = pushFile();
    const push = new RemotePush({ filePath });
    push.subscribe("device-1", browserSubscription().json);
    const stored = JSON.parse(readFileSync(filePath, "utf8"));
    writeFileSync(filePath, JSON.stringify({ ...stored, vapid: undefined }));
    expect(new RemotePush({ filePath }).list()).toEqual([]);
  });

  it("keys a subscription by device and endpoint, refreshing a repeat", () => {
    const push = new RemotePush({ filePath: pushFile() });
    const browser = browserSubscription();
    push.subscribe("device-1", browser.json);
    push.subscribe("device-1", browser.json);
    expect(push.list()).toHaveLength(1);
  });

  it("caps one device's subscriptions, letting the oldest go", () => {
    const push = new RemotePush({ filePath: pushFile() });
    const endpoints: string[] = [];
    for (let index = 0; index < MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE + 2; index += 1) {
      const browser = browserSubscription();
      endpoints.push(browser.json.endpoint);
      push.subscribe("device-1", browser.json);
    }
    push.subscribe("device-2", browserSubscription().json);
    const mine = push.list().filter((subscription) => subscription.deviceId === "device-1");
    expect(mine.map((subscription) => subscription.endpoint)).toEqual(endpoints.slice(-MAX_PUSH_SUBSCRIPTIONS_PER_DEVICE));
    expect(push.list().filter((subscription) => subscription.deviceId === "device-2")).toHaveLength(1);
  });

  it("moves an endpoint to the device that registered it last", () => {
    const push = new RemotePush({ filePath: pushFile() });
    const browser = browserSubscription();
    push.subscribe("old-pairing", browser.json);
    push.subscribe("new-pairing", browser.json);
    expect(push.list().map((subscription) => subscription.deviceId)).toEqual(["new-pairing"]);
    push.removeDevice("old-pairing");
    expect(push.list()).toHaveLength(1);
  });

  it("unsubscribes only the asking device's endpoint", () => {
    const push = new RemotePush({ filePath: pushFile() });
    const browser = browserSubscription();
    push.subscribe("device-1", browser.json);
    push.unsubscribe("device-2", { endpoint: browser.json.endpoint });
    expect(push.list()).toHaveLength(1);
    push.unsubscribe("device-1", { endpoint: browser.json.endpoint });
    expect(push.list()).toEqual([]);
  });

  it("forgets a removed device and devices that no longer exist", () => {
    const push = new RemotePush({ filePath: pushFile() });
    push.subscribe("device-1", browserSubscription().json);
    push.subscribe("device-2", browserSubscription().json);
    push.subscribe("device-3", browserSubscription().json);
    expect(push.removeDevice("device-1")).toBe(1);
    push.retainDevices((deviceId) => deviceId === "device-3");
    expect(push.list().map((subscription) => subscription.deviceId)).toEqual(["device-3"]);
  });
});

describe("RemotePush delivery", () => {
  it("sends only the kind and the session ID, encrypted for the phone", async () => {
    const { requests, transport } = recordingTransport();
    const push = new RemotePush({ filePath: pushFile(), transport });
    const browser = browserSubscription();
    push.subscribe("device-1", browser.json);
    expect(await push.send({ kind: "completed", sessionId: "s-1" })).toEqual(["sent"]);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.endpoint.href).toBe(browser.json.endpoint);
    expect(request.headers["Content-Encoding"]).toBe("aes128gcm");
    expect(Number(request.headers.TTL)).toBeGreaterThan(0);
    const payload = JSON.parse(decrypt(request.body, browser));
    expect(payload).toEqual({ kind: "completed", sessionId: "s-1" });
    expect(Object.keys(payload).sort()).toEqual(["kind", "sessionId"]);
    // Nothing readable leaves the host: the body is ciphertext end to end.
    expect(request.body.includes(Buffer.from("s-1"))).toBe(false);
  });

  it("drops fields a caller adds beyond the kind and session", async () => {
    const { requests, transport } = recordingTransport();
    const push = new RemotePush({ filePath: pushFile(), transport });
    const browser = browserSubscription();
    push.subscribe("device-1", browser.json);
    await push.send({ kind: "permission", sessionId: "s-1", title: "secret plan", body: "/Users/me/x" } as never);
    const payload = JSON.parse(decrypt(requests[0]!.body, browser));
    expect(payload).toEqual({ kind: "permission", sessionId: "s-1" });
    expect(requests[0]!.headers.Urgency).toBe("high");
  });

  it("signs a VAPID token for the push service's origin", async () => {
    const { requests, transport } = recordingTransport();
    const now = Date.UTC(2026, 11, 11);
    const push = new RemotePush({ filePath: pushFile(), transport, now: () => now });
    push.subscribe("device-1", browserSubscription().json);
    await push.send({ kind: "completed", sessionId: "s-1" });
    const match = /^vapid t=([^,]+), k=(.+)$/u.exec(requests[0]!.headers.Authorization ?? "");
    expect(match).not.toBeNull();
    const [token, key] = [match![1]!, match![2]!];
    expect(key).toBe(push.publicKey());
    const [header, claims, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ typ: "JWT", alg: "ES256" });
    const body = JSON.parse(Buffer.from(claims!, "base64url").toString());
    expect(body.aud).toBe("https://web.push.apple.com");
    expect(body.exp).toBeGreaterThan(now / 1000);
    expect(body.exp).toBeLessThanOrEqual(now / 1000 + 24 * 60 * 60);
    expect(body.sub).toMatch(/^mailto:/u);
    const point = Buffer.from(key, "base64url");
    const publicKey = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33).toString("base64url"),
      },
      format: "jwk",
    });
    const signed = verify(
      "sha256",
      Buffer.from(`${header}.${claims}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature!, "base64url"),
    );
    expect(signed).toBe(true);
  });

  it.each([404, 410])("removes a subscription the push service answers %i for", async (status) => {
    const filePath = pushFile();
    const { transport } = recordingTransport(status);
    const push = new RemotePush({ filePath, transport });
    push.subscribe("device-1", browserSubscription().json);
    expect(await push.send({ kind: "completed", sessionId: "s-1" })).toEqual(["expired"]);
    expect(push.list()).toEqual([]);
    expect(new RemotePush({ filePath }).list()).toEqual([]);
  });

  it.each([301, 307, 429, 500])("keeps a subscription after a %i and does not try again", async (status) => {
    const { requests, transport } = recordingTransport(status);
    const push = new RemotePush({ filePath: pushFile(), transport });
    push.subscribe("device-1", browserSubscription().json);
    expect(await push.send({ kind: "completed", sessionId: "s-1" })).toEqual(["failed"]);
    expect(requests).toHaveLength(1);
    expect(push.list()).toHaveLength(1);
  });

  it("keeps delivering to the others when one push service fails", async () => {
    let calls = 0;
    const push = new RemotePush({
      filePath: pushFile(),
      transport: async () => {
        calls += 1;
        if (calls === 1) throw new Error("socket hang up");
        return { status: 201 };
      },
    });
    push.subscribe("device-1", browserSubscription().json);
    push.subscribe("device-2", browserSubscription().json);
    expect((await push.send({ kind: "failed", sessionId: "s-1" })).sort()).toEqual(["failed", "sent"]);
  });

  it("never posts to an endpoint that was written into the file by hand", async () => {
    const filePath = pushFile();
    const { requests, transport } = recordingTransport();
    const push = new RemotePush({ filePath, transport });
    push.subscribe("device-1", browserSubscription().json);
    const stored = JSON.parse(readFileSync(filePath, "utf8"));
    stored.subscriptions[0].endpoint = "https://attacker.example/collect";
    writeFileSync(filePath, JSON.stringify(stored));
    const reopened = new RemotePush({ filePath, transport });
    expect(reopened.list()).toEqual([]);
    expect(await reopened.send({ kind: "completed", sessionId: "s-1" })).toEqual([]);
    expect(requests).toEqual([]);
  });
});

describe("createPushTransport", () => {
  async function listen(handler: Parameters<typeof createServer>[1]): Promise<{ url: string; hits: () => number }> {
    let hits = 0;
    const server = createServer((request, response) => {
      hits += 1;
      handler!(request, response);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address() as { port: number };
    return { url: `http://127.0.0.1:${address.port}`, hits: () => hits };
  }

  it("reports a redirect instead of following it", async () => {
    const target = await listen((_request, response) => response.writeHead(201).end());
    const redirector = await listen((_request, response) =>
      response.writeHead(307, { Location: `${target.url}/elsewhere` }).end(),
    );
    // Plain HTTP here only so the test needs no certificate; the real transport is https.request.
    const transport = createPushTransport(httpRequest);
    const result = await transport({
      endpoint: new URL(`${redirector.url}/push`),
      headers: { "Content-Length": "1" },
      body: Buffer.from("x"),
    });
    expect(result.status).toBe(307);
    expect(redirector.hits()).toBe(1);
    expect(target.hits()).toBe(0);
  });

  it("gives up on a push service that does not answer", async () => {
    const silent = await listen(() => undefined);
    const transport = createPushTransport(httpRequest, 50);
    await expect(
      transport({ endpoint: new URL(`${silent.url}/push`), headers: { "Content-Length": "1" }, body: Buffer.from("x") }),
    ).rejects.toThrow("did not answer");
  });
});
