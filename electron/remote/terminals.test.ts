import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../shared/agent-contract.js";
import { REMOTE_API } from "../../shared/remote-protocol.js";
import type { TerminalSessionRecord } from "../../shared/terminal-ipc.js";
import { HcReplyError } from "../herdr-core/connection.js";
import { DeviceStore } from "./devices.js";
import type { RemoteOperationsHost } from "./operations.js";
import { RemoteServer } from "./server.js";
import { MeshTerminalRelay } from "./terminal-relay.js";

/**
 * Another computer's terminals on a phone (mobile M3): the route family behind one gate, end to end through a
 * real server, device store and relay, with only hc faked.
 */

const directories: string[] = [];
const running: RemoteServer[] = [];

afterEach(async () => {
  for (const server of running.splice(0)) await server.stop();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const AIR = "machine-air";
const OTHER = "machine-other";
const OWNER = "owner@example.com";

const record = (id: string, extra: Partial<TerminalSessionRecord>): TerminalSessionRecord => ({
  id,
  title: id,
  workspace: "~",
  createdAt: new Date(0).toISOString(),
  agentKind: "shell",
  ...extra,
});

/** One of each kind the gate has to tell apart. */
function records(): TerminalSessionRecord[] {
  return [
    record("terminal-air", { machineId: AIR, machineName: "Air", coreId: "air", terminalAddress: "t7" }),
    record("terminal-air-unopened", { machineId: AIR, machineName: "Air" }),
    record("terminal-other", { machineId: OTHER, machineName: "Other", coreId: "o", terminalAddress: "t1" }),
    record("terminal-local", { workspace: "/Users/me", coreId: "mac", terminalAddress: "t2" }),
    record("terminal-claude", { agentKind: "claude", machineId: AIR, coreId: "air", terminalAddress: "t3" }),
  ];
}

interface HcSpy {
  calls: Array<{ method: string; params: unknown }>;
  read?: (params: { terminal: string; lines?: number }) => Promise<{ text: string; complete: boolean; how: string }>;
}

function hostWith(store: { list(): TerminalSessionRecord[] }): RemoteOperationsHost {
  const shellRow = (item: TerminalSessionRecord): AgentSession => ({
    id: item.id,
    title: item.title,
    subtitle: "",
    workspace: item.workspace,
    runtime: "herdr",
    status: "idle",
    updatedAt: "",
    pinned: false,
    unread: false,
    accent: "#fff",
    ownership: "gajae",
    attachment: "attached",
    agentKind: item.agentKind ?? "shell",
  });
  const unused = async (): Promise<never> => {
    throw new Error("not used here");
  };
  return {
    async getConnection() {
      return { state: "connected" as const, backend: "gjc" as const, label: "GJC", detail: "", workspace: "/tmp/ws" };
    },
    async listSessions() {
      return store.list().map(shellRow);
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
    // the desktop's rule, unchanged: every shell stays off the shared state and stream
    hiddenFromRemote: (sessionId) => (store.list().find((item) => item.id === sessionId)?.agentKind ?? "shell") === "shell",
  };
}

interface Harness {
  server: RemoteServer;
  devices: DeviceStore;
  origin: string;
  hc: HcSpy;
  machines: string[];
  logs: string[];
  store: { items: TerminalSessionRecord[]; get(id: string): TerminalSessionRecord | undefined; list(): TerminalSessionRecord[] };
  url(value: string): string;
  pair(permission: "view" | "control", terminal?: boolean): Promise<string>;
  get(token: string | null, value: string, headers?: Record<string, string>): Promise<{ status: number; body: any }>;
}

async function harness(options: { identity?: boolean; relay?: boolean } = {}): Promise<Harness> {
  const directory = mkdtempSync(path.join(tmpdir(), "gajae-remote-terminals-"));
  directories.push(directory);
  const webRoot = path.join(directory, "web");
  mkdirSync(webRoot, { recursive: true });
  writeFileSync(path.join(webRoot, "index.web.html"), "<!doctype html>");
  const devices = new DeviceStore(path.join(directory, "remote-devices.json"));
  const items = records();
  const store = {
    items,
    get: (id: string) => items.find((item) => item.id === id),
    list: () => [...items],
  };
  const hc: HcSpy = { calls: [] };
  const relay = new MeshTerminalRelay({
    store,
    connect: async () => ({
      call: (async (method: string, params: unknown) => {
        hc.calls.push({ method, params });
        if (method === "terminal.read" && hc.read) return hc.read(params as { terminal: string; lines?: number });
        if (method === "terminal.read") return { text: "$ ls\nREADME.md\n$ ", complete: true, how: "screen" };
        throw new Error(`unexpected hc call ${method}`);
      }) as never,
    }),
  });
  const machines = [AIR];
  const logs: string[] = [];
  let port = 0;
  const server = new RemoteServer({
    webRoot,
    version: "0.1.0",
    workspace: "/tmp/ws",
    devices,
    host: hostWith(store),
    port: 0,
    allowedHosts: () => ["127.0.0.1"],
    allowedOrigins: () => [`http://127.0.0.1:${port}`],
    ...(options.identity ? { identity: async () => ({ login: OWNER }) } : {}),
    ...(options.relay === false ? {} : { terminals: () => relay }),
    terminalMachines: () => machines,
    log: (message) => logs.push(message),
  });
  await server.start();
  port = server.address.port;
  running.push(server);
  const origin = `http://127.0.0.1:${port}`;
  const url = (value: string) => `${origin}${value}`;
  return {
    server,
    devices,
    origin,
    hc,
    machines,
    logs,
    store,
    url,
    async pair(permission, terminal = false) {
      const pairing = devices.issuePairingCode(permission);
      const response = await fetch(url(REMOTE_API.pair), {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ code: pairing.code, deviceName: "iPhone" }),
      });
      const body = (await response.json()) as { token: string; deviceId: string };
      if (terminal) devices.setTerminal(body.deviceId, true);
      return body.token;
    },
    get: (token, value, headers = {}) => rawGet(port, value, { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }),
  };
}

/** A raw request: fetch would normalize `..` and percent-encoded dots out of the path before it is sent. */
function rawGet(
  port: number,
  endpoint: string,
  headers: Record<string, string>,
  method = "GET",
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, path: endpoint, method, headers }, (response) => {
      let text = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => (text += chunk));
      response.on("end", () => {
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {
          // not JSON
        }
        resolve({ status: response.statusCode ?? 0, body });
      });
    });
    request.on("error", reject);
    request.end();
  });
}

