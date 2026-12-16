import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentSession } from "../../shared/agent-contract";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => undefined) }));

import { createECDH, randomBytes } from "node:crypto";
import { NativeRemotePush, type PushRequest } from "./native-remote-push";
import { emitRemoteTerminalsChanged } from "./native-remote-terminals";
import {
  cachedRemoteUsage,
  createTauriRemoteBridge,
  notifyTauriRemoteActivity,
  publishTauriRemoteEvent,
  REMOTE_USAGE_TTL_MS,
} from "./tauri-remote-bridge";
import type { ModelUsageReport } from "../../shared/model-usage";

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const settle = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};

describe("cachedRemoteUsage", () => {
  it("serves one report for the TTL and refreshes afterwards", async () => {
    let clock = 1000;
    const report = { readAt: new Date(clock).toISOString(), sources: [] } as ModelUsageReport;
    const read = vi.fn(async () => report);
    const cached = cachedRemoteUsage(read, () => clock);
    expect(await cached()).toBe(report);
    clock += REMOTE_USAGE_TTL_MS - 1;
    expect(await cached()).toBe(report);
    expect(read).toHaveBeenCalledTimes(1);
    clock += 1;
    await cached();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("merges concurrent reads and refreshes after a failure", async () => {
    const { promise, resolve: release } = Promise.withResolvers<void>();
    const report = { readAt: "2026-01-01T00:00:00.000Z", sources: [] } as ModelUsageReport;
    let calls = 0;
    const read = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("unavailable");
      await promise;
      return report;
    });
    const cached = cachedRemoteUsage(read, () => 0);
    await expect(cached()).rejects.toThrow("unavailable");
    const first = cached();
    const second = cached();
    await Promise.resolve();
    expect(read).toHaveBeenCalledTimes(2);
    release();
    expect(await first).toBe(report);
    expect(await second).toBe(report);
    expect(read).toHaveBeenCalledTimes(2);
  });
});

function remoteState(overrides: Record<string, unknown> = {}) {
  return {
    enabled: true,
    running: true,
    port: 8791,
    tailscale: { installed: true, connected: true, serveEnabled: true },
    devices: [{ id: "device-1", name: "Phone", permission: "control", createdAt: "2026-01-01T00:00:00Z" }],
    pairing: null,
    ...overrides,
  };
}

function subscription() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    endpoint: "https://web.push.apple.com/" + randomBytes(6).toString("hex"),
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") },
  };
}

function terminalSession(id: string, extra: Record<string, unknown> = {}): AgentSession {
  return {
    id,
    title: id,
    subtitle: "",
    workspace: "/w",
    runtime: "herdr",
    status: "idle",
    updatedAt: "now",
    updatedAtMs: 1,
    pinned: false,
    unread: false,
    accent: "#000",
    ownership: "gajae",
    attachment: "attached",
    agentKind: "shell",
    surfaces: ["terminal"],
    ...extra,
  } as unknown as AgentSession;
}

