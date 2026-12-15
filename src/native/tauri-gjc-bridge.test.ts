import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentControlPreferences,
  AgentEvent,
  CreateSessionInput,
  MessageInput,
} from "../../shared/agent-contract";
import { TODO_REMINDER_MESSAGE } from "../../shared/todo-reminder";
import type { NativeEvent } from "./native-state";
import { createNativeCommandRulesStore } from "./command-rules-store";
import { TauriGjcBridge, type TauriGjcBridgeOptions } from "./tauri-gjc-bridge";

const mocks = vi.hoisted(() => ({
  listener: null as ((event: NativeEvent) => void) | null,
  startNativeSession: vi.fn(),
  abortNativeSession: vi.fn(),
  stopNativeSession: vi.fn(),
  respondNativeExtension: vi.fn(),
  listenNativeEvents: vi.fn(),
  nativeWorkspace: vi.fn(),
  callNativeRpc: vi.fn(),
  writeNativeFrame: vi.fn(),
  nativeStoreRead: vi.fn(),
  nativeStoreWrite: vi.fn(),
  nativeGitStatus: vi.fn(),
  nativeGitDiff: vi.fn(),
  nativeGitStage: vi.fn(),
  nativeGitUnstage: vi.fn(),
  nativeGitCommit: vi.fn(),
  nativeGitPush: vi.fn(),
  nativeOmpConfig: vi.fn(),
  nativePreviewFile: vi.fn(),
  nativePrFind: vi.fn(),
  nativePrCreate: vi.fn(),
  nativeResolveWorkspaceFile: vi.fn(),
  nativeWorkspaceFiles: vi.fn(),
}));

vi.mock("./native-bridge", () => ({
  startNativeSession: mocks.startNativeSession,
  abortNativeSession: mocks.abortNativeSession,
  stopNativeSession: mocks.stopNativeSession,
  respondNativeExtension: mocks.respondNativeExtension,
  listenNativeEvents: mocks.listenNativeEvents,
  nativeWorkspace: mocks.nativeWorkspace,
  callNativeRpc: mocks.callNativeRpc,
  writeNativeFrame: mocks.writeNativeFrame,
  nativeStoreRead: mocks.nativeStoreRead,
  nativeStoreWrite: mocks.nativeStoreWrite,
  nativeGitStatus: mocks.nativeGitStatus,
  nativeGitDiff: mocks.nativeGitDiff,
  nativeGitStage: mocks.nativeGitStage,
  nativeGitUnstage: mocks.nativeGitUnstage,
  nativeGitCommit: mocks.nativeGitCommit,
  nativeGitPush: mocks.nativeGitPush,
  nativeOmpConfig: mocks.nativeOmpConfig,
  nativePreviewFile: mocks.nativePreviewFile,
  nativePrFind: mocks.nativePrFind,
  nativePrCreate: mocks.nativePrCreate,
  nativeResolveWorkspaceFile: mocks.nativeResolveWorkspaceFile,
  nativeWorkspaceFiles: mocks.nativeWorkspaceFiles,
  parseNativeError: (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
}));

const input = (text: string): MessageInput => ({ text, images: [], files: [] });

const settle = async (rounds = 8): Promise<void> => {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
};

const preferencesWith = (omp: { todoReminder?: boolean; promptSuggestions?: boolean }) =>
  Promise.resolve({ agents: { omp } } as unknown as AgentControlPreferences);

async function setup(options?: TauriGjcBridgeOptions) {
  const bridge = new TauriGjcBridge(options);
  await bridge.start();
  const events: AgentEvent[] = [];
  bridge.onEvent((event) => events.push(event));
  return { bridge, events };
}

function frame(sessionId: string, value: Record<string, unknown>) {
  mocks.listener?.({ kind: "frame", sessionId, frame: value });
}

function nativeEvent(value: NativeEvent) {
  mocks.listener?.(value);
}

const createSession = (bridge: TauriGjcBridge) =>
  bridge.createSession({ title: "s", workspace: "/work", runtime: "gjc" } as CreateSessionInput);

const jobPrompts = () =>
  mocks.writeNativeFrame.mock.calls.filter(
    ([, value]) => value?.type === "prompt" && value?.message === "/jobs",
  ).length;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.listener = null;
  mocks.startNativeSession.mockResolvedValue({
    id: "n1",
    cwd: "/work",
    model: "fake/model",
  });
  mocks.abortNativeSession.mockResolvedValue(undefined);
  mocks.stopNativeSession.mockResolvedValue(undefined);
  mocks.respondNativeExtension.mockResolvedValue(undefined);
  mocks.nativeWorkspace.mockResolvedValue("/work");
  mocks.callNativeRpc.mockResolvedValue({ success: true, data: {} });
  mocks.writeNativeFrame.mockResolvedValue(undefined);
  mocks.nativeStoreRead.mockResolvedValue(null);
  mocks.nativeStoreWrite.mockResolvedValue(undefined);
  mocks.listenNativeEvents.mockImplementation(
    async (handler: (event: NativeEvent) => void) => {
      mocks.listener = handler;
      return () => undefined;
    },
  );
});

