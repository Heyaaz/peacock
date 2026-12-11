/**
 * End-to-end tests of the tailnet relay with Peacock's own client code: the relay-client Uplink / connectRelayClient /
 * lookupPairSlot and the crypto handshakes at the protocol level, and PeacockHostUplink + RemoteMachineManager (what the
 * app runs) for pairing by link and by code and sessions between two hosts that each also act as a client.
 *
 * By default the relay runs in this process. With TAILNET_RELAY_BUNDLE=1 (or a path) every test runs against the built
 * single-file bundle instead, started as a child process: npm run relay:build first.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  bytesEqual,
  generateHostIdentity,
  generateX25519,
  type HostIdentity,
  type KeyPair,
  PAIRING_TTL_MS,
  rawStaticKey,
  relayOriginOf,
  secureLink,
  type SecureSession,
  SessionKind,
  signRelayChallenge,
} from "../../electron/doriterm/crypto/index.js";
import {
  connectRelayClient,
  ed25519Signer,
  lookupPairSlot,
  RelayCloseError,
  type SessionLink,
  Uplink,
  type UplinkState,
} from "../../electron/doriterm/relay-client/index.js";
import { encodeFrame, FRAME_DATA, type HcTransport, makeFrameReader } from "../../electron/herdr-core/connection.js";
import { PeacockHostUplink } from "../../electron/mesh/host-uplink.js";
import { MeshStore } from "../../electron/mesh/mesh-store.js";
import { RemoteMachineManager } from "../../electron/mesh/remote-machine-manager.js";
import { startTailnetRelay } from "./relay.js";

// ---- the relay under test ------------------------------------------------------------------------------------------

interface RelayUnderTest {
  readonly url: string;
  readonly logs: string[];
  close(): Promise<void>;
}

const DEFAULT_BUNDLE = fileURLToPath(new URL("./dist/tailnet-relay.mjs", import.meta.url));
const BUNDLE = process.env.TAILNET_RELAY_BUNDLE;

async function launchRelay(): Promise<RelayUnderTest> {
  if (BUNDLE === undefined || BUNDLE === "") {
    const logs: string[] = [];
    const relay = await startTailnetRelay({ host: "127.0.0.1", port: 0, log: (line) => logs.push(line) });
    return { url: relay.url, logs, close: () => relay.close() };
  }
  const bundle = BUNDLE === "1" ? DEFAULT_BUNDLE : path.resolve(BUNDLE);
  const child = spawn(process.execPath, [bundle, "--host", "127.0.0.1", "--port", "0"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs: string[] = [];
  let pending = "";
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("the bundle did not start:\n" + logs.join("\n"))), 10_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        logs.push(line);
        const listening = / listening url=(\S+)/.exec(line);
        if (listening?.[1] !== undefined) {
          clearTimeout(timer);
          resolve(listening[1]);
        }
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => logs.push("stderr: " + chunk.trimEnd()));
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error("the bundle exited with " + code + ":\n" + logs.join("\n")));
    });
  });
  return {
    url,
    logs,
    close: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await exited;
      clearTimeout(force);
    },
  };
}

// ---- helpers -------------------------------------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await sleep(20);
  }
}

function closeOf(link: { onClose(listener: (error: Error | undefined) => void): unknown }): Promise<Error | undefined> {
  return new Promise((resolve) => link.onClose(resolve));
}

function closeCode(error: Error | undefined): number | undefined {
  return error instanceof RelayCloseError ? error.code : undefined;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Resolves with the first `total` bytes the link delivers. */
function collect(link: { onData(listener: (bytes: Uint8Array) => void): unknown }, total: number): Promise<Uint8Array> {
  const out = new Uint8Array(total);
  let at = 0;
  return new Promise((resolve, reject) => {
    link.onData((bytes) => {
      if (at + bytes.byteLength > total) return reject(new Error("more bytes than expected"));
      out.set(bytes, at);
      at += bytes.byteLength;
      if (at === total) resolve(out);
    });
  });
}

function sendAll(link: { send(bytes: Uint8Array): void }, data: Uint8Array, chunk = 48 * 1024): void {
  for (let at = 0; at < data.byteLength; at += chunk) link.send(data.subarray(at, at + chunk));
}

