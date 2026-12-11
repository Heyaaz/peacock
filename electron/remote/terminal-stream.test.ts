import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../shared/agent-contract.js";
import { REMOTE_API } from "../../shared/remote-protocol.js";
import type { TerminalSessionRecord } from "../../shared/terminal-ipc.js";
import { DeviceStore } from "./devices.js";
import type { RemoteOperationsHost } from "./operations.js";
import { RemoteServer } from "./server.js";
import {
  type RemoteTerminalAttachment,
  type RemoteTerminalEnd,
  type RemoteTerminalRelay,
  TerminalGoneError,
  TerminalNotOpenError,
  TerminalResizedError,
} from "./terminal-relay.js";

/**
 * A phone's live view of another computer's terminal (mobile M4): the stream and the typing behind the M3 gate,
 * through a real server and device store, with the relay faked so every attach, write and detach is seen.
 */

const directories: string[] = [];
const running: RemoteServer[] = [];
const opened: Array<{ close(): void }> = [];

afterEach(async () => {
  for (const stream of opened.splice(0)) stream.close();
  for (const server of running.splice(0)) await server.stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const AIR = "machine-air";
const OWNER = "owner@example.com";
const SESSION = "terminal-air";

const record = (id: string, extra: Partial<TerminalSessionRecord> = {}): TerminalSessionRecord => ({
  id,
  title: id,
  workspace: "~",
  createdAt: new Date(0).toISOString(),
  agentKind: "shell",
  machineId: AIR,
  machineName: "Air",
  coreId: "air",
  terminalAddress: "t7",
  ...extra,
});

class FakeAttachment implements RemoteTerminalAttachment {
  readonly cols = 120;
  readonly rows = 36;
  readonly writes: string[] = [];
  paused = 0;
  resumed = 0;
  detached = false;
  /** Set to fail the next writes. */
  writeError?: Error;
  /** Set to hold writes until it settles. */
  writeGate?: Promise<void>;

  constructor(readonly handlers: { onData: (data: string) => void; onExit: (end: RemoteTerminalEnd) => void }) {}

  async write(data: string): Promise<void> {
    if (this.writeGate) await this.writeGate;
    if (this.writeError) throw this.writeError;
    this.writes.push(data);
  }

  pause(): void {
    this.paused += 1;
  }

  resume(): void {
    this.resumed += 1;
  }

  detach(): void {
    this.detached = true;
  }
}

class FakeRelay implements RemoteTerminalRelay {
  readonly attachments: FakeAttachment[] = [];
  attachError?: Error;
  attachGate?: Promise<void>;
  /** What the terminal prints while the attach is being made, before the server has the handle. */
  early: string[] = [];

  constructor(readonly items: TerminalSessionRecord[]) {}

  list(): TerminalSessionRecord[] {
    return [...this.items];
  }

  get(sessionId: string): TerminalSessionRecord | undefined {
    return this.items.find((item) => item.id === sessionId);
  }

  async readScreen(): Promise<{ text: string; complete: boolean }> {
    return { text: "", complete: true };
  }

  async attach(
    _record: TerminalSessionRecord,
    handlers: { onData: (data: string) => void; onExit: (end: RemoteTerminalEnd) => void },
  ): Promise<RemoteTerminalAttachment> {
    if (this.attachGate) await this.attachGate;
    if (this.attachError) throw this.attachError;
    const attachment = new FakeAttachment(handlers);
    for (const data of this.early) handlers.onData(data);
    this.attachments.push(attachment);
    return attachment;
  }
}

function hostWith(relay: FakeRelay): RemoteOperationsHost {
  const unused = async (): Promise<never> => {
    throw new Error("not used here");
  };
  return {
    async getConnection() {
      return { state: "connected" as const, backend: "gjc" as const, label: "GJC", detail: "", workspace: "/tmp/ws" };
    },
    async listSessions() {
      return relay.list().map((item) => ({ id: item.id, agentKind: "shell" }) as AgentSession);
    },
    listHistorySessions: async () => [],
    getTranscript: async () => [],
    getTranscriptPage: async () => ({ items: [], hasMoreBefore: false, hasMoreAfter: false, requests: [] }),
    getTranscriptRevision: async () => "rev",
    refreshSessionContext: async () => undefined,
    listQueuedMessages: async () => [],
    getGoal: unused,
    listSubagents: async () => [],
    getGitStatus: unused,
    getDiff: unused,
    readArtifact: unused,
    sendMessage: unused,
    steerSession: unused,
    queueFollowUp: unused,
    flushQueuedNow: unused,
    suggestNextInput: unused,
    cancelRun: unused,
    resolveToolCall: unused,
    listPendingQuestions: async () => [],
    answerQuestion: unused,
    markSessionRead: unused,
    hiddenFromRemote: () => true,
  };
}

interface SseFrame {
  event: string;
  data: any;
}

interface LiveStream {
  status: number;
  /** The JSON body of a refused stream. */
  body?: any;
  response: IncomingMessage;
  next(timeoutMs?: number): Promise<SseFrame>;
  /** Resolves when the server ended the response. */
  ended: Promise<void>;
  close(): void;
}

interface Harness {
  server: RemoteServer;
  devices: DeviceStore;
  relay: FakeRelay;
  machines: string[];
  logs: string[];
  origin: string;
  port: number;
  pair(options?: { terminal?: boolean; permission?: "view" | "control" }): Promise<{ token: string; deviceId: string }>;
  stream(token: string | null, sessionId?: string, headers?: Record<string, string>): Promise<LiveStream>;
  input(
    token: string,
    body: unknown,
    options?: { sessionId?: string; origin?: string | null; raw?: string },
  ): Promise<{ status: number; body: any }>;
  call(method: string, endpoint: string, headers: Record<string, string>): Promise<{ status: number; body: any }>;
}

async function harness(options: { identity?: boolean; stalledStreamMs?: number; now?: () => number } = {}): Promise<Harness> {
  const directory = mkdtempSync(path.join(tmpdir(), "gajae-remote-terminal-stream-"));
  directories.push(directory);
  const webRoot = path.join(directory, "web");
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(path.join(webRoot, "index.web.html"), "<!doctype html>");
  const devices = new DeviceStore(path.join(directory, "remote-devices.json"));
  const relay = new FakeRelay([
    record(SESSION),
    record("terminal-air-two", { terminalAddress: "t8" }),
    record("terminal-other", { machineId: "machine-other", terminalAddress: "t9" }),
  ]);
  const machines = [AIR];
  const logs: string[] = [];
  let port = 0;
  const server = new RemoteServer({
    webRoot,
    version: "0.1.0",
    workspace: "/tmp/ws",
    devices,
    host: hostWith(relay),
    port: 0,
    allowedHosts: () => ["127.0.0.1"],
    allowedOrigins: () => [`http://127.0.0.1:${port}`],
    ...(options.identity ? { identity: async () => ({ login: OWNER }) } : {}),
    ...(options.stalledStreamMs !== undefined ? { stalledStreamMs: options.stalledStreamMs } : {}),
    ...(options.now ? { now: options.now } : {}),
    terminals: () => relay,
    terminalMachines: () => machines,
    log: (message) => logs.push(message),
  });
  await server.start();
  port = server.address.port;
  running.push(server);
  const origin = `http://127.0.0.1:${port}`;
  const harnessed: Harness = {
    server,
    devices,
    relay,
    machines,
    logs,
    origin,
    port,
    async pair({ terminal = true, permission = "control" } = {}) {
      const pairing = devices.issuePairingCode(permission);
      const response = await fetch(`${origin}${REMOTE_API.pair}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ code: pairing.code, deviceName: "iPhone" }),
      });
      const body = (await response.json()) as { token: string; deviceId: string };
      if (terminal) devices.setTerminal(body.deviceId, true);
      return body;
    },
    stream: (token, sessionId = SESSION, headers = {}) =>
      openStream(port, REMOTE_API.terminalStream(sessionId), { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }),
    input: (token, body, { sessionId = SESSION, origin: sentOrigin = origin, raw } = {}) =>
      send(port, "POST", REMOTE_API.terminalInput(sessionId), {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(sentOrigin ? { Origin: sentOrigin } : {}),
      }, raw ?? JSON.stringify(body)),
    call: (method, endpoint, headers) => send(port, method, endpoint, headers),
  };
  return harnessed;
}

function send(
  port: number,
  method: string,
  endpoint: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path: endpoint, method, headers }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (text += chunk));
      response.on("end", () => {
        let parsed: unknown = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          // not JSON
        }
        resolve({ status: response.statusCode ?? 0, body: parsed });
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}

function openStream(port: number, endpoint: string, headers: Record<string, string>): Promise<LiveStream> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path: endpoint, headers: { Accept: "text/event-stream", ...headers } }, (response) => {
      response.setEncoding("utf8");
      response.on("error", () => undefined);
      const frames: SseFrame[] = [];
      const waiters: Array<() => void> = [];
      let buffer = "";
      let ended!: () => void;
      const endedPromise = new Promise<void>((done) => (ended = done));
      const close = (): void => {
        request.destroy();
        response.destroy();
      };
      if (response.statusCode !== 200) {
        let text = "";
        response.on("data", (chunk: string) => (text += chunk));
        response.on("end", () => {
          let body: unknown = text;
          try {
            body = JSON.parse(text);
          } catch {
            // not JSON
          }
          resolve({ status: response.statusCode ?? 0, body, response, next: () => Promise.reject(new Error("refused")), ended: endedPromise, close });
          ended();
        });
        return;
      }
      response.on("data", (chunk: string) => {
        buffer += chunk;
        let cut: number;
        while ((cut = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, cut);
          buffer = buffer.slice(cut + 2);
          let event = "message";
          const data: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith("event: ")) event = line.slice(7);
            else if (line.startsWith("data: ")) data.push(line.slice(6));
          }
          if (data.length === 0) continue;
          frames.push({ event, data: JSON.parse(data.join("\n")) });
          for (const waiter of waiters.splice(0)) waiter();
        }
      });
      response.on("end", () => {
        ended();
        for (const waiter of waiters.splice(0)) waiter();
      });
      response.on("close", () => ended());
      const live: LiveStream = {
        status: 200,
        response,
        ended: endedPromise,
        close,
        next(timeoutMs = 3000) {
          return new Promise((done, fail) => {
            const timer = setTimeout(() => fail(new Error("no frame in time")), timeoutMs);
            const take = (): void => {
              const frame = frames.shift();
              if (frame) {
                clearTimeout(timer);
                done(frame);
              } else waiters.push(take);
            };
            take();
          });
        },
      };
      opened.push(live);
      resolve(live);
    });
    request.on("error", reject);
    request.end();
  });
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, label = "condition"): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (check()) return;
    await wait(5);
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** A device with terminal access and its live view of the Air's terminal, past the hello. */
async function attached(base: Harness, sessionId = SESSION) {
  const device = await base.pair();
  const stream = await base.stream(device.token, sessionId);
  expect(stream.status).toBe(200);
  const hello = await stream.next();
  expect(hello.event).toBe("hello");
  const attachment = base.relay.attachments.at(-1)!;
  return { device, stream, hello, attachment, attachId: hello.data.attachId as string };
}

describe("live terminal stream (GET /api/terminals/:id/stream)", () => {
  it("opens with a hello at the terminal's own size, then the terminal's output, early bytes first", async () => {
    const base = await harness();
    base.relay.early = ["$ "];
    const { stream, hello, attachment } = await attached(base);
    expect(hello.data).toEqual({ attachId: expect.stringMatching(/^[0-9a-f-]{36}$/u), cols: 120, rows: 36 });
    expect(await stream.next()).toEqual({ event: "output", data: { d: "$ " } });
    attachment.handlers.onData("ls\r\nREADME.md\r\n");
    expect(await stream.next()).toEqual({ event: "output", data: { d: "ls\r\nREADME.md\r\n" } });
    expect(base.server.terminalStreamCount).toBe(1);
    expect(base.logs.some((line) => line.includes("remote terminal attach opened") && line.includes(SESSION))).toBe(true);
  });

  it("tells the program's exit, then closes and lets go of the attach", async () => {
    const base = await harness();
    const { stream, attachment } = await attached(base);
    attachment.handlers.onExit({ exitCode: 2 });
    expect(await stream.next()).toEqual({ event: "exit", data: { exitCode: 2 } });
    expect(await stream.next()).toEqual({ event: "closed", data: { reason: "exited" } });
    await stream.ended;
    expect(attachment.detached).toBe(true);
    expect(base.server.terminalStreamCount).toBe(0);
  });

  it.each([
    ["not opened on the desktop", new TerminalNotOpenError(), 409],
    ["ended", new TerminalGoneError(), 410],
    ["on a computer that does not answer", new Error("relay timeout"), 502],
  ])("refuses a terminal %s, leaving nothing open", async (_label, error, status) => {
    const base = await harness();
    base.relay.attachError = error;
    const device = await base.pair();
    const stream = await base.stream(device.token);
    expect(stream.status).toBe(status);
    expect(base.server.terminalStreamCount).toBe(0);
  });

  it("refuses devices without terminal access, the owner's identity and other computers' terminals, with one answer", async () => {
    const base = await harness();
    const view = await base.pair({ permission: "view", terminal: false });
    const control = await base.pair({ terminal: false });
    const allowed = await base.pair();
    for (const [token, sessionId] of [
      [view.token, SESSION],
      [control.token, SESSION],
      [allowed.token, "terminal-other"],
      [allowed.token, "terminal-missing"],
    ] as const) {
      const stream = await base.stream(token, sessionId);
      expect(stream.status).toBe(403);
      expect(stream.body.error.message).toBe("This terminal is not available on this device");
    }
    expect((await base.stream(null)).status).toBe(401);
    expect(base.relay.attachments).toEqual([]);
  });

  it("never opens one for the owner's tailnet identity", async () => {
    const base = await harness({ identity: true });
    const stream = await base.stream(null, SESSION, { "tailscale-user-login": OWNER, "x-forwarded-for": "100.64.0.9" });
    expect(stream.status).toBe(403);
    expect(base.relay.attachments).toEqual([]);
  });

  it("is GET only: a HEAD or a POST opens no attach, and the input is POST only", async () => {
    const base = await harness();
    const device = await base.pair();
    const auth = { Authorization: `Bearer ${device.token}`, Origin: base.origin };
    expect((await base.call("HEAD", REMOTE_API.terminalStream(SESSION), auth)).status).toBe(405);
    expect((await base.call("POST", REMOTE_API.terminalStream(SESSION), auth)).status).toBe(405);
    expect((await base.call("GET", REMOTE_API.terminalInput(SESSION), auth)).status).toBe(405);
    expect(base.relay.attachments).toEqual([]);
  });

  it("holds two views per device and eight in all", async () => {
    const base = await harness();
    const first = await base.pair();
    await attached(base);
    expect((await base.stream(first.token)).status).toBe(200);
    expect((await base.stream(first.token)).status).toBe(200);
    expect((await base.stream(first.token)).status).toBe(429);
    // two from the attached() device, two from `first`: four more devices fill the other four
    for (let index = 0; index < 2; index += 1) {
      const device = await base.pair();
      expect((await base.stream(device.token)).status).toBe(200);
      expect((await base.stream(device.token)).status).toBe(200);
    }
    expect(base.server.terminalStreamCount).toBe(7);
    const seventh = await base.pair();
    expect((await base.stream(seventh.token)).status).toBe(200);
    const late = await base.pair();
    const refused = await base.stream(late.token);
    expect(refused.status).toBe(429);
    expect(base.server.terminalStreamCount).toBe(8);
  });

  it("lets go of an attach made after the phone left", async () => {
    const base = await harness();
    let open!: () => void;
    base.relay.attachGate = new Promise<void>((resolve) => (open = resolve));
    const device = await base.pair();
    const pending = openStreamAndAbort(base.port, device.token);
    await until(() => base.server.terminalStreamCount === 1, "the reserved slot");
    await pending;
    await until(() => base.server.terminalStreamCount === 0, "the slot to free");
    open();
    await until(() => base.relay.attachments.length === 1, "the late attach");
    await until(() => base.relay.attachments[0]!.detached, "the late attach to be let go");
  });

  it("closes the stream when the phone goes, and the audit line has counts, never content", async () => {
    const base = await harness();
    const { stream, attachment } = await attached(base);
    attachment.handlers.onData("top secret output");
    await stream.next();
    stream.close();
    await until(() => attachment.detached, "the detach");
    const closing = base.logs.find((line) => line.includes("remote terminal attach closed"))!;
    expect(closing).toContain("out 17 chars");
    expect(base.logs.join("\n")).not.toContain("top secret");
  });
});

function openStreamAndAbort(port: number, token: string): Promise<void> {
  return new Promise((resolve) => {
    const request = httpRequest({
      host: "127.0.0.1",
      port,
      path: REMOTE_API.terminalStream(SESSION),
      headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
    });
    request.on("error", () => resolve());
    request.end();
    setTimeout(() => {
      request.destroy();
      resolve();
    }, 50);
  });
}

describe("access taken away closes a live view at once", () => {
  const closesWith = async (base: Harness, stream: LiveStream, attachment: FakeAttachment, left = 0): Promise<void> => {
    expect(await stream.next()).toEqual({ event: "closed", data: { reason: "access-removed" } });
    await stream.ended;
    expect(attachment.detached).toBe(true);
    expect(base.server.terminalStreamCount).toBe(left);
  };

  it("when the device's terminal switch goes off", async () => {
    const base = await harness();
    const { device, stream, attachment } = await attached(base);
    base.devices.setTerminal(device.deviceId, false);
    await closesWith(base, stream, attachment);
  });

  it("when the device is turned down to view", async () => {
    const base = await harness();
    const { device, stream, attachment } = await attached(base);
    base.devices.setPermission(device.deviceId, "view");
    await closesWith(base, stream, attachment);
  });

  it("when the device is revoked", async () => {
    const base = await harness();
    const { device, stream, attachment } = await attached(base);
    base.devices.revoke(device.deviceId);
    await closesWith(base, stream, attachment);
  });

  it("when the computer's switch goes off", async () => {
    const base = await harness();
    const { stream, attachment } = await attached(base);
    base.machines.splice(0);
    base.server.notifyTerminalsChanged();
    await closesWith(base, stream, attachment);
  });

  it("when the session is gone from the desktop", async () => {
    const base = await harness();
    const { stream, attachment } = await attached(base);
    base.relay.items.splice(0, 1);
    base.server.notifyTerminalsChanged();
    await closesWith(base, stream, attachment);
  });

  it("but not another device's view", async () => {
    const base = await harness();
    const kept = await attached(base);
    const { device, stream, attachment } = await attached(base, "terminal-air-two");
    base.devices.setTerminal(device.deviceId, false);
    await closesWith(base, stream, attachment, 1);
    expect(kept.attachment.detached).toBe(false);
    kept.attachment.handlers.onData("still here");
    expect(await kept.stream.next()).toEqual({ event: "output", data: { d: "still here" } });
  });

  it("and typing through a closed view is refused", async () => {
    const base = await harness();
    const { device, attachId, attachment } = await attached(base);
    base.devices.setTerminal(device.deviceId, true);
    base.machines.splice(0);
    base.server.notifyTerminalsChanged();
    base.machines.push(AIR);
    const answer = await base.input(device.token, { attachId, seq: 1, data: "x" });
    expect(answer.status).toBe(409);
    expect(attachment.writes).toEqual([]);
  });
});

describe("a phone that stops reading", () => {
  it("holds the terminal back instead of dropping bytes, lets it go on when the phone reads again", async () => {
    const base = await harness();
    const { stream, attachment } = await attached(base);
    stream.response.pause();
    const chunk = "x".repeat(64 * 1024);
    for (let index = 0; index < 200 && attachment.paused === 0; index += 1) {
      attachment.handlers.onData(chunk);
      await wait(2);
    }
    expect(attachment.paused).toBe(1);
    stream.response.resume();
    await until(() => attachment.resumed === 1, "the resume");
    expect(base.server.terminalStreamCount).toBe(1);
  });

  it("is let go by the heartbeat once it stays blocked", async () => {
    const base = await harness({ stalledStreamMs: 0 });
    const { stream, attachment } = await attached(base);
    stream.response.pause();
    const chunk = "x".repeat(64 * 1024);
    for (let index = 0; index < 200 && attachment.paused === 0; index += 1) {
      attachment.handlers.onData(chunk);
      await wait(2);
    }
    expect(attachment.paused).toBe(1);
    await wait(5);
    (base.server as unknown as { beat(): void }).beat();
    expect(attachment.detached).toBe(true);
    expect(base.server.terminalStreamCount).toBe(0);
    expect(base.logs.some((line) => line.includes("stalled"))).toBe(true);
  });
});

describe("typing into a live view (POST /api/terminals/:id/input)", () => {
  it("types each sequence number once, in order", async () => {
    const base = await harness();
    const { device, attachId, attachment } = await attached(base);
    const first = await base.input(device.token, { attachId, seq: 1, data: "ls\r" });
    expect(first).toEqual({ status: 200, body: { applied: true, seq: 1 } });
    // the same request again, as a retry after a lost answer would send it
    const again = await base.input(device.token, { attachId, seq: 1, data: "ls\r" });
    expect(again).toEqual({ status: 200, body: { applied: false, seq: 1 } });
    expect((await base.input(device.token, { attachId, seq: 2, data: "pwd\r" })).status).toBe(200);
    expect(attachment.writes).toEqual(["ls\r", "pwd\r"]);
  });

  it("closes the view on a gap instead of typing out of order", async () => {
    const base = await harness();
    const { device, attachId, attachment, stream } = await attached(base);
    expect((await base.input(device.token, { attachId, seq: 1, data: "a" })).status).toBe(200);
    const gap = await base.input(device.token, { attachId, seq: 3, data: "c" });
    expect(gap.status).toBe(409);
    expect(await stream.next()).toEqual({ event: "closed", data: { reason: "sequence-gap" } });
    expect(attachment.writes).toEqual(["a"]);
    expect(attachment.detached).toBe(true);
    expect((await base.input(device.token, { attachId, seq: 2, data: "b" })).status).toBe(409);
    expect(attachment.writes).toEqual(["a"]);
  });

  it("answers the same number arriving while it is being typed with the one outcome, and refuses a next one", async () => {
    const base = await harness();
    const { device, attachId, attachment } = await attached(base);
    let release!: () => void;
    attachment.writeGate = new Promise<void>((resolve) => (release = resolve));
    const first = base.input(device.token, { attachId, seq: 1, data: "a" });
    await wait(30);
    const duplicate = base.input(device.token, { attachId, seq: 1, data: "a" });
    const ahead = await base.input(device.token, { attachId, seq: 2, data: "b" });
    expect(ahead.status).toBe(429);
    await wait(30);
    release();
    expect((await first).body).toEqual({ applied: true, seq: 1 });
    expect((await duplicate).body).toEqual({ applied: true, seq: 1 });
    expect(attachment.writes).toEqual(["a"]);
  });

  it("refuses a typing request without the page's Origin or from another one", async () => {
    const base = await harness();
    const { device, attachId, attachment } = await attached(base);
    expect((await base.input(device.token, { attachId, seq: 1, data: "a" }, { origin: null })).status).toBe(403);
    expect((await base.input(device.token, { attachId, seq: 1, data: "a" }, { origin: "https://evil.example" })).status).toBe(403);
    expect(attachment.writes).toEqual([]);
  });

  it("refuses a body over 64 KB and a malformed one", async () => {
    const base = await harness();
    const { device, attachId, attachment } = await attached(base);
    const huge = await base.input(device.token, { attachId, seq: 1, data: "x".repeat(70 * 1024) });
    expect(huge.status).toBe(413);
    for (const body of [{ attachId, seq: 0, data: "a" }, { attachId, seq: 1.5, data: "a" }, { attachId, seq: 1, data: "" }, { attachId: "nope", seq: 1, data: "a" }, { seq: 1, data: "a" }])
      expect((await base.input(device.token, body)).status).toBe(400);
    expect((await base.input(device.token, null, { raw: "{" })).status).toBe(400);
    expect(attachment.writes).toEqual([]);
  });

  it("refuses an attach that is another device's or another terminal's", async () => {
    const base = await harness();
    const { device, attachId, attachment } = await attached(base);
    const other = await base.pair();
    expect((await base.input(other.token, { attachId, seq: 1, data: "a" })).status).toBe(409);
    expect((await base.input(device.token, { attachId, seq: 1, data: "a" }, { sessionId: "terminal-air-two" })).status).toBe(409);
    expect(attachment.writes).toEqual([]);
  });

  it("refuses typing faster than a terminal takes, without using the number up", async () => {
    const base = await harness();
    const { device, attachId, attachment } = await attached(base);
    expect((await base.input(device.token, { attachId, seq: 1, data: "x".repeat(40_000) })).status).toBe(200);
    const fast = await base.input(device.token, { attachId, seq: 2, data: "y".repeat(30_000) });
    expect(fast.status).toBe(429);
    expect(attachment.writes).toHaveLength(1);
    await wait(1_050);
    expect((await base.input(device.token, { attachId, seq: 2, data: "y".repeat(30_000) })).status).toBe(200);
    expect(attachment.writes).toHaveLength(2);
  });

  it("measures that second on the server's own clock", async () => {
    let clock = 5_000_000;
    const base = await harness({ now: () => clock });
    const { device, attachId, attachment } = await attached(base);
    expect((await base.input(device.token, { attachId, seq: 1, data: "x".repeat(40_000) })).status).toBe(200);
    expect((await base.input(device.token, { attachId, seq: 2, data: "y".repeat(30_000) })).status).toBe(429);
    // no real time passes: only the clock the server was given moves on
    clock += 1_000;
    expect((await base.input(device.token, { attachId, seq: 2, data: "y".repeat(30_000) })).status).toBe(200);
    expect(attachment.writes).toHaveLength(2);
  });

  it("closes the view, typing nothing, when the terminal changed size", async () => {
    const base = await harness();
    const { device, attachId, attachment, stream } = await attached(base);
    attachment.writeError = new TerminalResizedError();
    const answer = await base.input(device.token, { attachId, seq: 1, data: "rm -rf build\r" });
    expect(answer.status).toBe(409);
    expect(await stream.next()).toEqual({ event: "closed", data: { reason: "resized" } });
    expect(attachment.writes).toEqual([]);
  });

  it("tells an ended terminal apart from a computer that does not answer", async () => {
    const base = await harness();
    const ended = await attached(base);
    ended.attachment.writeError = Object.assign(new Error("gone"), { kind: "not_found" });
    expect((await base.input(ended.device.token, { attachId: ended.attachId, seq: 1, data: "a" })).status).toBe(410);
    expect(await ended.stream.next()).toEqual({ event: "closed", data: { reason: "exited" } });
    const silent = await attached(base, "terminal-air-two");
    silent.attachment.writeError = new Error("relay timeout");
    expect((await base.input(silent.device.token, { attachId: silent.attachId, seq: 1, data: "a" }, { sessionId: "terminal-air-two" })).status).toBe(502);
    expect(await silent.stream.next()).toEqual({ event: "closed", data: { reason: "input-failed" } });
  });

  it("logs how much was typed, never what", async () => {
    const base = await harness();
    const { device, attachId, stream, attachment } = await attached(base);
    expect((await base.input(device.token, { attachId, seq: 1, data: "hunter2-password\r" })).status).toBe(200);
    stream.close();
    await until(() => attachment.detached, "the detach");
    const closing = base.logs.find((line) => line.includes("remote terminal attach closed"))!;
    expect(closing).toContain("in 17 chars");
    expect(base.logs.join("\n")).not.toContain("hunter2");
  });

  it("closes every view when the server stops", async () => {
    const base = await harness();
    const { stream, attachment } = await attached(base);
    await base.server.stop();
    running.splice(running.indexOf(base.server), 1);
    await stream.ended;
    expect(attachment.detached).toBe(true);
  });
});
