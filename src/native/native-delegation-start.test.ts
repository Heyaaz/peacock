import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent, CreateSessionInput, GjcDesktopBridge } from "../../shared/agent-contract";
import { registeredAcpDelegationPort } from "./acp-delegation";
import { startNativeDelegation, type NativeDelegationStartOptions } from "./native-delegation-start";
import type { NativeEvent } from "./native-state";
import { TauriGjcBridge } from "./tauri-gjc-bridge";
import { routeTerminalAgents } from "./terminal-agent-router";
import type { TerminalAgentController } from "./terminal-agent-controller";

const mocks = vi.hoisted(() => ({
  listener: null as ((event: NativeEvent) => void) | null,
  stored: new Map<string, string>(),
  processes: [] as { sent(method: string): Record<string, unknown>[] }[],
  spawns: [] as { sessionId: string; readOnly?: string; kill: () => boolean }[],
  sessions: 0,
  startNativeSession: vi.fn(),
  callNativeRpc: vi.fn(),
}));

vi.mock("./native-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native-bridge")>()),
  startNativeSession: mocks.startNativeSession,
  callNativeRpc: mocks.callNativeRpc,
  stopNativeSession: async () => undefined,
  abortNativeSession: async () => undefined,
  listenNativeEvents: async (handler: (event: NativeEvent) => void) => {
    mocks.listener = handler;
    return () => undefined;
  },
  writeNativeFrame: async () => undefined,
  nativeWorkspace: async () => "/work",
  nativeWorkspaceFiles: async () => ({ files: [] }),
  nativeStoreRead: async (name: string) => mocks.stored.get(name) ?? null,
  nativeStoreWrite: async (name: string, content: string) => {
    mocks.stored.set(name, content);
  },
  nativeTurnSnapshot: async () => ({ kind: "unavailable", reason: "not-git" }),
}));

vi.mock("./tauri-acp-process", () => ({
  acpAvailability: async () => ({ installed: true, binary: "/bin/agy" }),
  spawnTauriAcp: async (sessionId: string, _cwd: string, deps: { readOnly?: string } = {}) => {
    const stdout = new EventEmitter();
    const events = new EventEmitter();
    const writes: Record<string, unknown>[] = [];
    const prompts = new Map<string, unknown>();
    const send = (message: Record<string, unknown>) => stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const receive = (message: Record<string, any>) => {
      writes.push(message);
      const { id, method, params } = message;
      if (method === "initialize") send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      else if (method === "session/new") send({ id, result: { sessionId: `acp-${(mocks.sessions += 1)}`, configOptions: [] } });
      else if (method === "session/prompt") prompts.set(params.sessionId, id);
      else if (method === "session/cancel") {
        const pending = prompts.get(params.sessionId);
        prompts.delete(params.sessionId);
        if (pending !== undefined) send({ id: pending, result: { stopReason: "cancelled" } });
      } else if (id !== undefined && method) send({ id, result: {} });
    };
    const process = {
      pid: 1,
      stdin: {
        write: (chunk: string) => {
          for (const line of chunk.split("\n").filter(Boolean)) receive(JSON.parse(line));
          return true;
        },
        end: () => undefined,
        on: () => undefined,
      },
      stdout,
      stderr: new EventEmitter(),
      on: (event: string, listener: (...args: unknown[]) => void) => events.on(event, listener),
      kill: vi.fn(() => {
        queueMicrotask(() => events.emit("exit", 0, null));
        return true;
      }),
      sent: (method: string) =>
        writes.filter((message) => message.method === method).map((message) => message.params as Record<string, unknown>),
    };
    mocks.processes.push(process);
    mocks.spawns.push({ sessionId, ...(deps.readOnly ? { readOnly: deps.readOnly } : {}), kill: process.kill });
    return process;
  },
}));

beforeEach(() => {
  mocks.listener = null;
  mocks.stored.clear();
  mocks.processes.length = 0;
  mocks.spawns.length = 0;
  mocks.sessions = 0;
  mocks.startNativeSession.mockReset();
  mocks.startNativeSession.mockResolvedValue({ id: "n1", cwd: "/work/app", model: "fake/model" });
  mocks.callNativeRpc.mockReset();
  mocks.callNativeRpc.mockResolvedValue({ success: true, data: {} });
});

