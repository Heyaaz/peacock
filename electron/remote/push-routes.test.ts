import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REMOTE_PUSH_API } from "../../shared/remote-push.js";
import { DeviceStore } from "./devices.js";
import type { RemoteOperationsHost } from "./operations.js";
import { RemotePush, type PushRequest } from "./push.js";
import { RemoteServer } from "./server.js";
import { RemoteAccessService } from "./service.js";
import { RemoteSettingsStore } from "./settings.js";

/**
 * The push routes and the host's decision to push (#305), end to end on a real
 * loopback server. The push service itself is a recording fake: nothing here
 * reaches the network.
 */

const directories: string[] = [];
const servers: RemoteServer[] = [];
const services: RemoteAccessService[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const service of services.splice(0)) await service.dispose();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function directory(): string {
  const value = mkdtempSync(path.join(tmpdir(), "gajae-remote-push-routes-"));
  directories.push(value);
  return value;
}

function subscription(endpoint = `https://web.push.apple.com/${randomBytes(8).toString("hex")}`) {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint,
    expirationTime: null,
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
}

function recordingTransport() {
  const requests: PushRequest[] = [];
  return {
    requests,
    transport: async (request: PushRequest) => {
      requests.push(request);
      return { status: 201 };
    },
  };
}

/** Push routes never reach the runtime; a host that refuses everything proves it. */
function host(hidden: ReadonlySet<string> = new Set()): RemoteOperationsHost {
  return new Proxy({} as RemoteOperationsHost, {
    get(_target, property) {
      if (property === "hiddenFromRemote") return (sessionId: string) => hidden.has(sessionId);
      if (property === "then") return undefined;
      return () => {
        throw new Error(`push must not call the host: ${String(property)}`);
      };
    },
  });
}

const OWNER = "owner@example.com";

async function serve(options: { push?: boolean } = {}) {
  const folder = directory();
  const devices = new DeviceStore(path.join(folder, "remote-devices.json"));
  const push = new RemotePush({ filePath: path.join(folder, "remote-push.json"), transport: recordingTransport().transport });
  let port = 0;
  const server = new RemoteServer({
    webRoot: path.join(folder, "web"),
    version: "0.1.0",
    workspace: "/tmp/ws",
    devices,
    host: host(),
    port: 0,
    allowedHosts: () => ["127.0.0.1"],
    allowedOrigins: () => [`http://127.0.0.1:${port}`],
    identity: async () => ({ login: OWNER }),
    ...(options.push === false ? {} : { push }),
  });
  await server.start();
  port = server.address.port;
  servers.push(server);
  const origin = `http://127.0.0.1:${port}`;
  return {
    devices,
    push,
    origin,
    url: (value: string) => `${origin}${value}`,
    pair: (permission: "view" | "control" = "view") => devices.add({ name: "iPhone", permission }),
  };
}

type Served = Awaited<ReturnType<typeof serve>>;

function call(
  base: Served,
  method: string,
  endpoint: string,
  options: { token?: string; body?: unknown; origin?: boolean; headers?: Record<string, string> } = {},
) {
  return fetch(base.url(endpoint), {
    method,
    headers: {
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.origin === false ? {} : { Origin: base.origin }),
      ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
      ...options.headers,
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
}

/** A request as Serve forwards it from the owner's own device: no token, a login header. */
function ownerRequest(base: Served, method: string, endpoint: string, body?: unknown): Promise<number> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const request = httpRequest(
      base.url(endpoint),
      {
        method,
        headers: {
          Origin: base.origin,
          "tailscale-user-login": OWNER,
          "x-forwarded-for": "100.101.102.103",
          ...(payload ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(payload)) } : {}),
        },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    request.on("error", reject);
    request.end(payload);
  });
}