function fixture(
  options: {
    hidden?: Set<string>;
    state?: Record<string, unknown>;
    sessions?: AgentSession[];
    push?: unknown;
    ack?: boolean | Error;
    listenError?: Error;
  } = {},
) {
  let handler: ((event: { payload: unknown }) => void) | undefined;
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const results: Array<Record<string, unknown>> = [];
  const resultReady: Array<() => void> = [];
  const requests: PushRequest[] = [];
  const requestWaiters: Array<() => void> = [];
  const store = { text: null as string | null };
  const callWaiters: Array<() => void> = [];
  const invokeNative = vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    for (const resolve of callWaiters.splice(0)) resolve();
    if (command === "native_remote_operation_ack") {
      if (options.ack instanceof Error) throw options.ack;
      return options.ack ?? true;
    }
    if (command === "native_remote_operation_result") {
      results.push(args);
      for (const resolve of resultReady.splice(0)) resolve();
      return undefined;
    }
    if (command === "native_remote_state") return remoteState(options.state);
    return undefined;
  });
  const push = new NativeRemotePush({
    storage: {
      read: async () => store.text,
      write: async (text) => {
        store.text = text;
      },
    },
    transport: async (request) => {
      requests.push(request);
      for (const resolve of requestWaiters.splice(0)) resolve();
      return { status: 201 };
    },
  });
  const sessions = options.sessions ?? [terminalSession("terminal-one", { machineId: "machine-1", terminalAddress: "t1" })];
  const listenNative = vi.fn(async (_event: string, listener: (event: { payload: unknown }) => void) => {
    if (options.listenError) throw options.listenError;
    handler = listener;
    return () => {
      handler = undefined;
    };
  });
  const host = {
    hiddenFromRemote: (id: string) => options.hidden?.has(id) ?? false,
  };
  const bridge = createTauriRemoteBridge({
    host,
    version: "1.0.0",
    invokeNative: invokeNative as never,
    listenNative: listenNative as never,
    push: (options.push ?? push) as NativeRemotePush,
    terminals: {
      listSessions: async () => sessions,
      connect: async () => {
        throw new Error("no machine in this test");
      },
    },
  });
  const request = async (operation: string, params: Record<string, unknown> = {}, body: unknown = null) => {
    await settle();
    const before = results.length;
    handler!({
      payload: {
        requestId: "req-" + operation + "-" + before,
        operation,
        params,
        body,
        access: { id: "device-1", name: "Phone", permission: "control", identity: false },
        server: { version: "1.0.0", workspace: "/w", protocol: 1 },
      },
    });
    while (results.length === before) await new Promise<void>((resolve) => resultReady.push(resolve));
    return results[before]!;
  };
  const emit = (payload: unknown): void => handler!({ payload });
  const waitForRequests = async (count: number): Promise<void> => {
    while (requests.length < count) await new Promise<void>((resolve) => requestWaiters.push(resolve));
  };
  const waitForResults = async (count: number): Promise<void> => {
    while (results.length < count) await new Promise<void>((resolve) => resultReady.push(resolve));
  };
  const waitForCall = async (command: string, count = 1): Promise<void> => {
    while (calls.filter((call) => call.command === command).length < count) {
      await new Promise<void>((resolve) => callWaiters.push(resolve));
    }
  };
  return {
    bridge,
    calls,
    results,
    requests,
    push,
    request,
    emit,
    waitForRequests,
    waitForResults,
    waitForCall,
    store,
    invokeNative,
    listenNative,
  };
}

