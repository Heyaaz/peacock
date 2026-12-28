import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateSessionInput, MessageInput, TranscriptItem } from "../../shared/agent-contract";
import { delegationPermission } from "../../shared/delegation";
import type { NativeCommandRulesStore } from "./command-rules-store";
import type { DelegationSessionRequest, DelegationSignal } from "./native-delegation";
import type { NativeEvent } from "./native-state";
import { createOmpDelegationAdapter } from "./omp-delegation";
import { TauriGjcBridge, type TauriGjcBridgeOptions } from "./tauri-gjc-bridge";

const mocks = vi.hoisted(() => ({
  listener: null as ((event: NativeEvent) => void) | null,
  stored: new Map<string, string>(),
  startNativeSession: vi.fn(),
  abortNativeSession: vi.fn(),
  stopNativeSession: vi.fn(),
  respondNativeExtension: vi.fn(),
  callNativeRpc: vi.fn(),
}));

vi.mock("./native-bridge", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native-bridge")>()),
  startNativeSession: mocks.startNativeSession,
  abortNativeSession: mocks.abortNativeSession,
  stopNativeSession: mocks.stopNativeSession,
  respondNativeExtension: mocks.respondNativeExtension,
  callNativeRpc: mocks.callNativeRpc,
  listenNativeEvents: async (handler: (event: NativeEvent) => void) => {
    mocks.listener = handler;
    return () => undefined;
  },
  writeNativeFrame: async () => undefined,
  nativeWorkspace: async () => "/work",
  nativeStoreRead: async (name: string) => mocks.stored.get(name) ?? null,
  nativeStoreWrite: async (name: string, content: string) => {
    mocks.stored.set(name, content);
  },
  nativeTurnSnapshot: async () => ({ kind: "unavailable", reason: "not-git" }),
}));

const rules = {
  rulesForWorkspace: async () => [{ tool: "bash", prefix: "npm", decision: "allow", createdAt: "2026-12-28T00:00:00Z" }],
} as unknown as NativeCommandRulesStore;

const input = (text: string): MessageInput => ({ text, images: [], files: [] });
const settle = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};
const frame = (value: Record<string, unknown>, sessionId = "n1") =>
  mocks.listener?.({ kind: "frame", sessionId, frame: value });
const exit = (code: number | null, sessionId = "n1") => mocks.listener?.({ kind: "exited", sessionId, code });

async function setup(options: TauriGjcBridgeOptions = {}) {
  const bridge = new TauriGjcBridge({ confirm: async () => true, commandRules: rules, ...options });
  await bridge.start();
  const adapter = createOmpDelegationAdapter({ bridge, stopTimeoutMs: 30 });
  const signals: DelegationSignal[] = [];
  adapter.onSignal((signal) => signals.push(signal));
  return { bridge, adapter, signals };
}

const request = (access: "read" | "write", extra: Partial<DelegationSessionRequest> = {}): DelegationSessionRequest => ({
  delegationId: "dlg-1",
  conductorSessionId: "boss",
  agent: "omp",
  access,
  title: "worker",
  workspace: "/work",
  permission: delegationPermission("omp", access)!,
  ...extra,
});

const startedWith = () => mocks.startNativeSession.mock.calls.map((call) => call[3]);
const storedSessions = () => JSON.parse(mocks.stored.get("sessions.json") ?? "[]") as Record<string, unknown>[];

async function askToRun(bridge: TauriGjcBridge, command: string) {
  await bridge.sendMessage("n1", input("run"));
  frame({ type: "agent_start" });
  frame({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command } });
  frame({
    type: "extension_ui_request",
    id: "req-1",
    method: "select",
    title: `Allow tool: bash\nCommand: ${command}`,
    options: ["Approve Once", "Deny"],
  });
  await settle();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listener = null;
  mocks.stored.clear();
  mocks.startNativeSession.mockResolvedValue({ id: "n1", cwd: "/work", model: "fake/model" });
  mocks.abortNativeSession.mockResolvedValue(undefined);
  mocks.stopNativeSession.mockImplementation(async (sessionId: string) => {
    queueMicrotask(() => exit(null, sessionId));
  });
  mocks.respondNativeExtension.mockResolvedValue(undefined);
  mocks.callNativeRpc.mockResolvedValue({ success: true, data: {} });
});