describe("TauriGjcBridge", () => {
  it("creates sessions, sends prompts, and maps OMP frames into transcript events", async () => {
    const { bridge, events } = await setup();
    const session = await bridge.createSession({
      title: "새 세션",
      workspace: "/work",
      agentKind: "gjc",
      runtime: "gjc",
    } as CreateSessionInput);
    expect(session).toMatchObject({
      id: "n1",
      title: "새 세션",
      workspace: "/work",
      runtime: "omp-rpc",
      status: "idle",
    });

    await bridge.sendMessage("n1", input("hello"));
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "prompt", message: "hello" },
      expect.any(Number),
    );

    frame("n1", { type: "agent_start" });
    frame("n1", {
      type: "message_start",
      messageId: "u1",
      message: { role: "user", content: [{ type: "text", text: "hello" }] },
    });
    const assistant = { role: "assistant", content: [] };
    frame("n1", { type: "message_start", messageId: "a1", message: assistant });
    frame("n1", {
      type: "message_update",
      messageId: "a1",
      message: assistant,
      assistantMessageEvent: { type: "text_start", contentIndex: 0 },
    });
    frame("n1", {
      type: "message_update",
      messageId: "a1",
      message: assistant,
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "OK" },
    });
    frame("n1", {
      type: "message_update",
      messageId: "a1",
      message: assistant,
      assistantMessageEvent: { type: "text_end", contentIndex: 0, content: "OK" },
    });
    frame("n1", {
      type: "message_end",
      messageId: "a1",
      message: { role: "assistant", content: [{ type: "text", text: "OK" }] },
    });
    frame("n1", { type: "agent_end" });
    frame("n1", {
      type: "prompt_result",
      id: "g1",
      agentInvoked: true,
      status: "completed",
    });

    const items = await bridge.getTranscript("n1");
    expect(items.map((item) => [item.kind, item.kind === "message" ? item.content : ""])).toEqual([
      ["message", "hello"],
      ["message", "OK"],
    ]);
    expect(events.some((event) => event.type === "message.delta" && event.delta === "OK")).toBe(true);
    expect(events).toContainEqual({
      type: "session.activity",
      sessionId: "n1",
      title: "새 세션",
      unread: true,
      category: "completed",
    });
    const sessions = await bridge.listSessions();
    expect(sessions[0]).toMatchObject({ status: "idle" });
  });

  it("reports live turn activity and clears it when the turn ends", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    await bridge.sendMessage("n1", input("hello"));
    frame("n1", { type: "agent_start" });
    expect((await bridge.listSessions())[0]?.liveStatus?.activity).toBeUndefined();
    const assistant = { role: "assistant", content: [] };
    frame("n1", { type: "message_start", messageId: "a1", message: assistant });
    frame("n1", {
      type: "message_update",
      messageId: "a1",
      message: assistant,
      assistantMessageEvent: { type: "text_start", contentIndex: 0 },
    });
    expect((await bridge.listSessions())[0]?.liveStatus?.activity).toBe("답을 쓰는 중");
    frame("n1", {
      type: "tool_execution_start",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "printf ok" },
    });
    expect((await bridge.listSessions())[0]?.liveStatus?.activity).toContain("bash");
    frame("n1", { type: "prompt_result", id: "g1", agentInvoked: true, status: "completed" });
    const session = (await bridge.listSessions())[0];
    expect(session?.status).toBe("idle");
    expect(session?.liveStatus?.activity).toBeUndefined();
  });

  it("adds an away recap after an idle completed turn and removes it on the next send", async () => {
    vi.useFakeTimers();
    try {
      mocks.callNativeRpc.mockImplementation(
        async (_sessionId: string, request: { type?: string }) =>
          request.type === "btw"
            ? { success: true, data: { record: { id: "recap-1", status: "complete", answer: "- recap" } } }
            : { success: true, data: {} },
      );
      const { bridge } = await setup({ recapIdleMs: 1000 });
      await createSession(bridge);
      await bridge.sendMessage("n1", input("hello"));
      frame("n1", { type: "agent_start" });
      frame("n1", { type: "prompt_result", id: "g1", agentInvoked: true, status: "completed" });
      await vi.advanceTimersByTimeAsync(1000);
      await settle();
      const items = await bridge.getTranscript("n1");
      expect(items).toContainEqual(
        expect.objectContaining({ kind: "notice", hideTitle: true, content: "- recap" }),
      );
      await bridge.sendMessage("n1", input("again"));
      expect((await bridge.getTranscript("n1")).some((item) => item.kind === "notice")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends direct steer and follow_up RPCs while a turn is running", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    await bridge.sendMessage("n1", input("hello"));
    frame("n1", { type: "agent_start" });
    await bridge.steerSession("n1", input("change"));
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "steer", message: "change" },
      expect.any(Number),
    );
    await bridge.queueFollowUp("n1", input("later"));
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "follow_up", message: "later" },
      expect.any(Number),
    );
    expect(await bridge.sendMessage("n1", input("/steer now"))).toBe("steer");
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "steer", message: "now" },
      expect.any(Number),
    );
    expect(await bridge.sendMessage("n1", input("/queue next"))).toBe("prompt");
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "follow_up", message: "next" },
      expect.any(Number),
    );
    await bridge.sendMessage("n1", input("again"));
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "prompt", message: "again", streamingBehavior: "followUp" },
      expect.any(Number),
    );
  });

  it("accepts idle prompts normally and follows up when omp rejects a raced prompt", async () => {
    mocks.callNativeRpc.mockImplementation(async (_id: string, value: Record<string, unknown>) => {
      if (value.type === "prompt" && value.message === "race")
        return { success: false, error: { message: "Agent is already processing" } };
      if (value.type === "prompt" && value.message === "ignored")
        return { success: true, data: { agentInvoked: false } };
      return { success: true, data: {} };
    });
    const { bridge } = await setup();
    await createSession(bridge);
    expect(await bridge.sendMessage("n1", input("/steer idle"))).toBe("prompt");
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "prompt", message: "idle" },
      expect.any(Number),
    );
    expect((await bridge.listSessions())[0]?.status).toBe("running");

    frame("n1", { type: "prompt_result", status: "completed", agentInvoked: true });
    await settle();
    expect((await bridge.listSessions())[0]?.status).toBe("idle");

    expect(await bridge.sendMessage("n1", input("race"))).toBe("prompt");
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "follow_up", message: "race" },
      expect.any(Number),
    );
    expect((await bridge.listSessions())[0]?.status).toBe("running");

    frame("n1", { type: "prompt_result", status: "completed", agentInvoked: true });
    await settle();
    expect(await bridge.sendMessage("n1", input("ignored"))).toBe("prompt");
    expect((await bridge.listSessions())[0]?.status).toBe("idle");
  });

  it("pairs tool approval requests, records session allowances, and clears them on exit", async () => {
    const { bridge, events } = await setup();
    await createSession(bridge);
    await bridge.sendMessage("n1", input("run"));
    frame("n1", { type: "agent_start" });
    frame("n1", {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "echo hi" },
    });
    frame("n1", {
      type: "extension_ui_request",
      id: "req-1",
      method: "select",
      title: "Allow tool: bash\nCommand: echo hi",
      options: ["Approve Once", "Approve echo for this session", "Deny"],
    });
    await settle();

    const pending = (await bridge.getTranscript("n1")).find((item) => item.kind === "tool");
    expect(pending).toMatchObject({
      id: "n1:call-1",
      status: "approval-required",
      permissionOptions: [
        { optionId: "allow_once", kind: "allow_once" },
        { optionId: "allow_session", kind: "allow_session" },
        { optionId: "reject_once", kind: "reject_once" },
      ],
    });
    expect((await bridge.listSessions())[0]?.status).toBe("waiting");

    await bridge.resolveToolCall("n1:call-1", { optionId: "allow_session" });
    expect(mocks.respondNativeExtension).toHaveBeenCalledWith("n1", "req-1", {
      kind: "value",
      value: "Approve echo for this session",
    });
    expect(await bridge.getTranscript("n1")).toEqual([
      expect.objectContaining({ id: "n1:call-1", status: "approved" }),
    ]);
    expect((await bridge.listSessions())[0]).toMatchObject({
      status: "running",
      sessionAllowances: [{ id: "tool:bash", scope: "tool", tool: "bash" }],
    });
    expect(events.some((event) => event.type === "tool.updated" && event.tool.status === "approved")).toBe(true);

    nativeEvent({ kind: "exited", sessionId: "n1", code: 0 });
    expect((await bridge.listSessions())[0]).toMatchObject({
      status: "failed",
      sessionAllowances: undefined,
    });
  });

  it("sends a rejection comment as a steer after answering the extension request", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    await bridge.sendMessage("n1", input("run"));
    frame("n1", { type: "agent_start" });
    frame("n1", {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "echo hi" },
    });
    frame("n1", {
      type: "extension_ui_request",
      id: "req-1",
      method: "select",
      title: "Allow tool: bash\nCommand: echo hi",
      options: ["Approve Once", "Deny"],
    });
    await settle();
    await bridge.resolveToolCall("n1:call-1", {
      optionId: "reject_once",
      comment: "fix it",
    });
    expect(mocks.respondNativeExtension).toHaveBeenCalledWith("n1", "req-1", {
      kind: "value",
      value: "Deny",
    });
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "steer", message: "[bash 거절 사유] fix it" },
      expect.any(Number),
    );
  });

  it("rejects resolving a rule failure after answering the extension request", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    await bridge.sendMessage("n1", input("run"));
    frame("n1", { type: "agent_start" });
    frame("n1", {
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "echo hi" },
    });
    frame("n1", {
      type: "extension_ui_request",
      id: "req-1",
      method: "select",
      title: "Allow tool: bash\nCommand: echo hi",
      options: ["Approve Once", "Deny"],
    });
    await settle();
    await expect(
      bridge.resolveToolCall("n1:call-1", { optionId: "allow_once", rule: { prefix: "" } }),
    ).rejects.toThrow("Command rule prefix is invalid");
    expect(mocks.respondNativeExtension).toHaveBeenCalledWith("n1", "req-1", {
      kind: "value",
      value: "Approve Once",
    });
  });

  it("shows select and confirm questions and answers the pending OMP request", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    frame("n1", {
      type: "extension_ui_request",
      id: "q1",
      method: "select",
      title: "Pick one",
      options: ["A", "B"],
    });
    const [question] = await bridge.listPendingQuestions("n1");
    expect(question).toMatchObject({ question: "Pick one", answerable: true });
    await bridge.answerQuestion("n1", question!.id, { selected: ["B"] });
    expect(mocks.respondNativeExtension).toHaveBeenCalledWith("n1", "q1", {
      kind: "value",
      value: "B",
    });
    expect(await bridge.listPendingQuestions("n1")).toEqual([]);

    frame("n1", {
      type: "extension_ui_request",
      id: "q2",
      method: "confirm",
      title: "Proceed?",
      message: "Continue now",
    });
    const [confirm] = await bridge.listPendingQuestions("n1");
    expect(confirm?.options.map((option) => option.label)).toEqual(["예", "아니요"]);
    await bridge.answerQuestion("n1", confirm!.id, { selected: ["예"] });
    expect(mocks.respondNativeExtension).toHaveBeenLastCalledWith("n1", "q2", {
      kind: "confirmed",
      confirmed: true,
    });
  });

  it("stops native sessions on delete and emits session deletion", async () => {
    const { bridge, events } = await setup();
    await createSession(bridge);
    await bridge.deleteSession("n1");
    expect(mocks.stopNativeSession).toHaveBeenCalledWith("n1");
    expect(events.at(-1)).toEqual({ type: "session.deleted", sessionId: "n1" });
    expect(await bridge.listSessions()).toEqual([]);
  });

  it("auto-decides bash approvals from app-data command rules", async () => {
    const prefix = "echo auto-rule";
    const commandRules = createNativeCommandRulesStore();
    await commandRules.add("/work", prefix, "allow");
    expect(mocks.nativeStoreWrite).toHaveBeenCalledWith(
      "command-rules.json",
      expect.stringContaining('"projects"'),
    );
    try {
      const { bridge } = await setup({ commandRules });
      await createSession(bridge);
      frame("n1", { type: "agent_start" });
      frame("n1", {
        type: "tool_execution_start",
        toolCallId: "call-rule",
        toolName: "bash",
        args: { command: `${prefix} hello` },
      });
      const decided = new Promise<void>((resolve) => {
        const off = bridge.onEvent((event) => {
          if (event.type === "tool.updated" && event.tool.status === "approved") {
            off();
            resolve();
          }
        });
      });
      frame("n1", {
        type: "extension_ui_request",
        id: "req-rule",
        method: "select",
        title: "Allow tool: bash\nCommand: echo auto-rule hello",
        options: ["Approve", "Deny"],
      });
      await decided;
      expect(mocks.respondNativeExtension).toHaveBeenCalledWith("n1", "req-rule", {
        kind: "value",
        value: "Approve",
      });
      const [tool] = await bridge.getTranscript("n1");
      expect(tool).toMatchObject({
        kind: "tool",
        status: "approved",
        autoDecision: { decision: "allow", prefix },
      });
      expect(await bridge.listPendingQuestions("n1")).toEqual([]);
    } finally {
      await commandRules.remove("/work", prefix);
    }
  });

  it("collects /context command output and parses the breakdown", async () => {
    mocks.writeNativeFrame.mockImplementation(async (sessionId: string, value: Record<string, unknown>) => {
      if (value.type === "prompt" && value.message === "/context") {
        frame(sessionId, {
          type: "command_output",
          text: [
            "Context window: 1000 tokens (10% used)",
            "  Messages         [█] 10%  100 tokens",
          ].join("\n"),
        });
      }
    });
    mocks.callNativeRpc.mockImplementation(async (_id: string, value: Record<string, unknown>) => {
      if (value.type === "get_state") {
        return {
          success: true,
          data: {
            model: { provider: "fake", id: "model", name: "fake/model" },
            autoCompactionEnabled: true,
          },
        };
      }
      return { success: true, data: {} };
    });
    const { bridge } = await setup();
    await createSession(bridge);
    const report = await bridge.getContextBreakdown("n1");
    expect(report).toMatchObject({
      contextWindow: 1000,
      usedTokens: 100,
      model: "fake/model",
    });
    expect(mocks.writeNativeFrame).toHaveBeenCalledWith(
      "n1",
      { type: "prompt", message: "/context" },
    );
    expect(mocks.callNativeRpc).not.toHaveBeenCalledWith(
      "n1",
      { type: "prompt", message: "/context" },
      expect.any(Number),
    );
    expect((await bridge.getTranscript("n1")).some((item) => item.kind === "notice")).toBe(false);
  });

  it("polls /jobs while async work is pending and exposes running jobs as background", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let report = [
        "Background Jobs",
        "Running: 1",
        "",
        "```text",
        "[bg-1] bash (running) — 2m 3s",
        "  npm run dev",
        "```",
      ].join("\n");
      mocks.callNativeRpc.mockImplementation(async (_id: string, value: Record<string, unknown>) => {
        if (value.type === "get_state") {
          return {
            success: true,
            data: {
              model: { provider: "fake", id: "model", name: "fake/model" },
              autoCompactionEnabled: true,
              hasPendingAsyncWork: true,
            },
          };
        }
        return { success: true, data: {} };
      });
      mocks.writeNativeFrame.mockImplementation(async (sessionId: string, value: Record<string, unknown>) => {
        if (value.type === "prompt" && value.message === "/jobs") {
          frame(sessionId, { type: "command_output", text: report });
        }
      });
      const { bridge } = await setup();
      await createSession(bridge);
      vi.advanceTimersByTime(300);
      await settle();
      expect(jobPrompts()).toBe(1);
      expect((await bridge.listSessions())[0]).toMatchObject({
        phase: "background",
        liveStatus: {
          jobs: [expect.objectContaining({ id: "bg-1", type: "bash", status: "running", detail: "npm run dev" })],
        },
      });
      expect((await bridge.getTranscript("n1")).some((item) => item.kind === "notice")).toBe(false);

      report = "No background jobs running.";
      vi.advanceTimersByTime(5_000);
      await settle();
      expect(jobPrompts()).toBe(2);
      const after = (await bridge.listSessions())[0];
      expect(after?.phase).toBeUndefined();
      expect(after?.liveStatus?.jobs).toBeUndefined();
      vi.advanceTimersByTime(20_000);
      await settle();
      expect(jobPrompts()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not poll /jobs while a turn is running or when no async work is pending", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let pending = false;
      mocks.callNativeRpc.mockImplementation(async (_id: string, value: Record<string, unknown>) => {
        if (value.type === "get_state") {
          return {
            success: true,
            data: {
              autoCompactionEnabled: true,
              ...(pending ? { hasPendingAsyncWork: true } : {}),
            },
          };
        }
        return { success: true, data: {} };
      });
      const first = await setup();
      await createSession(first.bridge);
      vi.advanceTimersByTime(10_000);
      await settle();
      expect(jobPrompts()).toBe(0);

      pending = true;
      await first.bridge.sendMessage("n1", input("go"));
      frame("n1", { type: "agent_start" });
      await first.bridge.setSessionConfig("n1", "thinking", "high");
      vi.advanceTimersByTime(10_000);
      await settle();
      expect(jobPrompts()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends a stale todo reminder after repeated tool steps and honors its preference", async () => {
    mocks.callNativeRpc.mockImplementation(async (_id: string, value: Record<string, unknown>) => {
      if (value.type === "get_state") {
        return {
          success: true,
          data: {
            autoCompactionEnabled: true,
            todoPhases: [{ name: "P", tasks: [{ content: "unfinished", status: "pending" }] }],
          },
        };
      }
      return { success: true, data: {} };
    });
    const { bridge } = await setup();
    await createSession(bridge);
    await bridge.sendMessage("n1", input("go"));
    frame("n1", { type: "agent_start" });
    for (let index = 0; index < 5; index += 1) {
      frame("n1", {
        type: "turn_end",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: `call-${index}`, name: "bash", arguments: { command: "echo hi" } }],
        },
      });
    }
    await settle();
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "steer", message: TODO_REMINDER_MESSAGE },
      expect.any(Number),
    );
    const steers = mocks.callNativeRpc.mock.calls.filter(([, value]) => value.type === "steer");
    expect(steers).toHaveLength(1);

    mocks.callNativeRpc.mockClear();
    const disabled = await setup({
      preferences: () => preferencesWith({ todoReminder: false, promptSuggestions: false }),
    });
    mocks.callNativeRpc.mockImplementation(async (_id: string, value: Record<string, unknown>) => {
      if (value.type === "get_state") {
        return {
          success: true,
          data: {
            autoCompactionEnabled: true,
            todoPhases: [{ name: "P", tasks: [{ content: "unfinished", status: "pending" }] }],
          },
        };
      }
      return { success: true, data: {} };
    });
    await createSession(disabled.bridge);
    await disabled.bridge.sendMessage("n1", input("go"));
    frame("n1", { type: "agent_start" });
    for (let index = 0; index < 5; index += 1) {
      frame("n1", {
        type: "turn_end",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: `call-${index}`, name: "bash", arguments: { command: "echo hi" } }],
        },
      });
    }
    await settle();
    expect(
      mocks.callNativeRpc.mock.calls.filter(([, value]) => value.type === "steer"),
    ).toHaveLength(0);
    frame("n1", { type: "prompt_result", status: "completed", agentInvoked: true });
    await settle();
    expect(await disabled.bridge.suggestNextInput("n1")).toBeNull();
    expect(mocks.callNativeRpc.mock.calls.some(([, value]) => value.type === "btw")).toBe(false);
  });

  it("reports stderr and unexpected exits as failed sessions with a warning notice", async () => {
    const { bridge, events } = await setup();
    await createSession(bridge);
    await bridge.sendMessage("n1", input("go"));
    frame("n1", { type: "agent_start" });
    nativeEvent({ kind: "stderr", sessionId: "n1", text: "starting\nboom" });
    nativeEvent({ kind: "exited", sessionId: "n1", code: 1 });
    expect((await bridge.listSessions())[0]).toMatchObject({ status: "failed", unread: true });
    await bridge.markSessionRead("n1");
    expect((await bridge.listSessions())[0]).toMatchObject({ status: "failed", unread: false });
    expect(await bridge.getTranscript("n1")).toEqual([
      expect.objectContaining({
        kind: "notice",
        title: "omp가 종료되었습니다",
        content: "(code 1) boom",
        tone: "warning",
      }),
    ]);
    expect(events).toContainEqual({
      type: "session.activity",
      sessionId: "n1",
      title: "s",
      unread: true,
      category: "failed",
    });
  });

  it("loads stored history messages including tool calls and results", async () => {
    mocks.nativeStoreRead.mockImplementation(async (file: string) => {
      if (file === "sessions.json") {
        return JSON.stringify([
          { id: "n1", workspace: "/work", title: "saved", sessionFile: "/tmp/n1.jsonl" },
        ]);
      }
      return null;
    });
    mocks.startNativeSession.mockResolvedValue({ id: "n1", cwd: "/work", model: "fake/model" });
    mocks.callNativeRpc.mockImplementation(async (_id: string, value: Record<string, unknown>) => {
      if (value.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/tmp/n1.jsonl",
            sessionId: "omp-1",
            model: { provider: "fake", id: "model", name: "fake/model" },
          },
        };
      }
      if (value.type === "get_messages") {
        return {
          success: true,
          data: {
            messages: [
              { role: "user", content: [{ type: "text", text: "hello" }] },
              {
                role: "assistant",
                content: [
                  { type: "text", text: "checking" },
                  { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a.txt" } },
                ],
              },
              {
                role: "toolResult",
                toolCallId: "call_1",
                toolName: "read",
                content: [{ type: "text", text: "file body" }],
                isError: false,
              },
              { role: "assistant", content: [{ type: "text", text: "done" }] },
            ],
          },
        };
      }
      return { success: true, data: {} };
    });
    const { bridge } = await setup();
    await bridge.sendMessage("n1", input("hi"));
    const items = await bridge.getTranscript("n1");
    expect(items).toEqual([
      expect.objectContaining({ kind: "message", role: "user", content: "hello" }),
      expect.objectContaining({ kind: "message", role: "assistant", content: "checking" }),
      expect.objectContaining({ kind: "tool", name: "read", status: "completed", output: "file body" }),
      expect.objectContaining({ kind: "message", role: "assistant", content: "done" }),
    ]);
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      { type: "get_messages" },
      expect.any(Number),
    );
  });

  it("starts a stored session on refreshSessionContext and loads its history and commands", async () => {
    mocks.nativeStoreRead.mockImplementation(async (file: string) => {
      if (file === "sessions.json") {
        return JSON.stringify([
          { id: "n1", workspace: "/work", title: "saved", sessionFile: "/tmp/n1.jsonl" },
        ]);
      }
      return null;
    });
    mocks.callNativeRpc.mockImplementation(async (_id: string, value: Record<string, unknown>) => {
      if (value.type === "get_state") {
        return {
          success: true,
          data: {
            sessionFile: "/tmp/n1.jsonl",
            sessionId: "omp-1",
            model: { provider: "fake", id: "model", name: "fake/model" },
          },
        };
      }
      if (value.type === "get_messages") {
        return {
          success: true,
          data: { messages: [{ role: "user", content: [{ type: "text", text: "saved message" }] }] },
        };
      }
      if (value.type === "get_available_commands") {
        return { success: true, data: { commands: [{ name: "model", description: "Change model" }] } };
      }
      if (value.type === "get_model_picker") {
        return {
          success: true,
          data: {
            rows: [{ provider: "fake", id: "model", name: "Fake Model" }],
            recent: 1,
          },
        };
      }
      return { success: true, data: {} };
    });
    const { bridge, events } = await setup();
    expect(await bridge.getTranscript("n1")).toEqual([]);
    await bridge.refreshSessionContext("n1");
    expect(mocks.startNativeSession).toHaveBeenCalledWith("/work", "/tmp/n1.jsonl", "n1", undefined);
    expect(await bridge.getTranscript("n1")).toEqual([
      expect.objectContaining({ kind: "message", role: "user", content: "saved message" }),
    ]);
    const commands = events
      .filter(
        (event): event is Extract<AgentEvent, { type: "session.commands" }> =>
          event.type === "session.commands" && event.sessionId === "n1",
      )
      .at(-1)?.commands;
    expect(commands?.map((command) => command.name)).toEqual(
      expect.arrayContaining(["model", "btw", "!", "goal"]),
    );
  });

  it("passes launch options to native start and names the omp session", async () => {
    const { bridge } = await setup();
    await bridge.createSession({
      title: "named",
      workspace: "/work",
      agentKind: "omp",
      launch: { permissionMode: "yolo", model: "fake/model" },
    } as CreateSessionInput);
    expect(mocks.startNativeSession).toHaveBeenCalledWith("/work", null, null, {
      permissionMode: "yolo",
      model: "fake/model",
    });
    expect(mocks.writeNativeFrame).toHaveBeenCalledWith("n1", {
      type: "set_session_name",
      name: "named",
    });
  });

  it("lists stored history by recency and preserves stored message counts", async () => {
    mocks.nativeStoreRead.mockImplementation(async (file: string) => {
      if (file === "sessions.json") {
        return JSON.stringify([
          { id: "old", workspace: "/work", title: "old", updatedAtMs: 1000, messageCount: 4 },
          { id: "new", workspace: "/work", title: "new", updatedAtMs: 2000, messageCount: 9 },
        ]);
      }
      return null;
    });
    const { bridge } = await setup();
    const history = await bridge.listHistorySessions();
    expect(history.map((item) => [item.id, item.messageCount])).toEqual([
      ["new", 9],
      ["old", 4],
    ]);
  });

  it("tracks live subagents from lifecycle frames", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    await bridge.sendMessage("n1", input("go"));
    frame("n1", {
      type: "subagent_lifecycle",
      payload: { id: "sub-1", agent: "explorer", status: "started", task: "inspect" },
    });
    let session = (await bridge.listSessions())[0]!;
    expect(session.liveStatus?.subagents).toEqual([
      expect.objectContaining({ id: "sub-1", status: "running", objective: "inspect" }),
    ]);
    frame("n1", {
      type: "subagent_lifecycle",
      payload: { id: "sub-1", agent: "explorer", status: "completed" },
    });
    session = (await bridge.listSessions())[0]!;
    expect(session.liveStatus?.subagents?.[0]).toMatchObject({ id: "sub-1", status: "completed" });
  });

  it("rejects unsupported GJC runtime state instead of returning empty lists", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    await expect(bridge.refreshRuntimeState("n1")).rejects.toThrow("not supported");
  });

  it("projects long tool output and resolves the transcript body artifact", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    const fullOutput = "x".repeat(3000);
    frame("n1", { type: "agent_start" });
    frame("n1", {
      type: "tool_execution_start",
      toolCallId: "call-long",
      toolName: "read",
      args: { path: "a.txt" },
    });
    frame("n1", {
      type: "tool_execution_end",
      toolCallId: "call-long",
      toolName: "read",
      result: { content: [{ type: "text", text: fullOutput }] },
      isError: false,
    });
    const [tool] = await bridge.getTranscript("n1");
    expect(tool).toMatchObject({ kind: "tool", status: "completed" });
    if (tool?.kind !== "tool") throw new Error("expected tool");
    expect(tool.output).toContain("[Preview truncated; full content available as artifact]");
    expect(tool.outputArtifactId).toMatch(/^gajae-transcript-body-output-/);
    const artifact = await bridge.readArtifact("n1", tool.outputArtifactId!);
    expect(artifact).toEqual({
      artifactId: tool.outputArtifactId,
      text: fullOutput,
      complete: true,
      totalBytes: 3000,
    });
  });

  it("attaches workspace files with their resolved native path", async () => {
    mocks.nativeResolveWorkspaceFile.mockResolvedValue("/work/src/example.ts");
    const { bridge } = await setup();
    await createSession(bridge);
    const attachments = await bridge.attachWorkspaceFiles("n1", ["src/example.ts"]);
    expect(mocks.nativeResolveWorkspaceFile).toHaveBeenCalledWith("/work", "src/example.ts");
    expect(attachments).toEqual([
      expect.objectContaining({
        name: "example.ts",
        label: "src/example.ts",
        nativePath: "/work/src/example.ts",
      }),
    ]);
  });

  it("delegates pull request queries and validates new pull request input", async () => {
    const query = {
      state: "ok",
      value: { target: { repo: "o/r", base: "main", branch: "feat", head: "fork:feat", fork: true }, pull: null, pushed: true, draft: { title: "t", body: "" } },
    };
    mocks.nativePrFind.mockResolvedValue(query);
    mocks.nativePrCreate.mockResolvedValue({ state: "ok", value: { number: 7, title: "T", url: "https://github.com/o/r/pull/7" } });
    const { bridge } = await setup();
    await createSession(bridge);
    expect(await bridge.findPullRequest("n1")).toEqual(query);
    expect(mocks.nativePrFind).toHaveBeenCalledWith("/work");
    await expect(bridge.createPullRequest("n1", { title: " T ", body: "body\r\n" })).resolves.toMatchObject({
      state: "ok",
    });
    expect(mocks.nativePrCreate).toHaveBeenCalledWith("/work", "T", "body");
    await expect(bridge.createPullRequest("n1", { title: "", body: "" })).rejects.toThrow("title is required");
    expect(mocks.nativePrCreate).toHaveBeenCalledTimes(1);
  });
});