describe("push routes", () => {
  it("hands a paired device the host's public key", async () => {
    const base = await serve();
    const { token } = base.pair();
    const response = await call(base, "GET", REMOTE_PUSH_API.publicKey, { token });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { publicKey: string };
    expect(body.publicKey).toBe(base.push.publicKey());
    expect(Buffer.from(body.publicKey, "base64url")).toHaveLength(65);
  });

  it.each(["view", "control"] as const)("lets a %s device subscribe and unsubscribe", async (permission) => {
    const base = await serve();
    const { token, device } = base.pair(permission);
    const browser = subscription();
    const added = await call(base, "POST", REMOTE_PUSH_API.subscribe, { token, body: browser });
    expect(added.status).toBe(204);
    expect(base.push.list()).toMatchObject([{ deviceId: device.id, endpoint: browser.endpoint }]);
    const removed = await call(base, "DELETE", REMOTE_PUSH_API.subscribe, { token, body: { endpoint: browser.endpoint } });
    expect(removed.status).toBe(204);
    expect(base.push.list()).toEqual([]);
  });

  it.each([
    ["an unknown host", "https://attacker.example/collect"],
    ["plain http", "http://web.push.apple.com/x"],
    ["a loopback address", "https://127.0.0.1:8791/api/state"],
  ])("refuses a subscription to %s", async (_label, endpoint) => {
    const base = await serve();
    const { token } = base.pair();
    const response = await call(base, "POST", REMOTE_PUSH_API.subscribe, { token, body: subscription(endpoint) });
    expect(response.status).toBe(400);
    expect(base.push.list()).toEqual([]);
  });

  it("answers a refusal in fixed words, never the store's own, which can name its file", async () => {
    const base = await serve();
    const { token } = base.pair();
    vi.spyOn(base.push, "subscribe").mockImplementation(() => {
      throw new Error("EACCES: permission denied, open '/Users/me/Library/Application Support/Peacock/remote-push.json'");
    });
    const refused = await call(base, "POST", REMOTE_PUSH_API.subscribe, { token, body: subscription() });
    expect(refused.status).toBe(400);
    const refusedText = await refused.text();
    expect(refusedText).not.toContain("/Users/me");
    expect((JSON.parse(refusedText) as { error: { message: string } }).error.message).toBe(
      "This notification subscription was not accepted",
    );
    const unknown = await call(base, "DELETE", REMOTE_PUSH_API.subscribe, { token, body: {} });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as { error: { message: string } }).error.message).toBe(
      "This notification subscription could not be removed",
    );
  });

  it("refuses the owner's tailnet identity on every push route", async () => {
    const base = await serve();
    expect(await ownerRequest(base, "GET", REMOTE_PUSH_API.publicKey)).toBe(403);
    expect(await ownerRequest(base, "POST", REMOTE_PUSH_API.subscribe, subscription())).toBe(403);
    expect(await ownerRequest(base, "DELETE", REMOTE_PUSH_API.subscribe, { endpoint: "https://web.push.apple.com/x" })).toBe(403);
    expect(base.push.list()).toEqual([]);
  });

  it("authenticates before anything else", async () => {
    const base = await serve();
    const response = await call(base, "POST", REMOTE_PUSH_API.subscribe, { body: subscription() });
    expect(response.status).toBe(401);
    expect(base.push.list()).toEqual([]);
  });

  it("refuses a cross-origin or origin-less change", async () => {
    const base = await serve();
    const { token } = base.pair();
    const foreign = await call(base, "POST", REMOTE_PUSH_API.subscribe, {
      token,
      body: subscription(),
      origin: false,
      headers: { Origin: "https://evil.example" },
    });
    expect(foreign.status).toBe(403);
    const missing = await call(base, "DELETE", REMOTE_PUSH_API.subscribe, { token, body: { endpoint: "x" }, origin: false });
    expect(missing.status).toBe(403);
    expect(base.push.list()).toEqual([]);
  });

  it("answers 405 for a method the route does not take", async () => {
    const base = await serve();
    const { token } = base.pair();
    expect((await call(base, "POST", REMOTE_PUSH_API.publicKey, { token, body: {} })).status).toBe(405);
    expect((await call(base, "GET", REMOTE_PUSH_API.subscribe, { token })).status).toBe(405);
  });

  it("answers 404 when the host offers no push", async () => {
    const base = await serve({ push: false });
    const { token } = base.pair();
    expect((await call(base, "GET", REMOTE_PUSH_API.publicKey, { token })).status).toBe(404);
  });
});

async function service(options: { enabled?: boolean; hidden?: string[] } = {}) {
  const folder = directory();
  const settings = new RemoteSettingsStore(folder);
  settings.save({ enabled: options.enabled ?? true, port: 8791 });
  const devices = new DeviceStore(path.join(folder, "remote-devices.json"));
  const recorder = recordingTransport();
  const push = new RemotePush({ filePath: path.join(folder, "remote-push.json"), transport: recorder.transport });
  const value = new RemoteAccessService({
    userDataDirectory: folder,
    webRoot: path.join(folder, "web"),
    version: "0.1.0",
    workspace: () => "/tmp/ws",
    host: host(new Set(options.hidden ?? [])),
    settings,
    devices,
    push,
  });
  services.push(value);
  const { device } = devices.add({ name: "iPhone", permission: "view" });
  push.subscribe(device.id, subscription());
  return { service: value, devices, push, requests: recorder.requests, deviceId: device.id, folder };
}

/** notifyActivity does not wait for delivery; the fake transport answers on the next turns. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

describe("RemoteAccessService push", () => {
  it("drops a device's subscriptions when it is revoked", async () => {
    const { service: remote, push, deviceId } = await service();
    await remote.revokeDevice(deviceId);
    expect(push.list()).toEqual([]);
  });

  it("drops a device's subscriptions when it is forgotten", async () => {
    const { service: remote, push, deviceId } = await service();
    await remote.forgetDevice(deviceId);
    expect(push.list()).toEqual([]);
  });

  it("forgets subscriptions of devices that are gone when it starts", async () => {
    const folder = directory();
    const push = new RemotePush({ filePath: path.join(folder, "remote-push.json"), transport: recordingTransport().transport });
    push.subscribe("removed-while-closed", subscription());
    services.push(
      new RemoteAccessService({
        userDataDirectory: folder,
        webRoot: path.join(folder, "web"),
        version: "0.1.0",
        workspace: () => "/tmp/ws",
        host: host(),
        devices: new DeviceStore(path.join(folder, "remote-devices.json")),
        push,
      }),
    );
    expect(push.list()).toEqual([]);
  });

  it("pushes an approval wait and a finished turn", async () => {
    const { service: remote, requests } = await service();
    remote.notifyActivity("s-1", "permission");
    remote.notifyActivity("s-1", "completed");
    remote.notifyActivity("s-1", "failed");
    await settle();
    expect(requests).toHaveLength(3);
  });

  it.each(["message", "recovered"])("does not push the incidental %s ping", async (category) => {
    const { service: remote, requests } = await service();
    remote.notifyActivity("s-1", category);
    await settle();
    expect(requests).toEqual([]);
  });

  it("does not push a session hidden from remote devices", async () => {
    const { service: remote, requests } = await service({ hidden: ["shell-1"] });
    remote.notifyActivity("shell-1", "completed");
    await settle();
    expect(requests).toEqual([]);
    remote.notifyActivity("s-1", "completed");
    await settle();
    expect(requests).toHaveLength(1);
  });

  it("does not push while remote access is off", async () => {
    const { service: remote, requests } = await service({ enabled: false });
    remote.notifyActivity("s-1", "completed");
    await settle();
    expect(requests).toEqual([]);
  });
});