function fakeAgents() {
  const listeners = new Set<(event: AgentEvent) => void>();
  return {
    emit: (event: AgentEvent) => {
      for (const listener of listeners) listener(event);
    },
    controller: {
      listSessions: async () => [],
      onEvent: (listener: (event: AgentEvent) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      sessionOfTool: () => undefined,
      watchTranscripts: () => undefined,
    } as unknown as TerminalAgentController,
  };
}

async function setup(overrides: Partial<NativeDelegationStartOptions> = {}, startFails = false) {
  const bridge = new TauriGjcBridge({ confirm: async () => true });
  await bridge.start();
  const agents = fakeAgents();
  const routed = routeTerminalAgents(bridge, agents.controller);
  let request: (payload: unknown) => void = () => undefined;
  const invokeNative = vi.fn(async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    if (command === "delegate_start" && startFails) throw new Error("no socket");
    if (command === "delegate_issue")
      return { command: "/app/themis", args: ["--delegate-mcp"], env: { THEMIS_DELEGATE_TOKEN_FILE: String(args?.sessionId) } };
    return undefined;
  });
  const stop = await startNativeDelegation({
    bridge,
    routed,
    findAgent: async (kind) => ({ id: kind, name: kind, installed: true }),
    host: { invokeNative },
    coordinator: { deleteStore: async () => undefined },
    channel: {
      invokeNative,
      listenRequests: async (handler) => {
        request = handler;
        return () => undefined;
      },
    },
    ...overrides,
  });
  const replies = () => invokeNative.mock.calls.filter(([command]) => command === "delegate_reply").map(([, args]) => args);
  const ask = async (sessionId: string, tool: string, args: unknown, requestId: string) => {
    const before = replies().length;
    request({ channel: before, sessionId, requestId, tool, args });
    await vi.waitFor(() => expect(replies().length).toBeGreaterThan(before));
    return (replies().at(-1) as { response: any }).response;
  };
  const board = () => (routed as unknown as GjcDesktopBridge).delegations!;
  return { bridge, routed, agents, invokeNative, stop, ask, board };
}

const chat: CreateSessionInput = {
  runtime: "antigravity-acp",
  agentKind: "antigravity",
  workspace: "/work/app",
  isolation: "workspace",
  orchestrator: true,
};
const sent = (method: string) => mocks.processes.flatMap((process) => process.sent(method));