const identityHeaders = { "tailscale-user-login": OWNER, "x-forwarded-for": "100.64.0.9" };

describe("terminal list (GET /api/terminals)", () => {
  it("lists only the allowed computers' shells to a control device with terminal access", async () => {
    const base = await harness();
    const token = await base.pair("control", true);
    const response = await base.get(token, REMOTE_API.terminals);
    expect(response.status).toBe(200);
    const ids = (response.body.sessions as AgentSession[]).map((row) => row.id).sort();
    expect(ids).toEqual(["terminal-air", "terminal-air-unopened"]);
    for (const row of response.body.sessions as AgentSession[]) {
      expect(row.runtime as string).toBe("terminal");
      expect(row).not.toHaveProperty("terminalAddress");
    }
  });

  it.each([
    ["a view device", "view" as const, false],
    ["a control device without terminal access", "control" as const, false],
  ])("refuses %s", async (_label, permission, terminal) => {
    const base = await harness();
    const token = await base.pair(permission, terminal);
    expect((await base.get(token, REMOTE_API.terminals)).status).toBe(403);
  });

  it("refuses the owner's Tailscale identity, which admits every browser on the tailnet", async () => {
    const base = await harness({ identity: true });
    // the identity itself is good: the shared state answers it
    expect((await base.get(null, REMOTE_API.state, identityHeaders)).status).toBe(200);
    expect((await base.get(null, REMOTE_API.terminals, identityHeaders)).status).toBe(403);
    expect((await base.get(null, REMOTE_API.terminalScreen("terminal-air"), identityHeaders)).status).toBe(403);
  });

  it("refuses everyone when the host has no terminals to offer", async () => {
    const base = await harness({ relay: false });
    const token = await base.pair("control", true);
    expect((await base.get(token, REMOTE_API.terminals)).status).toBe(403);
  });

  it("lists nothing once the computer's switch is off", async () => {
    const base = await harness();
    const token = await base.pair("control", true);
    base.machines.splice(0);
    const response = await base.get(token, REMOTE_API.terminals);
    expect(response.status).toBe(200);
    expect(response.body.sessions).toEqual([]);
  });

  it("only reads: POST is not a method of the list", async () => {
    const base = await harness();
    const token = await base.pair("control", true);
    const response = await rawGet(
      Number(new URL(base.origin).port),
      REMOTE_API.terminals,
      { Authorization: `Bearer ${token}`, Origin: base.origin },
      "POST",
    );
    expect(response.status).toBe(405);
  });
});