describe("remote bridge internal operations", () => {
  it("serves the push public key and records subscriptions", async () => {
    const { request, push } = fixture();
    const key = await request("push-public-key");
    expect(key.error).toBeNull();
    expect((key.result as { publicKey: string }).publicKey).toHaveLength(87);
    const accepted = await request("push-subscribe", {}, subscription());
    expect(accepted.result).toEqual({ accepted: true });
    expect(await push.list()).toHaveLength(1);
    expect((await push.list())[0]!.deviceId).toBe("device-1");
  });

  it("answers a refused subscription instead of failing the request", async () => {
    const { request, push } = fixture();
    const refused = await request("push-subscribe", {}, { endpoint: "https://evil.example.com/x", keys: {} });
    expect(refused.error).toBeNull();
    expect(refused.result).toEqual({ accepted: false });
    expect(await push.list()).toHaveLength(0);
    const removal = await request("push-unsubscribe", {}, {});
    expect(removal.result).toEqual({ accepted: false });
  });

  it("removes a subscription on request", async () => {
    const { request, push } = fixture();
    const one = subscription();
    await request("push-subscribe", {}, one);
    expect((await request("push-unsubscribe", {}, { endpoint: one.endpoint })).result).toEqual({ accepted: true });
    expect(await push.list()).toHaveLength(0);
  });

  it("routes terminal operations to the relay", async () => {
    const { request } = fixture();
    expect((await request("terminal-read", { sessionId: "terminal-missing", lines: 5 })).result).toEqual({ ok: false, code: "gone" });
    expect((await request("terminal-attach", { attachId: "a1", sessionId: "terminal-one" })).result).toEqual({ ok: false, code: "failed" });
    expect((await request("terminal-write", { attachId: "nope", data: "x" })).result).toEqual({ ok: false, code: "gone" });
    for (const operation of ["terminal-pause", "terminal-resume", "terminal-detach"]) {
      expect((await request(operation, { attachId: "nope" })).result).toEqual({ ok: true });
    }
  });

  it("answers operation names it does not know with an error instead of leaving them waiting", async () => {
    const { emit, results, waitForResults } = fixture();
    await settle();
    emit({
      requestId: "req-unknown",
      operation: "state-but-not-quite",
      params: {},
      body: null,
      access: { id: "device-1", name: "Phone", permission: "control", identity: false },
      server: { version: "1.0.0", workspace: "/w", protocol: 1 },
    });
    await waitForResults(1);
    expect(results[0]).toEqual({
      requestId: "req-unknown",
      result: null,
      error: "Unsupported remote operation: state-but-not-quite",
    });
  });

  it("ignores a request without an id because there is nothing to answer", async () => {
    const { emit, results, calls } = fixture();
    await settle();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    emit({ operation: "state", params: {} });
    emit("garbage");
    await settle();
    expect(errors).toHaveBeenCalledTimes(2);
    expect(results).toHaveLength(0);
    expect(calls.filter((call) => call.command === "native_remote_operation_ack")).toHaveLength(0);
  });

  it("answers in-flight operations with an error when the page goes away", async () => {
    let release: (key: string) => void = () => undefined;
    const pendingKey = new Promise<string>((resolve) => {
      release = resolve;
    });
    const stub = {
      publicKey: () => pendingKey,
      list: async () => [],
      removeDevice: async () => undefined,
      send: async () => undefined,
    };
    const { bridge, emit, results, waitForResults, waitForCall } = fixture({ push: stub });
    await settle();
    emit({
      requestId: "req-hanging",
      operation: "push-public-key",
      params: {},
      body: null,
      access: { id: "device-1", name: "Phone", permission: "control", identity: false },
      server: { version: "1.0.0", workspace: "/w", protocol: 1 },
    });
    await waitForCall("native_remote_operation_ack");
    await settle();
    expect(results).toHaveLength(0);
    bridge.dispose();
    await waitForResults(1);
    expect(results[0]).toEqual({
      requestId: "req-hanging",
      result: null,
      error: "The host reloaded before it could answer",
    });
    release("late-key");
    await settle();
    expect(results).toHaveLength(1);
  });

  it("does not answer an operation twice when it fails after the page went away", async () => {
    let fail: (error: Error) => void = () => undefined;
    const pendingKey = new Promise<string>((_resolve, reject) => {
      fail = reject;
    });
    const stub = {
      publicKey: () => pendingKey,
      list: async () => [],
      removeDevice: async () => undefined,
      send: async () => undefined,
    };
    const { bridge, emit, results, waitForResults, waitForCall } = fixture({ push: stub });
    await settle();
    emit({
      requestId: "req-failing",
      operation: "push-public-key",
      params: {},
      body: null,
      access: { id: "device-1", name: "Phone", permission: "control", identity: false },
      server: { version: "1.0.0", workspace: "/w", protocol: 1 },
    });
    await waitForCall("native_remote_operation_ack");
    await settle();
    bridge.dispose();
    await waitForResults(1);
    fail(new Error("late failure"));
    await settle();
    expect(results).toHaveLength(1);
  });
});

function operationPayload(requestId: string, operation = "push-public-key") {
  return {
    requestId,
    operation,
    params: {},
    body: null,
    access: { id: "device-1", name: "Phone", permission: "control", identity: false },
    server: { version: "1.0.0", workspace: "/w", protocol: 1 },
  };
}