describe("delegation assembly", () => {
  it("gives the orchestrator its tools and shows the board through the routed bridge", async () => {
    const made = await setup();
    const conductor = await made.routed.createSession(chat);
    await made.routed.refreshSessionContext(conductor.id);
    expect(sent("session/new")[0]!.mcpServers).toEqual([
      {
        name: "themis",
        command: "/app/themis",
        args: ["--delegate-mcp"],
        env: [{ name: "THEMIS_DELEGATE_TOKEN_FILE", value: conductor.id }],
      },
    ]);
    expect(made.board().list()).toEqual([]);
    expect(made.board().autoWake(conductor.id)).toBe(true);
    const seen: number[] = [];
    made.board().onChanged((records) => seen.push(records.length));
    await made.ask(conductor.id, "delegate", { agent: "antigravity", task: "look", access: "read" }, "r1");
    await vi.waitFor(() => expect(sent("session/prompt")).toHaveLength(1));
    expect(made.board().list()).toMatchObject([{ conductorSessionId: conductor.id, agent: "antigravity" }]);
    expect(seen.length).toBeGreaterThan(0);
    made.stop!();
    expect(registeredAcpDelegationPort()).toBeUndefined();
    expect(made.bridge.delegations).toBeUndefined();
  });

  it("opens an agy read worker in its own sandboxed process and can end it through the routed bridge", async () => {
    const made = await setup();
    const conductor = await made.routed.createSession(chat);
    await made.routed.refreshSessionContext(conductor.id);
    await made.ask(conductor.id, "delegate", { agent: "antigravity", task: "look", access: "read" }, "r1");
    await vi.waitFor(() => expect(sent("session/prompt")).toHaveLength(1));
    const worker = made.board().list()[0]!.sessionId!;
    expect(mocks.spawns.map((spawn) => [spawn.sessionId, spawn.readOnly])).toEqual([
      [conductor.id, undefined],
      [worker, "/work/app"],
    ]);
    const stopProcess = (made.routed as unknown as { stopSessionProcess(sessionId: string): Promise<boolean> })
      .stopSessionProcess;
    await expect(stopProcess(conductor.id)).resolves.toBe(false);
    await expect(stopProcess(worker)).resolves.toBe(true);
    expect(mocks.spawns[1]!.kill).toHaveBeenCalled();
    expect(mocks.spawns[0]!.kill).not.toHaveBeenCalled();
    made.stop!();
  });

  it("lets the user cancel a worker from the board", async () => {
    const made = await setup();
    const conductor = await made.routed.createSession(chat);
    await made.routed.refreshSessionContext(conductor.id);
    await made.ask(conductor.id, "delegate", { agent: "antigravity", task: "look", access: "read" }, "r1");
    await vi.waitFor(() => expect(sent("session/prompt")).toHaveLength(1));
    await made.board().cancelWorker!(made.board().list()[0]!.id);
    expect(sent("session/cancel")).toEqual([{ sessionId: "acp-2" }]);
    expect(made.board().list()).toMatchObject([{ state: "cancelled", userCancelled: true }]);
    made.stop!();
  });

  it("revokes the token, stops and reclaims read workers when the orchestrator session is deleted", async () => {
    const made = await setup();
    const conductor = await made.routed.createSession(chat);
    await made.routed.refreshSessionContext(conductor.id);
    await made.ask(conductor.id, "delegate", { agent: "antigravity", task: "look", access: "read" }, "r1");
    await vi.waitFor(() => expect(sent("session/prompt")).toHaveLength(1));

    await made.routed.deleteSession(conductor.id);

    await vi.waitFor(() => expect(made.invokeNative).toHaveBeenCalledWith("delegate_revoke", { sessionId: conductor.id }));
    await vi.waitFor(() => expect(made.board().list()).toEqual([]));
    expect(sent("session/cancel")).toEqual([{ sessionId: "acp-2" }]);
    await vi.waitFor(async () => expect((await made.routed.listSessions()).map((session) => session.id)).toEqual([]));
    made.stop!();
  });

  it("revokes the token when a terminal session is deleted", async () => {
    const made = await setup();
    made.agents.emit({ type: "session.deleted", sessionId: "terminal-1" });
    await vi.waitFor(() => expect(made.invokeNative).toHaveBeenCalledWith("delegate_revoke", { sessionId: "terminal-1" }));
    made.stop!();
  });

  it("completes an omp worker from its prompt result with the user's own launch options", async () => {
    const made = await setup();
    const conductor = await made.routed.createSession(chat);
    await made.ask(conductor.id, "delegate", { agent: "omp", task: "look", access: "read" }, "r1");
    await vi.waitFor(() => expect(mocks.callNativeRpc).toHaveBeenCalledWith("n1", expect.objectContaining({ type: "prompt" }), expect.any(Number)));
    expect(mocks.startNativeSession.mock.calls[0]![3]).toBeUndefined();
    const frame = (value: Record<string, unknown>) => mocks.listener!({ kind: "frame", sessionId: "n1", frame: value });
    const assistant = { role: "assistant", content: [{ type: "text", text: "found it" }] };
    frame({ type: "agent_start" });
    frame({ type: "message_start", messageId: "u1", message: { role: "user", content: [{ type: "text", text: "look" }] } });
    frame({ type: "message_start", messageId: "a1", message: assistant });
    frame({ type: "message_end", messageId: "a1", message: assistant });
    frame({ type: "agent_end" });
    frame({ type: "prompt_result", id: "g1", agentInvoked: true, status: "completed" });
    await vi.waitFor(() => expect(made.board().list()[0]).toMatchObject({ state: "completed", answer: "found it" }), {
      timeout: 15_000,
    });
    made.stop!();
  }, 20_000);

  it("leaves the app as it was when the channel cannot be started", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const made = await setup({}, true);
    expect(made.stop).toBeUndefined();
    expect(made.bridge.delegations).toBeUndefined();
    expect(registeredAcpDelegationPort()).toBeUndefined();
    const session = await made.routed.createSession(chat);
    await made.routed.refreshSessionContext(session.id);
    expect(sent("session/new")[0]!.mcpServers).toEqual([]);
    vi.restoreAllMocks();
  });

  it("assembles the terminal adapter with the host's reading of the composer", async () => {
    const read = () => "draft" as const;
    let given: unknown;
    const made = await setup({
      host: { invokeNative: async () => undefined, composerInput: read },
      terminal: (shared) => {
        given = shared.composerInput;
        return {
          owns: () => false,
          available: async () => ({ available: true }),
          createSession: async () => ({ sessionId: "t1" }),
          interrupt: async () => true,
          terminate: async () => undefined,
          inspect: async () => ({ activity: "missing" }),
          interrupted: () => false,
          inputState: async () => "unknown",
          wake: async () => "deferred",
          onSignal: () => () => undefined,
        };
      },
    });
    expect(made.stop).toBeDefined();
    expect(given).toBe(read);
    made.stop!();
  });

  it("starts without the terminal adapter when it cannot be made", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const made = await setup({
      terminal: () => {
        throw new Error("broken");
      },
    });
    expect(made.stop).toBeDefined();
    made.stop!();
    vi.restoreAllMocks();
  });
});