describe("omp delegation adapter", () => {
  it.each([
    ["read", "always-ask"],
    ["write", "yolo"],
  ] as const)("starts a %s worker with approval %s, also after its process is restarted", async (access, mode) => {
    const made = await setup();
    await expect(made.adapter.createSession(request(access, { launch: { model: "fake/other", permissionMode: "yolo" } }))).resolves.toEqual({ sessionId: "n1" });
    expect(startedWith()).toEqual([{ permissionMode: mode, model: "fake/other" }]);
    expect(storedSessions()).toEqual([expect.objectContaining({ id: "n1", delegationAccess: access })]);
    made.bridge.dispose();

    const again = await setup();
    await again.bridge.sendMessage("n1", input("more"));
    expect(startedWith().at(-1)).toEqual({ permissionMode: mode, model: "fake/other" });
  });

  it("does not let the caller widen a worker's approval mode", async () => {
    const made = await setup();
    await made.bridge.createSession({
      runtime: "omp-rpc",
      agentKind: "omp",
      workspace: "/work",
      isolation: "workspace",
      launch: { permissionMode: "yolo" },
      delegation: { access: "read" },
    } as CreateSessionInput);
    expect(startedWith()).toEqual([{ permissionMode: "always-ask" }]);
  });

  it("records the worktree it was given and refuses one that is not its workspace", async () => {
    const made = await setup();
    const worktree = { path: "/work", branch: "b", sourceWorkspace: "/repo", managed: true as const };
    await made.adapter.createSession(request("write", { worktree }));
    expect((await made.bridge.listSessions())[0]!.worktree).toEqual(worktree);
    await expect(
      made.adapter.createSession(request("write", { worktree: { ...worktree, path: "/elsewhere" } })),
    ).rejects.toThrow("worktree");
    expect(mocks.startNativeSession).toHaveBeenCalledTimes(1);
  });

  it("asks the user instead of applying an allow rule for a read worker, also after a restart", async () => {
    const made = await setup();
    await made.adapter.createSession(request("read"));
    await askToRun(made.bridge, "npm test");
    expect(mocks.respondNativeExtension).not.toHaveBeenCalled();
    expect((await made.bridge.listSessions())[0]!.status).toBe("waiting");
    made.bridge.dispose();

    const again = await setup();
    await askToRun(again.bridge, "npm test");
    expect(mocks.respondNativeExtension).not.toHaveBeenCalled();
  });

  it("applies the allow rule for a write worker", async () => {
    const made = await setup();
    await made.adapter.createSession(request("write"));
    await askToRun(made.bridge, "npm test");
    expect(mocks.respondNativeExtension).toHaveBeenCalledWith("n1", "req-1", { kind: "value", value: "Approve Once" });
  });

  it("takes an omp session as an orchestrator request without marking it", async () => {
    const made = await setup();
    const session = await made.bridge.createSession({
      runtime: "omp-rpc",
      agentKind: "omp",
      workspace: "/work",
      isolation: "workspace",
      orchestrator: true,
    } as CreateSessionInput);
    expect(session.orchestrator).toBeUndefined();
  });

  it.each([
    [{ status: "completed", agentInvoked: true }, { type: "turn", outcome: "completed" }],
    [{ status: "aborted", agentInvoked: true }, { type: "turn", outcome: "cancelled" }],
    [{ status: "error", agentInvoked: true, error: { message: "quota" } }, { type: "turn", outcome: "failed", detail: "quota" }],
    [{ status: "error", agentInvoked: false, error: { message: "refused" } }, { type: "turn", outcome: "failed", detail: "refused" }],
    [{ status: "error", agentInvoked: true, error: { message: "cap", code: "cost_cap" } }, { type: "turn", outcome: "limit" }],
  ])("reports the prompt result %o", async (result, signal) => {
    const made = await setup();
    await made.adapter.createSession(request("read"));
    await made.bridge.sendMessage("n1", input("go"));
    frame({ type: "prompt_result", id: "g1", ...result });
    expect(made.signals).toEqual([{ sessionId: "n1", ...signal }]);
  });

  it("hands over the answer with the turn's end only when it is whole", async () => {
    const say = (id: string, role: "user" | "assistant", text: string) => {
      const message = { role, content: [{ type: "text", text }] };
      frame({ type: "message_start", messageId: id, message });
      frame({ type: "message_end", messageId: id, message });
    };
    const made = await setup();
    await made.adapter.createSession(request("read"));
    await made.bridge.sendMessage("n1", input("go"));
    say("u1", "user", "go");
    say("a1", "assistant", "다 했습니다");
    frame({ type: "prompt_result", id: "g1", status: "completed", agentInvoked: true });
    expect(made.signals).toEqual([{ type: "turn", sessionId: "n1", outcome: "completed", answer: "다 했습니다" }]);
    await made.bridge.sendMessage("n1", input("more"));
    say("u2", "user", "more");
    say("a2", "assistant", "또 했습니다");
    frame({ type: "prompt_result", id: "g2", status: "completed", agentInvoked: true });
    expect(made.signals.at(-1)).toEqual({ type: "turn", sessionId: "n1", outcome: "completed" });
  });

  it("says nothing for a command that never reached the agent", async () => {
    const made = await setup();
    await made.adapter.createSession(request("read"));
    frame({ type: "prompt_result", id: "g1", status: "completed", agentInvoked: false });
    expect(made.signals).toEqual([]);
  });

  it("reports a process that ends mid-turn, and not one that ends while idle", async () => {
    const made = await setup();
    await made.adapter.createSession(request("read"));
    exit(0);
    expect(made.signals).toEqual([]);
    await made.bridge.sendMessage("n1", input("go"));
    exit(3);
    expect(made.signals).toEqual([{ type: "exited", sessionId: "n1", exitCode: 3 }]);
  });

  it("interrupts only a running turn and waits for its result", async () => {
    const made = await setup();
    await made.adapter.createSession(request("read"));
    await expect(made.adapter.interrupt("n1")).resolves.toBe(true);
    expect(mocks.abortNativeSession).not.toHaveBeenCalled();
    await made.bridge.sendMessage("n1", input("go"));
    await expect(made.adapter.inspect("n1", (await made.bridge.listSessions())[0])).resolves.toEqual({ activity: "working" });
    await expect(made.adapter.interrupt("n1")).resolves.toBe(false);
    expect(mocks.abortNativeSession).toHaveBeenCalledWith("n1");
    frame({ type: "prompt_result", id: "g1", status: "aborted", agentInvoked: true });
    await expect(made.adapter.interrupt("n1")).resolves.toBe(true);
    expect(made.adapter.interrupted("n1")).toBe(true);
  });

  it("recovers a completed turn from the transcript after a restart", async () => {
    const made = await setup();
    await made.adapter.createSession(request("read"));
    const session = (await made.bridge.listSessions())[0];
    const read = vi.spyOn(made.bridge, "getTranscript").mockResolvedValue([
      { kind: "message", role: "user", content: "task" },
      { kind: "message", role: "assistant", content: "done" },
    ] as TranscriptItem[]);

    await expect(made.adapter.inspect("n1", session)).resolves.toEqual({ activity: "idle", turnCompleted: true });
    expect(read).toHaveBeenCalledTimes(1);

    read.mockResolvedValue([]);
    await expect(made.adapter.inspect("n1", session)).resolves.toEqual({ activity: "idle" });
  });

  it("ends the worker's own process and keeps the session", async () => {
    const made = await setup();
    await made.adapter.createSession(request("write"));
    await made.bridge.sendMessage("n1", input("go"));
    await expect(made.adapter.terminate("n1")).resolves.toBeUndefined();
    expect(mocks.stopNativeSession).toHaveBeenCalledWith("n1");
    expect((await made.bridge.listSessions())[0]).toMatchObject({ id: "n1", status: "idle" });
    expect(made.signals).toEqual([]);
    await expect(made.adapter.terminate("n1")).resolves.toBeUndefined();
    expect(mocks.stopNativeSession).toHaveBeenCalledTimes(1);
  });

  it("does not claim a stop when the process does not end", async () => {
    const made = await setup();
    await made.adapter.createSession(request("write"));
    await made.bridge.sendMessage("n1", input("go"));
    mocks.stopNativeSession.mockResolvedValue(undefined);
    await expect(made.adapter.terminate("n1")).rejects.toThrow("중단을 확인하지 못했습니다");
  });

  it("owns only omp sessions and never wakes one", async () => {
    const made = await setup();
    await made.adapter.createSession(request("read"));
    expect(made.adapter.owns("n1")).toBe(true);
    expect(made.adapter.owns("terminal-1")).toBe(false);
    await expect(made.adapter.inputState("n1")).resolves.toBe("unknown");
    await expect(made.adapter.wake("n1", "x")).resolves.toBe("deferred");
  });
});
