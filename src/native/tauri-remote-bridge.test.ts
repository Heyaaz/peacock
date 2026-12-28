import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, AgentSession, DelegationBoard, ToolDecision } from "../../shared/agent-contract";
import type { DelegationRecord } from "../../shared/delegation";
import type { AgentAvailability } from "../../shared/terminal-ipc";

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
import { TerminalApprovals } from "./terminal-agent-approvals";
import { sessionOfToolId, TerminalAgentController } from "./terminal-agent-controller";
import { routeTerminalAgents } from "./terminal-agent-router";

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
    host?: Record<string, unknown>;
    routed?: object;
    listAgents?: () => Promise<AgentAvailability[]>;
    startAgentTerminal?: (sessionId: string) => Promise<void>;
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
  const host: Record<string, unknown> = {
    hiddenFromRemote: (id: string) => options.hidden?.has(id) ?? false,
    ...options.host,
  };
  const bridge = createTauriRemoteBridge({
    host: options.routed ?? host,
    version: "1.0.0",
    invokeNative: invokeNative as never,
    listenNative: listenNative as never,
    push: (options.push ?? push) as NativeRemotePush,
    ...(options.listAgents ? { listAgents: options.listAgents } : {}),
    ...(options.startAgentTerminal ? { startAgentTerminal: options.startAgentTerminal } : {}),
    terminals: {
      listSessions: async () => sessions,
      connect: async () => {
        throw new Error("no machine in this test");
      },
    },
  });
  const request = async (
    operation: string,
    params: Record<string, unknown> = {},
    body: unknown = null,
    permission: "view" | "control" = "control",
    accessId = "device-1",
  ) => {
    await settle();
    const before = results.length;
    handler!({
      payload: {
        requestId: "req-" + operation + "-" + before,
        operation,
        params,
        body,
        access: { id: accessId, name: "Phone", permission, identity: false },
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
    host,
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

describe("remote bridge transcript bodies", () => {
  const tool = (status: string) => ({
    id: "t-1",
    sessionId: "terminal-one",
    kind: "tool",
    name: "Bash",
    status,
    input: "ls",
    output: "가".repeat(40_000),
    createdAt: "now",
  });

  it("sends a long finished tool output as a preview in a page and in live events", async () => {
    const page = { items: [tool("completed"), tool("waiting")], requests: [], hasMoreBefore: true, hasMoreAfter: false };
    const { emit, results } = fixture({ host: { getTranscriptPage: async () => page } });
    await settle();
    emit({ ...operationPayload("req-page", "transcript-page"), params: { sessionId: "terminal-one" } });
    await vi.waitFor(() => expect(results).toHaveLength(1));
    const sent = JSON.parse(JSON.stringify(results[0])) as { result?: typeof page };
    const items = JSON.stringify(sent);
    expect(items).toContain("hasMoreBefore");
    expect(items.split("가").length - 1).toBeLessThan(60_000);
    expect(items.split("가").length - 1).toBeGreaterThan(40_000);
    expect(page.items[0]!.output).toHaveLength(40_000);
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockClear();
    await publishTauriRemoteEvent({ type: "transcript.synced", sessionId: "terminal-one", items: [tool("completed")] } as never);
    await publishTauriRemoteEvent({ type: "transcript.appended", sessionId: "terminal-one", item: tool("running") } as never);
    const published = vi.mocked(invoke).mock.calls.map(([, args]) => JSON.stringify(args).length);
    expect(published[0]).toBeLessThan(20_000);
    expect(published[1]).toBeGreaterThan(40_000);
  });
});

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

function delegationRecord(id: string, extra: Record<string, unknown> = {}) {
  return {
    id,
    requestId: "mcp-" + id,
    conductorSessionId: "conductor",
    agent: "codex",
    access: "write",
    title: id,
    state: "running",
    createdAt: 1,
    updatedAt: 1,
    activityAt: 1,
    seq: 1,
    reportedSeq: 0,
    answer: "secret answer",
    answerFile: "/Users/me/answer.md",
    repository: "/Users/me/repo",
    sessionId: "worker-" + id,
    ...extra,
  } as unknown as DelegationRecord;
}

function fakeBoard(initial: DelegationRecord[] = []) {
  let records = initial;
  const off = new Set<string>();
  const listeners = new Set<(next: DelegationRecord[]) => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener(records);
  };
  const setAutoWake = vi.fn(async (id: string, enabled: boolean) => {
    if (enabled) off.delete(id);
    else off.add(id);
    notify();
  });
  const board: DelegationBoard = {
    list: () => records,
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    autoWake: (id) => !off.has(id),
    setAutoWake,
  };
  return {
    board,
    listeners,
    setAutoWake,
    change(next: DelegationRecord[]) {
      records = next;
      notify();
    },
  };
}

function sessionRow(id: string, extra: Record<string, unknown> = {}) {
  return terminalSession(id, { agentKind: "claude", surfaces: ["terminal", "chat"], ...extra });
}

const published = (calls: ReadonlyArray<{ command: string; args: Record<string, unknown> }>) =>
  calls
    .filter((call) => call.command === "native_remote_publish_event")
    .map((call) => call.args.event as { type: string; delegations: { records: DelegationRecord[]; autoWakeOff: string[] } });

describe("remote bridge delegations", () => {
  const host = (board: DelegationBoard | undefined, sessions = [sessionRow("conductor", { orchestrator: true })]) => ({
    listSessions: async () => sessions,
    ...(board ? { delegations: board } : {}),
  });

  it("answers null when the host has no delegation board, so the phone can hide it", async () => {
    const { request, bridge } = fixture({ host: host(undefined) });
    const answered = await request("delegations");
    expect(answered).toMatchObject({ result: null, error: null });
    bridge.dispose();
  });

  it("gives a view-only device the records without the worker's words or the Mac's paths", async () => {
    const fake = fakeBoard([delegationRecord("dlg-1"), delegationRecord("dlg-2", { sessionId: "secret" })]);
    const { request, bridge } = fixture({ host: host(fake.board), hidden: new Set(["secret"]) });
    const answered = await request("delegations", {}, null, "view");
    const result = answered.result as { records: DelegationRecord[]; autoWakeOff: string[] };
    expect(answered.error).toBeNull();
    expect(result.records.map((row) => row.id)).toEqual(["dlg-1"]);
    expect(result.autoWakeOff).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/secret answer|\/Users\/me|mcp-/u);
    bridge.dispose();
  });

  it("publishes changes on the event stream and says nothing when a screen would not change", async () => {
    const fake = fakeBoard([delegationRecord("dlg-1")]);
    const { calls, bridge, waitForCall } = fixture({ host: host(fake.board) });
    await settle();
    fake.change([delegationRecord("dlg-1", { state: "completed", seq: 2 })]);
    await waitForCall("native_remote_publish_event", 1);
    await settle();
    fake.change([delegationRecord("dlg-1", { state: "completed", seq: 2, updatedAt: 9, activityAt: 9 })]);
    await settle();
    expect(published(calls)).toHaveLength(1);
    expect(published(calls)[0]).toMatchObject({
      type: "delegations.updated",
      delegations: { records: [{ id: "dlg-1", state: "completed" }], autoWakeOff: [] },
    });
    bridge.dispose();
    expect(fake.listeners.size).toBe(0);
    fake.change([delegationRecord("dlg-1", { state: "failed", seq: 3 })]);
    await settle();
    expect(published(calls)).toHaveLength(1);
  });

  it("starts listening to a board that appears after the bridge did", async () => {
    const fake = fakeBoard([]);
    const { host: live, request, bridge, calls, waitForCall } = fixture({ host: host(undefined) });
    await settle();
    live.delegations = fake.board;
    await request("delegations");
    fake.change([delegationRecord("dlg-1")]);
    await waitForCall("native_remote_publish_event");
    expect(published(calls)[0]!.delegations.records.map((row) => row.id)).toEqual(["dlg-1"]);
    bridge.dispose();
  });

  it("turns auto wake off and on for a device that may control, and publishes it", async () => {
    const fake = fakeBoard([]);
    const { request, bridge, calls, waitForCall } = fixture({ host: host(fake.board) });
    const answered = await request("set-auto-wake", { sessionId: "conductor" }, { enabled: false, operationId: "op-00000001" });
    expect(answered.error).toBeNull();
    expect(fake.setAutoWake).toHaveBeenCalledWith("conductor", false);
    await waitForCall("native_remote_publish_event");
    expect(published(calls).at(-1)!.delegations.autoWakeOff).toEqual(["conductor"]);
    bridge.dispose();
  });

  it("refuses auto wake from a view-only device, a hidden or unknown session and a malformed body", async () => {
    const fake = fakeBoard([]);
    const { request, bridge } = fixture({
      host: host(fake.board, [sessionRow("conductor"), sessionRow("secret")]),
      hidden: new Set(["secret"]),
    });
    expect((await request("set-auto-wake", { sessionId: "conductor" }, { enabled: false }, "view")).error).toBe(
      "This device is view-only",
    );
    expect((await request("set-auto-wake", { sessionId: "secret" }, { enabled: false })).error).toBe(
      "This session is not available on remote devices",
    );
    expect((await request("set-auto-wake", { sessionId: "missing" }, { enabled: false })).error).toBe("Session not found");
    expect((await request("set-auto-wake", { sessionId: "conductor" }, { enabled: "no" })).error).toBe(
      "Auto wake setting is invalid",
    );
    expect(fake.setAutoWake).not.toHaveBeenCalled();
    bridge.dispose();
  });
});

describe("remote bridge orchestrator sessions", () => {
  const created = () => {
    const createSession = vi.fn(async (input: Record<string, unknown>) =>
      sessionRow("conductor", { runtime: "herdr", ...(input.orchestrator ? { orchestrator: true } : {}) }),
    );
    return {
      createSession,
      host: { listSessions: async () => [sessionRow("existing")], createSession },
    };
  };
  const body = (extra: Record<string, unknown>) => ({
    input: { workspace: "/w", runtime: "herdr", agentKind: "claude", ...extra },
    operationId: "op-00000001",
  });

  it("creates a conductor, never taking a worker's access or worktree from the phone", async () => {
    const stub = created();
    const { request, bridge } = fixture({ host: stub.host });
    const answered = await request(
      "create-session",
      {},
      body({ orchestrator: true, delegation: { access: "write", worktree: { path: "/etc" } } }),
    );
    expect(answered.error).toBeNull();
    expect(stub.createSession.mock.calls[0]![0]).toEqual({
      runtime: "herdr",
      workspace: "/w",
      isolation: "workspace",
      agentKind: "claude",
      orchestrator: true,
    });
    expect(answered.result).toMatchObject({ orchestrator: true, runtime: "terminal" });
    bridge.dispose();
  });

  it("reaches the terminal record through the desktop's router, with the mark and without a delegation", async () => {
    const store = vi.fn(async (input: Record<string, unknown>) =>
      sessionRow("terminal-new", { orchestrator: input.orchestrator === true }),
    );
    const agents = Object.assign(new TerminalAgentController({ createSession: store, get: () => undefined } as never), {
      listSessions: async () => [sessionRow("existing")],
    });
    const gjc = {
      watchTranscripts: () => undefined,
      resolveToolCall: async () => undefined,
      onEvent: () => () => undefined,
    };
    const { request, bridge } = fixture({ routed: routeTerminalAgents(gjc, agents) });
    const answered = await request("create-session", {}, body({ orchestrator: true, delegation: { access: "write" } }));
    expect(answered.error).toBeNull();
    expect(store.mock.calls[0]![0]).toMatchObject({ workspace: "/w", agentKind: "claude", orchestrator: true });
    expect(store.mock.calls[0]![0]).not.toHaveProperty("delegation");
    expect(answered.result).toMatchObject({ orchestrator: true });
    bridge.dispose();
  });

  it("creates an ordinary session when the phone did not ask, and refuses a view-only device", async () => {
    const stub = created();
    const { request, bridge } = fixture({ host: stub.host });
    await request("create-session", {}, body({ orchestrator: false }));
    expect(stub.createSession.mock.calls[0]![0]).not.toHaveProperty("orchestrator");
    expect((await request("create-session", {}, body({ orchestrator: true }), "view")).error).toBe(
      "This device is view-only",
    );
    expect((await request("create-session", {}, body({ orchestrator: "yes" }))).error).toBe("Orchestrator flag is invalid");
    expect(stub.createSession).toHaveBeenCalledTimes(1);
    bridge.dispose();
  });
});

describe("remote bridge sessions started from a phone", () => {
  afterEach(() => vi.unstubAllGlobals());

  const detected: AgentAvailability[] = [
    { id: "claude", name: "Claude Code", installed: true, binary: "/Users/someone/.local/bin/claude", version: "2.1.0" },
    { id: "omp", name: "Oh My Pi", installed: true, binary: "/Users/someone/.local/bin/omp", configured: true },
    { id: "codex", name: "Codex", installed: false, reason: "설치되어 있지 않습니다" },
    { id: "antigravity", name: "Antigravity", installed: true, binary: "/opt/agy" },
    { id: "gjc", name: "GJC", installed: true, binary: "/Users/someone/.bun/bin/gjc" },
    { id: "shell", name: "Shell", installed: true },
  ];
  const startable = [
    { id: "claude", name: "Claude Code", version: "2.1.0", installed: true, runtime: "herdr", surface: "terminal" },
    { id: "omp", name: "Oh My Pi", installed: true, runtime: "omp-rpc", surface: "chat" },
    { id: "antigravity", name: "Antigravity", installed: true, runtime: "antigravity-acp", surface: "chat" },
    { id: "gjc", name: "GJC", installed: true, runtime: "gjc", surface: "chat" },
  ];
  const host = () => ({
    listSessions: async () => [sessionRow("existing")],
    createSession: vi.fn(async (input: Record<string, unknown>) =>
      sessionRow("made", { runtime: input.runtime, agentKind: input.agentKind ?? "gjc" }),
    ),
  });
  const body = (runtime: string, agentKind: string) => ({
    input: { workspace: "/w", runtime, agentKind },
    operationId: "op-00000001",
  });
  let phones = 0;
  const create = (
    request: ReturnType<typeof fixture>["request"],
    runtime: string,
    agentKind: string,
  ) => request("create-session", {}, body(runtime, agentKind), "control", `phone-${(phones += 1)}`);

  it("tells a viewer which installed agents it could start, without any path on the host", async () => {
    const { request, bridge } = fixture({ host: host(), listAgents: async () => detected });
    const answered = await request("agents", {}, null, "view");
    expect(answered.error).toBeNull();
    expect(answered.result).toEqual(startable);
    expect(JSON.stringify(answered.result)).not.toContain("/");
    bridge.dispose();
  });

  it("asks the desktop's own detection when no list was handed to it", async () => {
    const listAgents = vi.fn(async () => detected);
    vi.stubGlobal("window", {
      agentControlDesktop: { terminal: { listAgents } },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const { request, bridge } = fixture({ host: host() });
    expect((await request("agents")).result).toEqual(startable);
    bridge.dispose();
  });

  it("answers that it cannot say when the desktop has no detection", async () => {
    const { request, bridge } = fixture({ host: host() });
    const answered = await request("agents");
    expect(answered.error).toBeNull();
    expect(answered.result).toBeNull();
    bridge.dispose();
  });

  it("starts the terminal of an agent that runs in one, so the phone can send to it", async () => {
    const started: string[] = [];
    const { request, bridge } = fixture({
      host: host(),
      startAgentTerminal: async (sessionId) => {
        started.push(sessionId);
      },
    });
    expect((await create(request, "herdr", "claude")).error).toBeNull();
    expect(started).toEqual(["made"]);
    await create(request, "gjc", "gjc");
    await create(request, "antigravity-acp", "antigravity");
    await create(request, "omp-rpc", "omp");
    expect(started).toEqual(["made"]);
    bridge.dispose();
  });

  it("starts it through the desktop's terminal controller by default, without making the phone wait", async () => {
    const startInBackground = vi.fn(() => new Promise<void>(() => undefined));
    vi.stubGlobal("window", {
      agentControlDesktop: { terminal: { agents: { startInBackground } } },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const { request, bridge } = fixture({ host: host() });
    const answered = await create(request, "herdr", "codex");
    expect(answered.error).toBeNull();
    expect(startInBackground).toHaveBeenCalledWith("made");
    bridge.dispose();
  });

  it("answers with the session as it stands once its start is under way", async () => {
    let starting = false;
    const made = () => sessionRow("made", { runtime: "herdr", agentKind: "claude", ...(starting ? { terminalStartup: "starting" } : {}) });
    const { request, bridge } = fixture({
      host: { listSessions: async () => [made()], createSession: async () => sessionRow("made", { runtime: "herdr" }) },
      startAgentTerminal: async () => {
        starting = true;
      },
    });
    const answered = await create(request, "herdr", "claude");
    expect(answered.result).toMatchObject({ id: "made", runtime: "terminal", terminalStartup: "starting" });
    bridge.dispose();
  });

  it("still answers with the session when its terminal cannot be started", async () => {
    const { request, bridge } = fixture({
      host: host(),
      startAgentTerminal: async () => {
        throw new Error("no terminal here");
      },
    });
    const answered = await create(request, "herdr", "claude");
    expect(answered.error).toBeNull();
    expect(answered.result).toMatchObject({ id: "made", runtime: "terminal" });
    bridge.dispose();
  });
});

describe("remote bridge worker approvals", () => {
  const workerId = "terminal-worker-1";

  async function held(dialect: "claude" | "codex") {
    const approvals = new TerminalApprovals({ workspaceOf: () => "/w", lastRowId: () => undefined, changed: () => undefined });
    const replies: string[] = [];
    await approvals.request(
      workerId,
      { tool_name: "Bash", tool_input: { command: "npm test" }, tool_use_id: "call/1" },
      { reply: (answer) => replies.push(answer), closed: false, onClose: () => undefined },
      dialect,
    );
    const agents = {
      sessionOfTool: (toolId: string) => sessionOfToolId(toolId),
      resolveToolCall: (toolId: string, decision: ToolDecision) => approvals.resolve(toolId, decision),
      hiddenFromRemote: () => false,
      listSessions: async () => [sessionRow(workerId, { agentKind: dialect === "codex" ? "codex" : "claude" })],
    };
    const gjc = {
      watchTranscripts: () => undefined,
      resolveToolCall: vi.fn(async () => undefined),
      onEvent: () => () => undefined,
    };
    return { replies, approvals, gjc, routed: routeTerminalAgents(gjc, agents as never) };
  }

  const behavior = (answer: string) =>
    (JSON.parse(answer) as { hookSpecificOutput: { decision: { behavior: string } } }).hookSpecificOutput.decision.behavior;

  it("tells subscribed devices which worker waits for approval", async () => {
    const send = vi.fn(async () => []);
    const stub = { publicKey: async () => "key", list: async () => [{}], removeDevice: async () => undefined, send };
    const { bridge } = fixture({ push: stub });
    await settle();
    notifyTauriRemoteActivity(workerId, "permission");
    await settle();
    expect(send).toHaveBeenCalledWith({ kind: "permission", sessionId: workerId });
    bridge.dispose();
  });

  for (const dialect of ["claude", "codex"] as const) {
    it(`carries a phone's decision to a ${dialect} terminal worker's hook`, async () => {
      for (const [optionId, expected] of [["allow_once", "allow"], ["reject_once", "deny"]] as const) {
        const worker = await held(dialect);
        const { request, bridge } = fixture({ routed: worker.routed });
        const answered = await request("resolve-tool-call", { toolId: `${workerId}:call_1` }, { decision: { optionId } });
        expect(answered.error).toBeNull();
        expect(behavior(worker.replies[0]!)).toBe(expected);
        expect(worker.gjc.resolveToolCall).not.toHaveBeenCalled();
        bridge.dispose();
      }
    });
  }

  it("marks the answer as a phone's itself and never takes the mark from the request", async () => {
    const resolveToolCall = vi.fn(async () => undefined);
    const { request, bridge } = fixture({
      routed: routeTerminalAgents(
        { watchTranscripts: () => undefined, resolveToolCall: vi.fn(async () => undefined), onEvent: () => () => undefined },
        { sessionOfTool: () => workerId, resolveToolCall, hiddenFromRemote: () => false, listSessions: async () => [sessionRow(workerId)] } as never,
      ),
    });
    await request(
      "resolve-tool-call",
      { toolId: `${workerId}:call_1` },
      { decision: { optionId: "allow_once", origin: "desktop", confirmed: true } },
    );
    expect(resolveToolCall).toHaveBeenCalledWith(`${workerId}:call_1`, { optionId: "allow_once" }, "remote");
    bridge.dispose();
  });

  it("does not let a view-only device answer", async () => {
    const worker = await held("codex");
    const { request, bridge } = fixture({ routed: worker.routed });
    const answered = await request(
      "resolve-tool-call",
      { toolId: `${workerId}:call_1` },
      { decision: { optionId: "allow_once" } },
      "view",
    );
    expect(answered.error).toBe("This device is view-only");
    expect(worker.replies).toEqual([]);
    worker.approvals.release(`${workerId}:call_1`, "ended");
    bridge.dispose();
  });
});

describe("remote bridge folder trust", () => {
  afterEach(() => vi.unstubAllGlobals());

  const sessions = async () => [sessionRow("waiting"), sessionRow("secret")];
  const setup = () => {
    const answerTrust = vi.fn(async (_sessionId: string, _promptId: string, decision: string) =>
      decision === "trust" ? ("trusted" as const) : ("cancelled" as const),
    );
    const writeTerminal = vi.fn(async () => undefined);
    vi.stubGlobal("window", {
      agentControlDesktop: { terminal: { agents: { answerTrust }, write: writeTerminal } },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    });
    const made = fixture({ host: { listSessions: sessions, writeTerminal }, hidden: new Set(["secret"]) });
    return { ...made, answerTrust, writeTerminal };
  };
  const ask = { promptId: "3f6c2c1e-0000-4000-8000-000000000001", decision: "trust", operationId: "op-00000001" };

  it("passes a controlling device's decision to the Mac and returns what happened", async () => {
    const { request, bridge, answerTrust, writeTerminal } = setup();
    const trusted = await request("answer-trust", { sessionId: "waiting" }, ask);
    expect(trusted).toMatchObject({ error: null, result: "trusted" });
    expect(answerTrust).toHaveBeenLastCalledWith("waiting", ask.promptId, "trust");
    const cancelled = await request("answer-trust", { sessionId: "waiting" }, { ...ask, decision: "cancel" });
    expect(cancelled.result).toBe("cancelled");
    expect(writeTerminal).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("refuses a view-only device and a session hidden from remote devices", async () => {
    const { request, bridge, answerTrust } = setup();
    expect((await request("answer-trust", { sessionId: "waiting" }, ask, "view")).error).toBe("This device is view-only");
    expect((await request("answer-trust", { sessionId: "secret" }, ask)).error).toBe(
      "This session is not available on remote devices",
    );
    expect(answerTrust).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("tells the phone to go to the Mac, and keeps the reason on the Mac, when the answer cannot be applied", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { request, bridge, answerTrust } = setup();
    answerTrust.mockRejectedValueOnce(new Error("terminal host unavailable: Connection refused (os error 61) /tmp/host.sock"));
    const answered = await request("answer-trust", { sessionId: "waiting" }, ask);
    expect(answered.error).toBe("Mac에서 답하지 못했습니다. Mac에서 확인해 주세요.");
    expect(warn.mock.calls.flat().join(" ")).toContain("os error 61");
    warn.mockRestore();
    bridge.dispose();
  });

  it.each([
    ["a key instead of a decision", { ...ask, decision: "\r" }],
    ["no decision", { promptId: ask.promptId }],
    ["no card", { decision: "trust" }],
    ["a card id that is not one", { ...ask, promptId: "../x" }],
    ["keys beside the decision", { ...ask, decision: undefined, data: "\x1b[B" }],
  ])("takes nothing but trust or cancel: %s", async (_why, body) => {
    const { request, bridge, answerTrust, writeTerminal } = setup();
    expect((await request("answer-trust", { sessionId: "waiting" }, body)).error).toBe("Trust answer is invalid");
    expect(answerTrust).not.toHaveBeenCalled();
    expect(writeTerminal).not.toHaveBeenCalled();
    bridge.dispose();
  });
});