const countLines = (logs: readonly string[], ...parts: string[]): number =>
  logs.filter((line) => parts.every((part) => line.includes(part))).length;

let relay: RelayUnderTest;
const cleanups: (() => void | Promise<void>)[] = [];
const later = (cleanup: () => void | Promise<void>): void => {
  cleanups.push(cleanup);
};

beforeAll(async () => {
  relay = await launchRelay();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup();
    } catch {
      // best effort
    }
  }
});

afterAll(async () => {
  await relay?.close();
  // TAILNET_RELAY_LOGS=1 prints what the relay logged, one line per event.
  if (process.env.TAILNET_RELAY_LOGS === "1") console.log(relay?.logs.join("\n"));
});

/** A host on the relay through Peacock's Uplink; sessions from `devices` complete the IK handshake. */
interface TestHost {
  readonly identity: HostIdentity;
  readonly uplink: Uplink;
  readonly states: UplinkState[];
  readonly sessions: SessionLink[];
  nextSecured(): Promise<SecureSession>;
}

async function startHost(
  devices: readonly KeyPair[],
  identity = generateHostIdentity(),
  { secure = true }: { readonly secure?: boolean } = {},
): Promise<TestHost> {
  const states: UplinkState[] = [];
  const sessions: SessionLink[] = [];
  const ready: SecureSession[] = [];
  const waiting: ((session: SecureSession) => void)[] = [];
  const onlineBefore = countLines(relay.logs, " host-online ", "host=" + identity.hostId);
  const uplink = await Uplink.start({
    relayUrl: relay.url,
    signer: ed25519Signer(identity.sign.secretKey),
    onState: (state) => states.push(state),
    onSession: (session) => {
      sessions.push(session);
      if (session.pairSlot !== undefined || !secure) return;
      void secureLink(session, {
        role: "responder",
        hostId: identity.hostId,
        staticKey: rawStaticKey(identity.noise),
        authorize: (hello) =>
          hello.kind === SessionKind.Session && devices.some((device) => bytesEqual(device.publicKey, hello.remoteStatic))
            ? { accept: true }
            : { accept: false, reason: "unknown device" },
      }).then(
        (secured) => {
          const waiter = waiting.shift();
          if (waiter !== undefined) waiter(secured);
          else ready.push(secured);
        },
        () => undefined,
      );
    },
  });
  later(() => uplink.stop());
  await waitFor(
    () => countLines(relay.logs, " host-online ", "host=" + identity.hostId) > onlineBefore,
    "the relay to accept host " + identity.hostId,
  );
  return {
    identity,
    uplink,
    states,
    sessions,
    nextSecured: () => {
      const session = ready.shift();
      if (session !== undefined) return Promise.resolve(session);
      return new Promise((resolve) => waiting.push(resolve));
    },
  };
}

async function openSession(host: TestHost, device: KeyPair) {
  const hostSide = host.nextSecured();
  const link = await connectRelayClient({ relayUrl: relay.url, hostId: host.identity.hostId });
  later(() => link.close());
  const client = await secureLink(link, {
    role: "initiator",
    hostId: host.identity.hostId,
    staticKey: rawStaticKey(device),
    remoteStatic: host.identity.noise.publicKey,
  });
  const server = await hostSide;
  return { link, client, server };
}

/** A raw host socket: answers the relay's challenge with `answer` and resolves with how the relay closed it. */
function rawHost(hostId: string, answer: (challenge: Uint8Array) => Uint8Array) {
  const ws = new WebSocket(relay.url.replace(/^http/, "ws") + "/v1/host/" + hostId);
  ws.binaryType = "arraybuffer";
  later(() => ws.close());
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("message", (event: MessageEvent) => {
      if (event.data instanceof ArrayBuffer) ws.send(answer(new Uint8Array(event.data)));
    });
    ws.addEventListener("close", (event: CloseEvent) => resolve({ code: event.code, reason: event.reason }));
  });
  return { ws, closed };
}

// ---- protocol level: relay-client and crypto ----------------------------------------------------------------------