describe("terminal screen (GET /api/terminals/:id/screen)", () => {
  it("reads the screen of an allowed shell with terminal.read and nothing else", async () => {
    const base = await harness();
    const token = await base.pair("control", true);
    const response = await base.get(token, `${REMOTE_API.terminalScreen("terminal-air")}?lines=120`);
    expect(response.status).toBe(200);
    expect(response.body.screen).toMatchObject({ text: "$ ls\nREADME.md\n$ ", complete: true });
    expect(base.hc.calls).toEqual([{ method: "terminal.read", params: { terminal: "t7", lines: 120 } }]);
    expect(base.logs.some((line) => line.includes("remote terminal screen read") && line.includes("terminal-air"))).toBe(true);
    // what was on the screen never reaches the log
    expect(base.logs.join("\n")).not.toContain("README.md");
  });

  it("tells the phone to open an unopened terminal on the desktop, and makes none", async () => {
    const base = await harness();
    const token = await base.pair("control", true);
    const response = await base.get(token, REMOTE_API.terminalScreen("terminal-air-unopened"));
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe("conflict");
    expect(base.hc.calls).toEqual([]);
  });

  it("answers an ended terminal as gone instead of starting a new one", async () => {
    const base = await harness();
    base.hc.read = async () => {
      throw new HcReplyError("not_found", "no terminal t7");
    };
    const token = await base.pair("control", true);
    const response = await base.get(token, REMOTE_API.terminalScreen("terminal-air"));
    expect(response.status).toBe(410);
    expect(base.hc.calls.map((call) => call.method)).toEqual(["terminal.read"]);
  });

  it.each([
    ["this Mac's own shell", "terminal-local"],
    ["an agent's terminal", "terminal-claude"],
    ["a computer that is not allowed", "terminal-other"],
    ["a session that does not exist", "terminal-nope"],
  ])("refuses %s with the one answer, without touching hc", async (_label, id) => {
    const base = await harness();
    const token = await base.pair("control", true);
    const response = await base.get(token, REMOTE_API.terminalScreen(id));
    expect(response.status).toBe(403);
    expect(response.body.error.message).toBe("This terminal is not available on this device");
    expect(base.hc.calls).toEqual([]);
  });

  it("follows the device's access on every request: flag off, then view, then the computer's switch", async () => {
    const base = await harness();
    const token = await base.pair("control", true);
    const screen = REMOTE_API.terminalScreen("terminal-air");
    expect((await base.get(token, screen)).status).toBe(200);
    const deviceId = base.devices.list()[0]!.id;
    base.devices.setTerminal(deviceId, false);
    expect((await base.get(token, screen)).status).toBe(403);
    base.devices.setTerminal(deviceId, true);
    expect((await base.get(token, screen)).status).toBe(200);
    // a device turned view-only loses terminal access for good: back to control, it stays off
    base.devices.setPermission(deviceId, "view");
    base.devices.setPermission(deviceId, "control");
    expect(base.devices.get(deviceId)?.terminal).toBeUndefined();
    expect((await base.get(token, screen)).status).toBe(403);
    base.devices.setTerminal(deviceId, true);
    base.machines.splice(0);
    expect((await base.get(token, screen)).status).toBe(403);
  });

  it.each([
    "/api/terminals/..%2F..%2Fstate/screen",
    "/api/terminals/terminal-air%2F..%2Fterminal-local/screen",
    "/api/terminals/%2e%2e/screen",
    "/api/terminals/terminal-air%00/screen",
    "/api/terminals/terminal-air/screen/extra",
    "/api/terminals/terminal-air/../terminal-local/screen",
    "/api/terminals/terminal-air/stream%2F..%2Fscreen",
    "/api/terminals/terminal.air/screen",
  ])("does not let %s out of the terminal routes", async (endpoint) => {
    const base = await harness();
    const token = await base.pair("control", true);
    const response = await base.get(token, endpoint);
    expect([400, 403, 404]).toContain(response.status);
    expect(base.hc.calls).toEqual([]);
  });

  it("bounds the history a read may ask for", async () => {
    const base = await harness();
    const token = await base.pair("control", true);
    const screen = REMOTE_API.terminalScreen("terminal-air");
    expect((await base.get(token, `${screen}?lines=501`)).status).toBe(400);
    expect((await base.get(token, `${screen}?lines=-1`)).status).toBe(400);
    expect((await base.get(token, `${screen}?lines=1e3`)).status).toBe(400);
    expect((await base.get(token, `${screen}?cols=10`)).status).toBe(400);
    expect((await base.get(token, `${screen}?lines=500`)).status).toBe(200);
    expect(base.hc.calls).toHaveLength(1);
  });

  it("reads a screen only with GET: a HEAD neither reads over the mesh nor answers", async () => {
    const base = await harness();
    const token = await base.pair("control", true);
    const response = await rawGet(
      Number(new URL(base.origin).port),
      REMOTE_API.terminalScreen("terminal-air"),
      { Authorization: `Bearer ${token}` },
      "HEAD",
    );
    expect(response.status).toBe(405);
    expect(base.hc.calls).toEqual([]);
  });

  it("keeps a screen that arrives after the device's access went", async () => {
    const base = await harness();
    let release!: () => void;
    base.hc.read = () =>
      new Promise((resolve) => {
        release = () => resolve({ text: "secret output", complete: true, how: "screen" });
      });
    const token = await base.pair("control", true);
    const reading = base.get(token, REMOTE_API.terminalScreen("terminal-air"));
    await vi.waitFor(() => expect(base.hc.calls).toHaveLength(1));
    base.devices.setTerminal(base.devices.list()[0]!.id, false);
    release();
    const response = await reading;
    expect(response.status).toBe(403);
    expect(JSON.stringify(response.body)).not.toContain("secret output");
    expect(base.logs.some((line) => line.includes("remote terminal screen read"))).toBe(false);
  });

  it("reads one screen at a time per device", async () => {
    const base = await harness();
    let release!: () => void;
    base.hc.read = () =>
      new Promise((resolve) => {
        release = () => resolve({ text: "x", complete: true, how: "screen" });
      });
    const token = await base.pair("control", true);
    const screen = REMOTE_API.terminalScreen("terminal-air");
    const first = base.get(token, screen);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await base.get(token, screen)).status).toBe(429);
    release();
    expect((await first).status).toBe(200);
  });
});