describe("remote bridge window liveness", () => {
  it("tells the host it is ready once it listens for operations", async () => {
    const { invokeNative, listenNative, waitForCall } = fixture();
    await waitForCall("native_remote_host_state");
    const index = invokeNative.mock.calls.findIndex(([command]) => command === "native_remote_host_state");
    expect(invokeNative.mock.calls[index]![1]).toEqual({
      generation: expect.stringMatching(/^remote-host-/u),
      ready: true,
    });
    expect(listenNative).toHaveBeenCalledWith("native:remote-operation", expect.any(Function));
    expect(listenNative.mock.invocationCallOrder[0]!).toBeLessThan(
      invokeNative.mock.invocationCallOrder[index]!,
    );
  });

  it("does not claim to be ready when it could not listen for operations", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { calls, listenNative } = fixture({ listenError: new Error("no event channel") });
    await settle();
    expect(listenNative).toHaveBeenCalledTimes(1);
    expect(calls.filter((call) => call.command === "native_remote_host_state")).toHaveLength(0);
    expect(errors).toHaveBeenCalledWith("Failed to subscribe to remote operations", expect.any(Error));
  });

  it("acknowledges each request with its generation before running it", async () => {
    const { request, calls } = fixture();
    await request("push-public-key");
    const order = calls.map((call) => call.command);
    expect(order.indexOf("native_remote_operation_ack")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("native_remote_operation_ack")).toBeLessThan(
      order.indexOf("native_remote_operation_result"),
    );
    const ack = calls.find((call) => call.command === "native_remote_operation_ack")!;
    const signal = calls.find((call) => call.command === "native_remote_host_state")!;
    expect(ack.args.generation).toBe(signal.args.generation);
    expect(ack.args.requestId).toMatch(/^req-push-public-key-/u);
  });

  it("does not run a request the host already gave up on", async () => {
    const publicKey = vi.fn(async () => "key");
    const stub = { publicKey, list: async () => [], removeDevice: async () => undefined, send: async () => undefined };
    const { emit, results, waitForCall, bridge } = fixture({ push: stub, ack: false });
    await settle();
    emit(operationPayload("req-late"));
    await waitForCall("native_remote_operation_ack");
    await settle();
    expect(publicKey).not.toHaveBeenCalled();
    expect(results).toHaveLength(0);
    bridge.dispose();
  });

  it("does not run a request it could not acknowledge", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const publicKey = vi.fn(async () => "key");
    const stub = { publicKey, list: async () => [], removeDevice: async () => undefined, send: async () => undefined };
    const { emit, results, waitForCall, bridge } = fixture({ push: stub, ack: new Error("command missing") });
    await settle();
    emit(operationPayload("req-unacked"));
    await waitForCall("native_remote_operation_ack");
    await settle();
    expect(publicKey).not.toHaveBeenCalled();
    expect(results).toHaveLength(0);
    expect(errors).toHaveBeenCalledWith("Failed to acknowledge a remote operation", "command missing");
    bridge.dispose();
  });

  it("tells the host when the page goes away", async () => {
    const { bridge, calls, waitForCall } = fixture();
    await waitForCall("native_remote_host_state");
    bridge.dispose();
    await waitForCall("native_remote_host_state", 2);
    const signals = calls.filter((call) => call.command === "native_remote_host_state");
    expect(signals[1]?.args).toEqual({ generation: signals[0]?.args.generation, ready: false });
  });

  it("does not run a request that arrives after the bridge was disposed", async () => {
    const publicKey = vi.fn(async () => "key");
    const stub = { publicKey, list: async () => [], removeDevice: async () => undefined, send: async () => undefined };
    const { bridge, emit, calls, results } = fixture({ push: stub });
    await settle();
    bridge.dispose();
    emit(operationPayload("req-after"));
    await settle();
    expect(publicKey).not.toHaveBeenCalled();
    expect(results).toHaveLength(0);
    expect(calls.filter((call) => call.command === "native_remote_operation_ack")).toHaveLength(0);
  });
});