describe("tailnet relay: host authentication", () => {
  it("accepts a host uplink that signs the relay's challenge, and serves it afterwards", async () => {
    const host = await startHost([]);
    expect(host.uplink.hostId).toBe(host.identity.hostId);
    expect(host.states.some((state) => state.state === "answered")).toBe(true);
    // PAIR_SLOT is only served on an authenticated uplink.
    const result = await host.uplink.registerPairSlot("H7K", host.identity.noise.publicKey, Date.now() + PAIRING_TTL_MS);
    expect(result).toBe("registered");
    await host.uplink.clearPairSlot();
  });

  it("refuses answers that are garbage, from another key, or signed for another relay origin (4403)", async () => {
    const identity = generateHostIdentity();
    const other = generateHostIdentity();
    const origin = relayOriginOf(relay.url);
    const garbage = rawHost(identity.hostId, () => new Uint8Array(randomBytes(96)));
    const otherKey = rawHost(identity.hostId, (challenge) => signRelayChallenge(other, origin, challenge));
    const otherOrigin = rawHost(identity.hostId, (challenge) =>
      signRelayChallenge(identity, "ws://relay.elsewhere.example:8787", challenge),
    );
    const results = await Promise.all([garbage.closed, otherKey.closed, otherOrigin.closed]);
    expect(results.map((result) => result.code)).toEqual([4403, 4403, 4403]);
    expect(countLines(relay.logs, " host-auth-failed ", "host=" + identity.hostId)).toBe(3);
    // The right key and origin on the same raw socket path is accepted.
    const good = rawHost(identity.hostId, (challenge) => signRelayChallenge(identity, origin, challenge));
    await waitFor(() => countLines(relay.logs, " host-online ", "host=" + identity.hostId) === 1, "the raw host online");
    good.ws.close(1000);
    expect((await good.closed).code).toBe(1000);
  });

  it("closes an authenticated uplink that sends a malformed frame with 4402", async () => {
    const identity = generateHostIdentity();
    const origin = relayOriginOf(relay.url);
    const raw = rawHost(identity.hostId, (challenge) => signRelayChallenge(identity, origin, challenge));
    await waitFor(() => countLines(relay.logs, " host-online ", "host=" + identity.hostId) === 1, "the raw host online");
    raw.ws.send(new Uint8Array([99, 0, 0, 0, 0]));
    expect((await raw.closed).code).toBe(4402);
    // The relay is still serving.
    expect((await fetch(relay.url + "/healthz")).status).toBe(200);
  });

  it("replaces an older uplink of the same host with 4409 and routes new sessions to the newer one", async () => {
    const identity = generateHostIdentity();
    const first = await startHost([], identity);
    const second = await startHost([], identity);
    expect(await first.uplink.stopped).toBe(4409);
    const link = await connectRelayClient({ relayUrl: relay.url, hostId: identity.hostId });
    later(() => link.close());
    await waitFor(() => second.sessions.length === 1, "the session on the newer uplink");
    expect(first.sessions).toHaveLength(0);
  });
});