describe("the shared state and stream keep shells off", () => {
  it("leaves every shell out of /api/state, terminal access or not", async () => {
    const base = await harness();
    const token = await base.pair("control", true);
    const response = await base.get(token, REMOTE_API.state);
    expect(response.status).toBe(200);
    expect((response.body.sessions as AgentSession[]).map((row) => row.id)).toEqual(["terminal-claude"]);
  });

  it("pings devices with terminal access about a changed list, without saying what changed", async () => {
    const base = await harness();
    const terminalToken = await base.pair("control", true);
    const viewToken = await base.pair("view");
    const terminalStream = await openEvents(base, terminalToken);
    const viewStream = await openEvents(base, viewToken);
    base.server.publish({ type: "session.created", session: { ...(await sessionRow(base)), id: "terminal-air" } });
    base.server.notifyTerminalsChanged();
    const frames = await terminalStream.until((frame) => frame.event === "terminals");
    expect(frames.at(-1)).toEqual({ event: "terminals", data: { changed: true } });
    // the shell's own event never went out
    expect(frames.some((frame) => frame.event === "agent")).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(viewStream.frames.some((frame) => frame.event === "terminals" || frame.event === "agent")).toBe(false);
    terminalStream.close();
    viewStream.close();
  });

  it("pings the device whose terminal access changed, even when it just lost it", async () => {
    const base = await harness();
    const token = await base.pair("control", true);
    const stream = await openEvents(base, token);
    const deviceId = base.devices.list()[0]!.id;
    base.devices.setTerminal(deviceId, false);
    const frames = await stream.until((frame) => frame.event === "terminals");
    expect(frames.at(-1)?.data).toEqual({ changed: true });
    stream.close();
  });
});

async function sessionRow(base: Harness): Promise<AgentSession> {
  const host = hostWith(base.store);
  return (await host.listSessions())[0]!;
}

interface EventFrame {
  event: string;
  data: unknown;
}

async function openEvents(base: Harness, token: string) {
  const controller = new AbortController();
  const response = await fetch(base.url(REMOTE_API.events), {
    headers: { Authorization: `Bearer ${token}` },
    signal: controller.signal,
  });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const frames: EventFrame[] = [];
  let buffer = "";
  let ended = false;
  const pump = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const end = buffer.indexOf("\n\n");
          if (end === -1) break;
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.+)$/mu.exec(block)?.[1];
          const data = /^data: (.+)$/mu.exec(block)?.[1];
          if (event && data) frames.push({ event, data: JSON.parse(data) });
        }
      }
    } catch {
      // aborted
    } finally {
      ended = true;
    }
  })();
  return {
    frames,
    async until(test: (frame: EventFrame) => boolean): Promise<EventFrame[]> {
      for (let waited = 0; waited < 2000; waited += 20) {
        if (frames.some(test)) return frames;
        if (ended) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error(`no matching frame in ${JSON.stringify(frames)}`);
    },
    close() {
      controller.abort();
      void pump;
    },
  };
}