describe("remote bridge terminal sharing", () => {
  it("shares the terminals when it starts and when terminals change", async () => {
    const { calls } = fixture();
    await settle();
    expect(calls.filter((call) => call.command === "native_remote_terminals_sync")).toHaveLength(1);
    emitRemoteTerminalsChanged();
    await settle();
    expect(calls.filter((call) => call.command === "native_remote_terminals_sync")).toHaveLength(2);
  });

  it("re-shares when a terminal session is created or removed but not for other sessions", async () => {
    const { calls } = fixture();
    await settle();
    const count = () => calls.filter((call) => call.command === "native_remote_terminals_sync").length;
    const base = count();
    await publishTauriRemoteEvent({ type: "session.created", session: terminalSession("terminal-two", { machineId: "machine-1" }) } as AgentEvent);
    await settle();
    expect(count()).toBe(base + 1);
    await publishTauriRemoteEvent({ type: "session.deleted", sessionId: "terminal-two" } as AgentEvent);
    await settle();
    expect(count()).toBe(base + 2);
    await publishTauriRemoteEvent({ type: "session.created", session: terminalSession("chat-1", { agentKind: "gjc" }) } as AgentEvent);
    await publishTauriRemoteEvent({ type: "session.deleted", sessionId: "chat-1" } as AgentEvent);
    await settle();
    expect(count()).toBe(base + 2);
  });

  it("stops sharing after it is disposed", async () => {
    const { bridge, calls } = fixture();
    await settle();
    const before = calls.filter((call) => call.command === "native_remote_terminals_sync").length;
    bridge.dispose();
    emitRemoteTerminalsChanged();
    await settle();
    expect(calls.filter((call) => call.command === "native_remote_terminals_sync")).toHaveLength(before);
  });
});

describe("remote bridge notifications", () => {
  it("pushes permission, completed and failed activity to subscribed devices", async () => {
    const { request, requests, bridge, waitForRequests } = fixture();
    await request("push-subscribe", {}, subscription());
    notifyTauriRemoteActivity("session-1", "permission");
    await waitForRequests(1);
    expect(requests[0]!.headers.Urgency).toBe("high");
    notifyTauriRemoteActivity("session-1", "completed");
    await waitForRequests(2);
    notifyTauriRemoteActivity("session-1", "failed");
    await waitForRequests(3);
    notifyTauriRemoteActivity("session-1", "message");
    await settle();
    expect(requests).toHaveLength(3);
    bridge.dispose();
  });

  it("stays quiet for hidden sessions, a disabled remote, or when nobody subscribed", async () => {
    const hidden = fixture({ hidden: new Set(["secret"]) });
    await hidden.request("push-subscribe", {}, subscription());
    notifyTauriRemoteActivity("secret", "permission");
    await settle();
    expect(hidden.requests).toHaveLength(0);
    hidden.bridge.dispose();

    const disabled = fixture({ state: { enabled: false } });
    await disabled.request("push-subscribe", {}, subscription());
    notifyTauriRemoteActivity("session-1", "permission");
    await settle();
    expect(disabled.requests).toHaveLength(0);
    disabled.bridge.dispose();

    const nobody = fixture();
    notifyTauriRemoteActivity("session-1", "permission");
    await settle();
    expect(nobody.calls.some((call) => call.command === "native_remote_state")).toBe(false);
    nobody.bridge.dispose();
  });

  it("forgets the notification subscriptions of a revoked device", async () => {
    const { bridge, request, push, calls, invokeNative } = fixture();
    await request("push-subscribe", {}, subscription());
    invokeNative.mockImplementation(async (command: string, args: Record<string, unknown> = {}) => {
      calls.push({ command, args });
      return remoteState();
    });
    await bridge.revokeDevice("device-1");
    await settle();
    expect(await push.list()).toHaveLength(0);
  });
});