describe("tailnet relay: sessions", () => {
  it("closes a client of an offline host with 4404", async () => {
    const nobody = generateHostIdentity();
    const link = await connectRelayClient({ relayUrl: relay.url, hostId: nobody.hostId });
    expect(closeCode(await closeOf(link))).toBe(4404);
  });

  it("answers ping, grants session credit with c:0, and opens the session on the host", async () => {
    const host = await startHost([]);
    const ws = new WebSocket(relay.url.replace(/^http/, "ws") + "/v1/client/" + host.identity.hostId + "?credit=1");
    later(() => ws.close());
    const texts: string[] = [];
    ws.addEventListener("message", (event: MessageEvent) => {
      if (typeof event.data === "string") texts.push(event.data);
    });
    await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
    ws.send("ping");
    await waitFor(() => texts.includes("c:0") && texts.includes("pong"), "c:0 and pong");
    await waitFor(() => host.sessions.length === 1, "the host to see the session");
    expect(host.sessions[0]?.pairSlot).toBeUndefined();
    const ended = closeOf(host.sessions[0]!);
    ws.close(1000);
    expect(await ended).toBeUndefined();
  });

  it("refuses a ninth session still waiting for the host's first DATA with 4429", async () => {
    const host = await startHost([]);
    const dial = () => {
      const ws = new WebSocket(relay.url.replace(/^http/, "ws") + "/v1/client/" + host.identity.hostId + "?credit=1");
      later(() => ws.close());
      return ws;
    };
    for (let i = 0; i < 8; i += 1) dial();
    await waitFor(() => host.sessions.length === 8, "eight pending sessions on the host");
    const ninth = dial();
    const closed = await new Promise<CloseEvent>((resolve) => ninth.addEventListener("close", resolve));
    expect(closed.code).toBe(4429);
    expect(closed.reason).toBe("too many pending sessions");
    expect(host.sessions).toHaveLength(8);
  });

  it("pauses the host for a client that ignores session credit past 4 MiB unacked, and resumes on its acks", async () => {
    const host = await startHost([], undefined, { secure: false });
    // No ?credit=1: the host's sends are not windowed, so only the relay's own flow control holds them.
    const ws = new WebSocket(relay.url.replace(/^http/, "ws") + "/v1/client/" + host.identity.hostId);
    ws.binaryType = "arraybuffer";
    later(() => ws.close());
    const chunks: Uint8Array[] = [];
    let received = 0;
    let acking = false;
    ws.addEventListener("message", (event: MessageEvent) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      chunks.push(new Uint8Array(event.data));
      received += event.data.byteLength;
      if (acking) ws.send("a:" + received);
    });
    await new Promise((resolve) => ws.addEventListener("open", resolve, { once: true }));
    await waitFor(() => host.sessions.length === 1, "the session on the host");
    const data = new Uint8Array(randomBytes(6 * 1024 * 1024));
    for (let at = 0; at < data.byteLength; at += 256 * 1024) void host.sessions[0]!.send(data.subarray(at, at + 256 * 1024));
    const backlog = (): number => countLines(relay.logs, " session-backlog ", "host=" + host.identity.hostId);
    await waitFor(() => backlog() === 1, "the relay to hold the session back");
    acking = true;
    ws.send("a:" + received);
    await waitFor(() => received === data.byteLength, "the rest of the data");
    expect(sha256(Buffer.concat(chunks))).toBe(sha256(data));
    await waitFor(
      () => countLines(relay.logs, " session-backlog-cleared ", "host=" + host.identity.hostId) === 1,
      "the backlog to clear",
    );
    expect(host.sessions[0]?.answered).toBe(true);
    expect(countLines(relay.logs, " session-close ", "host=" + host.identity.hostId)).toBe(0);
  });

  it("carries an E2EE session both ways, multi-MiB with session credit, and passes closes on", async () => {
    const device = generateX25519();
    const host = await startHost([device]);
    const { link, client, server } = await openSession(host, device);
    const up = new Uint8Array(randomBytes(4 * 1024 * 1024 + 123));
    const down = new Uint8Array(randomBytes(3 * 1024 * 1024 + 7));
    const gotUp = collect(server, up.byteLength);
    const gotDown = collect(client, down.byteLength);
    sendAll(client, up);
    sendAll(server, down, 60 * 1024);
    const [hostGot, clientGot] = await Promise.all([gotUp, gotDown]);
    expect(sha256(hostGot)).toBe(sha256(up));
    expect(sha256(clientGot)).toBe(sha256(down));

    // The host closes with its own code: the client hears it, with the relay's reason.
    const clientClosed = closeOf(link);
    server.close(4401, "device revoked");
    const error = await clientClosed;
    expect(closeCode(error)).toBe(4401);
    expect((error as RelayCloseError).reason).toBe("closed by host");

    // The client leaves: the host's session ends.
    const second = await openSession(host, device);
    const hostEnded = closeOf(second.server);
    second.client.close();
    await hostEnded;
  });

  it("routes two hosts at once by hostId, both with session id 1, without crossing streams", async () => {
    const device = generateX25519();
    const air = await startHost([device]);
    const pro = await startHost([device]);
    const [toAir, toPro] = await Promise.all([openSession(air, device), openSession(pro, device)]);
    const payloads = [0, 1, 2, 3].map(() => new Uint8Array(randomBytes(2 * 1024 * 1024 + 11)));
    const [airUp, airDown, proUp, proDown] = payloads as [Uint8Array, Uint8Array, Uint8Array, Uint8Array];
    const got = Promise.all([
      collect(toAir.server, airUp.byteLength),
      collect(toAir.client, airDown.byteLength),
      collect(toPro.server, proUp.byteLength),
      collect(toPro.client, proDown.byteLength),
    ]);
    sendAll(toAir.client, airUp);
    sendAll(toPro.client, proUp);
    sendAll(toAir.server, airDown);
    sendAll(toPro.server, proDown);
    const received = await got;
    expect(received.map(sha256)).toEqual(payloads.map(sha256));
    expect(air.sessions.map((session) => session.sessionId)).toEqual([1]);
    expect(pro.sessions.map((session) => session.sessionId)).toEqual([1]);
  });
});

describe("tailnet relay: pairing slots", () => {
  it("registers, looks up (signed), refuses a taken slot, admits pairing sessions only to the holder, and clears", async () => {
    const a = await startHost([]);
    const b = await startHost([]);
    const expiresAt = Date.now() + PAIRING_TTL_MS;
    expect(await a.uplink.registerPairSlot("PQR", a.identity.noise.publicKey, expiresAt)).toBe("registered");

    const record = await lookupPairSlot({ relayUrl: relay.url, code: "pqr2 3456" });
    expect(record?.hostId).toBe(a.identity.hostId);
    expect(bytesEqual(record!.noiseStaticPub, a.identity.noise.publicKey)).toBe(true);
    expect(bytesEqual(record!.signPub, a.identity.sign.publicKey)).toBe(true);
    expect(record?.expiresAt).toBe(expiresAt);

    expect(await b.uplink.registerPairSlot("PQR", b.identity.noise.publicKey, expiresAt)).toBe("taken");
    // B's clear is acked at once (no 10 s reply timeout) and does not release A's slot.
    const clearStarted = Date.now();
    await b.uplink.clearPairSlot("PQR");
    expect(Date.now() - clearStarted).toBeLessThan(3_000);
    expect((await lookupPairSlot({ relayUrl: relay.url, code: "PQR23456" }))?.hostId).toBe(a.identity.hostId);

    const pairing = await connectRelayClient({ relayUrl: relay.url, hostId: a.identity.hostId, pairSlot: "PQR" });
    later(() => pairing.close());
    await waitFor(() => a.sessions.some((session) => session.pairSlot === "PQR"), "the pairing session on host A");

    const wrongHost = await connectRelayClient({ relayUrl: relay.url, hostId: b.identity.hostId, pairSlot: "PQR" });
    expect(closeCode(await closeOf(wrongHost))).toBe(4410);

    await a.uplink.clearPairSlot();
    expect(await lookupPairSlot({ relayUrl: relay.url, code: "PQR23456" })).toBeUndefined();
    expect(await b.uplink.registerPairSlot("PQR", b.identity.noise.publicKey, expiresAt)).toBe("registered");
    expect((await lookupPairSlot({ relayUrl: relay.url, code: "PQR23456" }))?.hostId).toBe(b.identity.hostId);
    await b.uplink.clearPairSlot();

    expect((await fetch(relay.url + "/v1/pair/ab")).status).toBe(400);
    expect((await fetch(relay.url + "/v1/pair/%E0%A4%A")).status).toBe(400);
    const health = (await (await fetch(relay.url + "/healthz")).json()) as { ok: boolean; hosts: number };
    expect(health.ok).toBe(true);
    expect(health.hosts).toBeGreaterThanOrEqual(2);
  });
});

// ---- app level: PeacockHostUplink + RemoteMachineManager ----------------------------------------------------------

/**
 * A stand-in for `hc connect` on a host: answers hello, terminal.list (one terminal named after the core) and
 * machine.exec the way RemoteMachineManager.readFile asks for a file, from `files`.
 */
function fakeHc(coreName: string, files: ReadonlyMap<string, Uint8Array>): HcTransport {
  const queue: Uint8Array[] = [];
  let waiting: ((result: IteratorResult<Uint8Array>) => void) | undefined;
  let ended = false;
  let resolveExited!: (value: unknown) => void;
  const exited = new Promise<unknown>((resolve) => {
    resolveExited = resolve;
  });
  const emit = (bytes: Uint8Array): void => {
    if (ended) return;
    const take = waiting;
    waiting = undefined;
    if (take !== undefined) take({ value: bytes, done: false });
    else queue.push(bytes);
  };
  const end = (): void => {
    if (ended) return;
    ended = true;
    waiting?.({ value: undefined, done: true });
    waiting = undefined;
    resolveExited(0);
  };
  const reply = (id: number, result: unknown): void =>
    emit(encodeFrame(0, FRAME_DATA, JSON.stringify({ jsonrpc: "2.0", id, result })));
  const reader = makeFrameReader(
    (frame) => {
      if (frame.channel !== 0 || frame.kind !== FRAME_DATA) return;
      const message = JSON.parse(new TextDecoder().decode(frame.payload)) as {
        id: number;
        method: string;
        params: { argv?: string[] };
      };
      if (message.method === "terminal.list") {
        return reply(message.id, {
          hidden_finished: 0,
          machines: [],
          terminals: [
            {
              address: coreName + ":1",
              title: coreName + " shell",
              name: "shell",
              cwd: "/",
              state: "running",
              argv: ["zsh"],
              exit_code: null,
              labels: {},
            },
          ],
        });
      }
      if (message.method === "machine.exec") {
        const target = message.params.argv?.[3] ?? "";
        const data = files.get(target);
        if (data === undefined) {
          return reply(message.id, { code: 1, ms: 1, stderr: btoa("no such file"), stdout: "", timed_out: false, truncated: false });
        }
        const body = JSON.stringify({ path: target, name: path.basename(target), size: data.byteLength, b64: Buffer.from(data).toString("base64") });
        return reply(message.id, {
          code: 0,
          ms: 1,
          stderr: "",
          stdout: Buffer.from(body).toString("base64"),
          timed_out: false,
          truncated: false,
        });
      }
      emit(encodeFrame(0, FRAME_DATA, JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "no such method" } })));
    },
    () => end(),
  );
  let hello: Uint8Array | undefined = new Uint8Array(0);
  return {
    readable: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          const next = queue.shift();
          if (next !== undefined) return Promise.resolve({ value: next, done: false });
          if (ended) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => {
            waiting = resolve;
          });
        },
        return: () => {
          end();
          return Promise.resolve({ value: undefined, done: true });
        },
      }),
    },
    write: (bytes) => {
      if (ended) return;
      if (hello === undefined) return reader(bytes);
      const joined = new Uint8Array(hello.byteLength + bytes.byteLength);
      joined.set(hello);
      joined.set(bytes, hello.byteLength);
      const newline = joined.indexOf(10);
      if (newline < 0) {
        hello = joined;
        return;
      }
      hello = undefined;
      const request = JSON.parse(new TextDecoder().decode(joined.subarray(0, newline))) as { id: number };
      const result = {
        generation: 1,
        framed: true,
        version: "fake-hc/1",
        core: { id: "core-" + coreName, name: coreName },
        methods: ["terminal.list", "machine.exec"],
        features: [],
      };
      emit(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n"));
      if (newline + 1 < joined.byteLength) reader(joined.slice(newline + 1));
    },
    exited,
    kill: end,
  };
}

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "peacock-tailnet-relay-"));
  later(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("tailnet relay: Peacock hosts and remote machines", () => {
  it("pairs Air and Pro both ways (link and code) and runs hc sessions in both directions at once", async () => {
    const quiet = (): void => {};
    const airStore = new MeshStore(tempDir());
    const proStore = new MeshStore(tempDir());
    const airFile = new Uint8Array(randomBytes(3 * 1024 * 1024 + 5));
    const proFile = new Uint8Array(randomBytes(2 * 1024 * 1024 + 9));
    const airHost = new PeacockHostUplink({
      store: airStore,
      openLocalHc: async () => fakeHc("air-core", new Map([["/Users/me/air.png", airFile]])),
      log: quiet,
    });
    const proHost = new PeacockHostUplink({
      store: proStore,
      openLocalHc: async () => fakeHc("pro-core", new Map([["/Users/me/pro.png", proFile]])),
      log: quiet,
    });
    later(() => airHost.dispose());
    later(() => proHost.dispose());
    airHost.setConfig(true, relay.url);
    proHost.setConfig(true, relay.url);
    await waitFor(
      () => airHost.state().status === "connected" && proHost.state().status === "connected",
      "both hosts to reach the relay",
    );
    const airId = airStore.hostIdentity.hostId;
    const proId = proStore.hostIdentity.hostId;
    await waitFor(
      () =>
        countLines(relay.logs, " host-online ", "host=" + airId) > 0 &&
        countLines(relay.logs, " host-online ", "host=" + proId) > 0,
      "the relay to accept both hosts",
    );

    // Air issues a pairing link (the QR's web form); Pro pairs with it.
    const airOffer = (await airHost.issuePairing()).pairing;
    expect(airOffer?.relayUrl).toBe(relay.url);
    const proMachines = new RemoteMachineManager(proStore, { log: quiet });
    later(() => proMachines.dispose());
    const airOnPro = await proMachines.pairByLink({ link: airOffer!.qrLink, name: "Air" });
    expect(airOnPro.hostId).toBe(airId);
    await waitFor(() => airHost.state().pairedDevices.length === 1, "Air to record Pro as paired");

    // Pro issues a code; Air looks it up and pairs by code + fingerprint.
    const proOffer = (await proHost.issuePairing()).pairing;
    const airMachines = new RemoteMachineManager(airStore, { log: quiet });
    later(() => airMachines.dispose());
    let looked: Awaited<ReturnType<RemoteMachineManager["lookupCode"]>> | undefined;
    await waitFor(async () => {
      looked = await airMachines.lookupCode(proOffer!.code, relay.url).catch(() => undefined);
      return looked !== undefined;
    }, "Pro's pairing slot on the relay");
    expect(looked?.hostId).toBe(proId);
    expect(looked?.fingerprint).toBe(proOffer!.fingerprint);
    const proOnAir = await airMachines.pairByCode({
      code: proOffer!.code,
      fingerprint: looked!.fingerprint.replaceAll(" ", "").slice(0, 16),
      relayUrl: relay.url,
      name: "Pro",
    });
    expect(proOnAir.hostId).toBe(proId);
    await waitFor(() => proHost.state().pairedDevices.length === 1, "Pro to record Air as paired");
    // A used code's slot is released, so the code no longer resolves.
    await waitFor(
      async () => (await lookupPairSlot({ relayUrl: relay.url, code: proOffer!.code })) === undefined,
      "Pro's slot to be cleared",
    );

    // hc over E2EE through the relay, both machines at once.
    const [airTerminals, proTerminals] = await Promise.all([
      proMachines.listTerminals(airOnPro.id),
      airMachines.listTerminals(proOnAir.id),
    ]);
    expect(airTerminals.map((terminal) => terminal.title)).toEqual(["air-core shell"]);
    expect(proTerminals.map((terminal) => terminal.title)).toEqual(["pro-core shell"]);
    expect(proMachines.coreInfo(airOnPro.id)?.core.name).toBe("air-core");
    expect(airMachines.coreInfo(proOnAir.id)?.core.name).toBe("pro-core");

    // Multi-MiB answers both ways at once.
    const [fromAir, fromPro] = await Promise.all([
      proMachines.readFile(airOnPro.id, "/Users/me/air.png"),
      airMachines.readFile(proOnAir.id, "/Users/me/pro.png"),
    ]);
    expect(fromAir.dataUrl).toBe("data:image/png;base64," + Buffer.from(airFile).toString("base64"));
    expect(fromPro.dataUrl).toBe("data:image/png;base64," + Buffer.from(proFile).toString("base64"));
    expect(airHost.state().activeSessions).toBeGreaterThanOrEqual(1);
    expect(proHost.state().activeSessions).toBeGreaterThanOrEqual(1);
  });
});
