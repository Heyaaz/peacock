import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentControlPreferences,
  AgentEvent,
  AgentSession,
  CreateSessionInput,
  MessageInput, TranscriptItem } from "../../shared/agent-contract";
import { NativeTurnBaselines } from "./native-turn-diff";
import { NativeAttachmentLedger } from "./native-guards";
import { NativeAcpSessionStore, GJC_ACP_STORE_CONFIG } from "./tauri-acp-store";
import { TODO_REMINDER_MESSAGE } from "../../shared/todo-reminder";
import type { NativeEvent } from "./native-state";
import { createNativeCommandRulesStore } from "./command-rules-store";
import { OmpLiveRows } from "../../shared/omp-rpc/live-rows";
import { TauriGjcBridge, type TauriGjcBridgeOptions } from "./tauri-gjc-bridge";
import { forgetUndeliveredMessage, readStoredDraft, undeliveredMessage } from "../composer-draft-store";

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
  nativeTurnSnapshot: vi.fn(),
  nativeRepoRun: vi.fn(),
  nativeDiscardAttachments: vi.fn(),
  nativeClaudeTranscript: vi.fn(),
  confirm: vi.fn(),
  createNativeWorktree: vi.fn(),
  excludeGjcState: vi.fn(),
  nativeAttachWorkspaceFiles: vi.fn(),
  nativeOmpSessionItems: vi.fn(),
  nativeOmpSessionPage: vi.fn(),
  nativeOmpSessionRead: vi.fn(),
}));

vi.mock("./native-worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native-worktree")>()),
  createNativeWorktree: mocks.createNativeWorktree,
  excludeGjcState: mocks.excludeGjcState,
}));

vi.mock("./native-workspace-ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native-workspace-ops")>()),
  nativeAttachWorkspaceFiles: mocks.nativeAttachWorkspaceFiles,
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
  nativeTurnSnapshot: mocks.nativeTurnSnapshot,
  nativeRepoRun: mocks.nativeRepoRun,
  nativeDiscardAttachments: mocks.nativeDiscardAttachments,
  nativeClaudeTranscript: mocks.nativeClaudeTranscript,
  nativeOmpSessionItems: mocks.nativeOmpSessionItems,
  nativeOmpSessionPage: mocks.nativeOmpSessionPage,
  nativeOmpSessionRead: mocks.nativeOmpSessionRead,
  parseNativeError: (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
}));

const input = (text: string): MessageInput => ({ text, images: [], files: [] });

const WT_PATH = "/repo.gajae-worktrees/a";
const WORKTREE = { sourceWorkspace: "/repo", path: WT_PATH, branch: "themis/a", managed: true as const, createdBranch: true };
const WORK_LINK = { kind: "issue" as const, number: 12, url: "https://github.com/o/r/issues/12" };

const worktreeRecord = () => ({ id: "w1", workspace: WT_PATH, title: "wt", worktree: WORKTREE });

const storeSessions = (records: unknown[]) =>
  mocks.nativeStoreRead.mockImplementation(async (name: string) =>
    name === "sessions.json" ? JSON.stringify(records) : null,
  );

const settle = async (rounds = 8): Promise<void> => {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
};

const preferencesWith = (omp: { todoReminder?: boolean; promptSuggestions?: boolean }) =>
  Promise.resolve({ agents: { omp } } as unknown as AgentControlPreferences);

async function setup(options?: TauriGjcBridgeOptions) {
  const bridge = new TauriGjcBridge({ confirm: mocks.confirm, ...options });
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
  bridge.createSession({ title: "s", workspace: "/work", runtime: "omp-rpc", agentKind: "omp" } as CreateSessionInput);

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
  mocks.confirm.mockResolvedValue(true);
  mocks.nativeRepoRun.mockResolvedValue({ stdout: "", stderr: "", code: 0 });
  mocks.nativeTurnSnapshot.mockResolvedValue({ kind: "unavailable", reason: "not-git" });
  mocks.excludeGjcState.mockResolvedValue(true);
  mocks.nativeOmpSessionRead.mockRejectedValue(new Error("session file missing"));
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
      agentKind: "omp",
      runtime: "omp-rpc",
    } as CreateSessionInput);
    expect(session).toMatchObject({
      id: "n1",
      title: "새 세션",
      workspace: "/work",
      runtime: "omp-rpc",
      agentKind: "omp",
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

  it("treats a prompt whose acceptance timed out as sent and leaves the outcome to the transcript", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    mocks.callNativeRpc.mockImplementation(async (_sessionId: string, value: { type: string }) => {
      if (value.type === "prompt") throw new Error("RPC request timed out after 15000 ms");
      return { success: true, data: {} };
    });
    await expect(bridge.sendMessage("n1", input("slow to accept"))).resolves.toBe("prompt");
    mocks.callNativeRpc.mockImplementation(async (_sessionId: string, value: { type: string }) => {
      if (value.type === "prompt") throw new Error("model is not available");
      return { success: true, data: {} };
    });
    await expect(bridge.sendMessage("n1", input("refused"))).rejects.toThrow("model is not available");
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
    expect(mocks.callNativeRpc.mock.calls.map((call) => call[1]?.type)).not.toContain(
      "get_available_models",
    );
  });

  it("loads the model list as soon as a new session starts", async () => {
    mocks.callNativeRpc.mockImplementation(async (_id: string, value: Record<string, unknown>) => {
      if (value.type === "get_state")
        return { success: true, data: { model: { provider: "fake", id: "a", name: "Fake A" } } };
      if (value.type === "get_model_picker")
        return {
          success: true,
          data: {
            rows: [
              { provider: "fake", id: "a", name: "Fake A" },
              { provider: "fake", id: "b", name: "Fake B" },
            ],
            recent: 1,
          },
        };
      return { success: true, data: {} };
    });
    const { bridge, events } = await setup();
    await createSession(bridge);
    await settle();
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      expect.objectContaining({ type: "get_model_picker" }),
      10_000,
    );
    const model = events
      .filter(
        (event): event is Extract<AgentEvent, { type: "session.config" }> =>
          event.type === "session.config" && event.sessionId === "n1",
      )
      .at(-1)
      ?.options.find((option) => option.id === "model");
    expect(model?.options?.map((choice) => choice.value)).toEqual(["fake/a", "fake/b"]);
  });

  it("keeps what omp sends before a new session is registered", async () => {
    const { bridge, events } = await setup();
    frame("n1", { type: "available_commands_update", commands: [{ name: "stale", description: "" }] });
    mocks.startNativeSession.mockImplementationOnce(async () => {
      frame("n1", { type: "available_commands_update", commands: [{ name: "skill:review", description: "Review" }] });
      return { id: "n1", cwd: "/work", model: "fake/model" };
    });
    await createSession(bridge);
    const names = events
      .filter(
        (event): event is Extract<AgentEvent, { type: "session.commands" }> =>
          event.type === "session.commands" && event.sessionId === "n1",
      )
      .at(-1)
      ?.commands.map((command) => command.name);
    expect(names).toContain("skill:review");
    expect(names).not.toContain("stale");
  });

  it("asks for the command list again after a failed read", async () => {
    let fail = true;
    mocks.callNativeRpc.mockImplementation(async (_id: string, value: Record<string, unknown>) => {
      if (value.type === "get_available_commands") {
        if (fail) throw new Error("RPC request timed out");
        return { success: true, data: { commands: [{ name: "skill:review", description: "Review" }] } };
      }
      return { success: true, data: {} };
    });
    const { bridge, events } = await setup();
    await createSession(bridge);
    await bridge.refreshSessionContext("n1");
    fail = false;
    await bridge.refreshSessionContext("n1");
    const reads = mocks.callNativeRpc.mock.calls.filter(([, value]) => value?.type === "get_available_commands");
    expect(reads).toHaveLength(2);
    expect(reads[0]![2]).toBe(10_000);
    const names = events
      .filter(
        (event): event is Extract<AgentEvent, { type: "session.commands" }> =>
          event.type === "session.commands" && event.sessionId === "n1",
      )
      .at(-1)
      ?.commands.map((command) => command.name);
    expect(names).toContain("skill:review");
  });

  it("does not hold a context refresh on a pending model picker", async () => {
    storeSessions([
      { id: "n1", workspace: "/work", title: "saved", sessionFile: "/tmp/n1.jsonl" },
    ]);
    const picker = Promise.withResolvers<unknown>();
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
      if (value.type === "get_messages") return { success: true, data: { messages: [] } };
      if (value.type === "get_available_commands")
        return { success: true, data: { commands: [] } };
      if (value.type === "get_model_picker") return picker.promise;
      return { success: true, data: {} };
    });
    const { bridge } = await setup();
    await bridge.refreshSessionContext("n1");
    expect(mocks.callNativeRpc.mock.calls.map((call) => call[1]?.type)).toContain(
      "get_model_picker",
    );
    picker.resolve({ success: true, data: { rows: [] } });
    await settle();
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

  it("attaches workspace files through the native workspace reader with their real size", async () => {
    const attached = {
      id: "native-workspace-1",
      name: "example.ts",
      mimeType: "text/plain",
      size: 120,
      token: "native-workspace-2",
      label: "src/example.ts",
      nativePath: "/work/src/example.ts",
    };
    mocks.nativeAttachWorkspaceFiles.mockResolvedValue([attached]);
    const { bridge } = await setup();
    await createSession(bridge);
    const attachments = await bridge.attachWorkspaceFiles("n1", ["src/example.ts"]);
    expect(mocks.nativeAttachWorkspaceFiles).toHaveBeenCalledWith("/work", ["src/example.ts"]);
    expect(attachments).toEqual([attached]);
  });

  it("delegates pull request queries for managed worktrees and asks before creating one", async () => {
    storeSessions([worktreeRecord()]);
    const query = {
      state: "ok",
      value: { target: { repo: "o/r", base: "main", branch: "feat", head: "fork:feat", fork: true }, pull: null, pushed: true, draft: { title: "t", body: "" } },
    };
    mocks.nativePrFind.mockResolvedValue(query);
    mocks.nativePrCreate.mockResolvedValue({ state: "ok", value: { number: 7, title: "T", url: "https://github.com/o/r/pull/7" } });
    const { bridge } = await setup();
    expect(await bridge.findPullRequest("w1")).toEqual(query);
    expect(mocks.nativePrFind).toHaveBeenCalledWith(WT_PATH);
    mocks.confirm.mockResolvedValueOnce(false);
    await expect(bridge.createPullRequest("w1", { title: " T ", body: "body\r\n" })).rejects.toThrow("Operation cancelled");
    expect(mocks.nativePrCreate).not.toHaveBeenCalled();
    await expect(bridge.createPullRequest("w1", { title: " T ", body: "body\r\n" })).resolves.toMatchObject({
      state: "ok",
    });
    expect(mocks.confirm).toHaveBeenLastCalledWith(
      "Pull request를 만들까요?",
      "o/r\nmain \u2190 fork:feat\n포크의 상위 저장소에 올립니다\n\nT",
    );
    expect(mocks.nativePrCreate).toHaveBeenCalledWith(WT_PATH, "T", "body", query.value.target);
    await expect(bridge.createPullRequest("w1", { title: "", body: "" })).rejects.toThrow("title is required");
    expect(mocks.nativePrCreate).toHaveBeenCalledTimes(1);
    mocks.nativePrFind.mockResolvedValueOnce({ ...query, value: { ...query.value, pushed: false } });
    await expect(bridge.createPullRequest("w1", { title: "T", body: "" })).resolves.toEqual({ state: "not-pushed", branch: "feat" });
    await createSession(bridge);
    await expect(bridge.findPullRequest("n1")).rejects.toThrow("Pull requests require a managed Themis worktree");
  });
});

describe("TauriGjcBridge parity", () => {
  it("asks before committing and pushing and does nothing when declined", async () => {
    mocks.nativeGitCommit.mockResolvedValue({ workspace: "/work", branch: "feat", ahead: 1, behind: 0, files: [] });
    mocks.nativeGitPush.mockResolvedValue({ workspace: "/work", branch: "feat", ahead: 0, behind: 0, files: [] });
    mocks.nativeGitStatus.mockResolvedValue({ workspace: "/work", branch: "feat", ahead: 1, behind: 0, files: [] });
    const { bridge } = await setup();
    await createSession(bridge);
    mocks.confirm.mockResolvedValueOnce(false);
    await expect(bridge.commitChanges("n1", "fix: x")).rejects.toThrow("Operation cancelled");
    expect(mocks.nativeGitCommit).not.toHaveBeenCalled();
    await bridge.commitChanges("n1", "fix: x");
    expect(mocks.confirm).toHaveBeenLastCalledWith("스테이징된 변경을 커밋할까요?", "fix: x");
    expect(mocks.nativeGitCommit).toHaveBeenCalledWith("/work", "fix: x");
    mocks.confirm.mockResolvedValueOnce(false);
    await expect(bridge.pushChanges("n1")).rejects.toThrow("Operation cancelled");
    expect(mocks.nativeGitPush).not.toHaveBeenCalled();
    await bridge.pushChanges("n1");
    expect(mocks.confirm).toHaveBeenLastCalledWith("커밋을 push할까요?", "origin/feat에 push하고 upstream으로 연결합니다");
    mocks.nativeGitStatus.mockResolvedValue({ workspace: "/work", branch: "feat", upstream: "origin/feat", ahead: 1, behind: 0, files: [] });
    await bridge.pushChanges("n1");
    expect(mocks.confirm).toHaveBeenLastCalledWith("커밋을 push할까요?", "origin/feat");
    expect(mocks.nativeGitPush).toHaveBeenCalledTimes(2);
  });

  it("asks before destructive slash commands and dropping a goal", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    mocks.callNativeRpc.mockClear();
    mocks.confirm.mockResolvedValueOnce(false);
    await expect(bridge.sendMessage("n1", input("/compact"))).rejects.toThrow("Operation cancelled");
    expect(mocks.confirm).toHaveBeenLastCalledWith("이 세션을 압축할까요? 대화 기록이 다시 작성됩니다.", undefined);
    expect(mocks.callNativeRpc).not.toHaveBeenCalled();
    mocks.confirm.mockResolvedValueOnce(false);
    await expect(bridge.sendMessage("n1", input("/goal drop"))).rejects.toThrow("Operation cancelled");
    mocks.confirm.mockResolvedValueOnce(false);
    await expect(bridge.operateGoal("n1", "drop")).rejects.toThrow("Operation cancelled");
    expect(mocks.confirm).toHaveBeenLastCalledWith("이 목표를 삭제할까요?", "s");
    expect(mocks.callNativeRpc).not.toHaveBeenCalled();
    await bridge.sendMessage("n1", input("/compact"));
    expect(mocks.callNativeRpc).toHaveBeenCalledWith("n1", { type: "prompt", message: "/compact" }, expect.any(Number));
    await bridge.sendMessage("n1", input("/compact now please"));
    expect(mocks.confirm).toHaveBeenCalledTimes(4);
  });

  it("asks before allowing a tool call and keeps the request pending when declined", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    await bridge.sendMessage("n1", input("run"));
    frame("n1", { type: "agent_start" });
    frame("n1", { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "rm -rf build" } });
    frame("n1", {
      type: "extension_ui_request",
      id: "req-1",
      method: "select",
      title: "Allow tool: bash\nCommand: rm -rf build",
      options: ["Approve Once", "Approve rm for this session", "Deny"],
    });
    await settle();
    mocks.confirm.mockResolvedValueOnce(false);
    await expect(bridge.resolveToolCall("n1:call-1", { optionId: "allow_once" })).rejects.toThrow("Operation cancelled");
    expect(mocks.confirm).toHaveBeenLastCalledWith("이 도구 실행을 허용할까요?", expect.any(String));
    expect(mocks.respondNativeExtension).not.toHaveBeenCalled();
    expect((await bridge.getTranscript("n1")).find((item) => item.kind === "tool")).toMatchObject({ status: "approval-required" });
    mocks.confirm.mockClear();
    await bridge.resolveToolCall("n1:call-1", { optionId: "reject_once" });
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.respondNativeExtension).toHaveBeenCalledWith("n1", "req-1", { kind: "value", value: "Deny" });
  });

  it("lets a paired phone allow once without the Mac prompt, but not for the session or with a rule", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    const ask = async (id: string, call: string) => {
      frame("n1", { type: "tool_execution_start", toolCallId: call, toolName: "bash", args: { command: "rm -rf build" } });
      frame("n1", {
        type: "extension_ui_request",
        id,
        method: "select",
        title: "Allow tool: bash\nCommand: rm -rf build",
        options: ["Approve Once", "Approve rm for this session", "Deny"],
      });
      await settle();
    };
    await ask("req-1", "call-1");
    const row = (await bridge.getTranscript("n1")).find((item) => item.kind === "tool") as Extract<TranscriptItem, { kind: "tool" }>;
    const lasting = row.permissionOptions!.find((option) => option.kind === "allow_session")!;
    mocks.confirm.mockClear();
    mocks.confirm.mockResolvedValue(false);
    await expect(bridge.resolveToolCall("n1:call-1", { optionId: lasting.optionId }, "remote")).rejects.toThrow("Operation cancelled");
    await expect(
      bridge.resolveToolCall("n1:call-1", { optionId: "allow_once", rule: { prefix: "rm" } }, "remote"),
    ).rejects.toThrow("Operation cancelled");
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(mocks.respondNativeExtension).not.toHaveBeenCalled();
    await bridge.resolveToolCall("n1:call-1", { optionId: "allow_once" }, "remote");
    expect(mocks.confirm).toHaveBeenCalledTimes(2);
    expect(mocks.respondNativeExtension).toHaveBeenCalledWith("n1", "req-1", { kind: "value", value: "Approve Once" });
    mocks.confirm.mockResolvedValue(true);
  });

  const askOmp = async (options: string[]) => {
    const { bridge } = await setup();
    await createSession(bridge);
    frame("n1", { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "rm -rf build" } });
    frame("n1", { type: "extension_ui_request", id: "req-1", method: "select", title: "Allow tool: bash\nCommand: rm -rf build", options });
    await settle();
    mocks.confirm.mockClear();
    mocks.confirm.mockResolvedValue(false);
    return bridge;
  };

  it.each(["Approve Everything", "Approve Always", "Approve Directory: build"])(
    "asks on the Mac before a phone allows %j as if it were once",
    async (label) => {
      const bridge = await askOmp([label, "Deny"]);
      await expect(bridge.resolveToolCall("n1:call-1", { optionId: "allow_once" }, "remote")).rejects.toThrow("Operation cancelled");
      expect(mocks.confirm).toHaveBeenCalledTimes(1);
      expect(mocks.respondNativeExtension).not.toHaveBeenCalled();
      mocks.confirm.mockResolvedValue(true);
    },
  );

  it.each(["Approve", "Approve Once"])("lets a phone allow %j without the Mac prompt", async (label) => {
    const bridge = await askOmp([label, "Deny"]);
    await bridge.resolveToolCall("n1:call-1", { optionId: "allow_once" }, "remote");
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.respondNativeExtension).toHaveBeenCalledWith("n1", "req-1", { kind: "value", value: label });
    mocks.confirm.mockResolvedValue(true);
  });

  it("offers worktree cleanup on delete and returns what happened to the worktree", async () => {
    storeSessions([worktreeRecord()]);
    const order: string[] = [];
    const decision = { sessionId: "w1", worktree: WORKTREE, plan: { worktreePath: WT_PATH, sourceWorkspace: "/repo", uncommittedFiles: 0, detachedCommits: 0 } };
    const worktreeRemoval = {
      remember: vi.fn(async () => {
        order.push("remember");
      }),
      decide: vi.fn(async () => {
        order.push("decide");
        return decision;
      }),
      run: vi.fn(async () => {
        order.push("run");
        return { status: "removed" as const };
      }),
    };
    const { bridge, events } = await setup({ worktreeRemoval: worktreeRemoval as never });
    expect(await bridge.confirmSessionRemoval("w1", "delete")).toBe(true);
    expect(mocks.confirm).toHaveBeenLastCalledWith(
      "세션을 삭제할까요?",
      "wt\n\n목록에서 지우고 이 세션의 omp를 종료합니다. omp의 세션 파일은 omp 기록에 남아 터미널에서 이어 갈 수 있습니다.",
    );
    expect(worktreeRemoval.remember).toHaveBeenCalledWith("w1");
    expect(await bridge.deleteSession("w1")).toEqual({ worktree: { status: "removed" } });
    expect(order).toEqual(["remember", "decide", "run"]);
    expect(worktreeRemoval.run).toHaveBeenCalledWith(decision);
    expect(events.at(-1)).toEqual({ type: "session.deleted", sessionId: "w1" });
    mocks.confirm.mockResolvedValueOnce(false);
    await createSession(bridge);
    expect(await bridge.confirmSessionRemoval("n1", "delete")).toBe(false);
    expect(worktreeRemoval.remember).toHaveBeenCalledTimes(1);
    expect(await bridge.deleteSession("n1")).toEqual({});
    expect(worktreeRemoval.decide).toHaveBeenCalledTimes(1);
  });

  it("forks a worktree session with its worktree and work link", async () => {
    storeSessions([{ ...worktreeRecord(), sessionFile: "/s/w1.jsonl", workLink: WORK_LINK }]);
    mocks.callNativeRpc.mockImplementation(async (sessionId: string, value: { type: string }) => {
      if (value.type === "get_state") return { success: true, data: { sessionFile: `/s/${sessionId}.jsonl` } };
      if (value.type === "get_messages") return { success: true, data: { messages: [] } };
      return { success: true, data: {} };
    });
    const { bridge } = await setup();
    const forked = await bridge.forkSession({ sourceSessionId: "w1" });
    expect(forked).toMatchObject({ id: "n1", parentId: "w1", worktree: WORKTREE, workLink: WORK_LINK });
    await settle();
    expect(mocks.callNativeRpc).toHaveBeenCalledWith(
      "n1",
      expect.objectContaining({ type: "get_model_picker" }),
      10_000,
    );
    const stored = JSON.parse(mocks.nativeStoreWrite.mock.calls.at(-1)![1] as string) as { id: string }[];
    expect(stored.find((entry) => entry.id === "n1")).toMatchObject({ worktree: WORKTREE, workLink: WORK_LINK });
  });

  it("takes back a fresh worktree when omp does not start", async () => {
    mocks.createNativeWorktree.mockResolvedValue({ worktree: WORKTREE, branchExisted: false });
    mocks.startNativeSession.mockRejectedValueOnce(new Error("omp missing"));
    const { bridge } = await setup();
    await expect(
      bridge.createSession({ title: "s", workspace: "/repo", runtime: "omp-rpc", agentKind: "omp", isolation: "worktree" } as CreateSessionInput),
    ).rejects.toThrow("omp missing");
    expect(mocks.nativeRepoRun).toHaveBeenCalledWith("git", ["worktree", "remove", "--force", WT_PATH], "/repo", 60_000);
    expect(mocks.nativeRepoRun).toHaveBeenCalledWith("git", ["branch", "-D", "themis/a"], "/repo", 60_000);
    expect(await bridge.listSessions()).toEqual([]);
    mocks.nativeRepoRun.mockClear();
    mocks.createNativeWorktree.mockResolvedValue({ worktree: WORKTREE, branchExisted: true });
    mocks.startNativeSession.mockRejectedValueOnce(new Error("omp missing"));
    await expect(
      bridge.createSession({ title: "s", workspace: "/repo", runtime: "omp-rpc", agentKind: "omp", isolation: "worktree" } as CreateSessionInput),
    ).rejects.toThrow("omp missing");
    expect(mocks.nativeRepoRun).toHaveBeenCalledTimes(1);
  });

  it("refuses messages past the attachment limits", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    const image = { id: "i", name: "a.png", mimeType: "image/png", data: "AAAA" };
    const file = (size: number) => ({ id: "f", name: "a.txt", mimeType: "text/plain", size, token: "t" });
    await expect(bridge.sendMessage("n1", { text: "x", images: Array(7).fill(image), files: [] })).rejects.toThrow(
      "Attach at most 6 images per message",
    );
    await expect(bridge.sendMessage("n1", { text: "x", images: [], files: Array(6).fill(file(1)) })).rejects.toThrow(
      "Attach at most 5 files per message",
    );
    await expect(bridge.steerSession("n1", { text: "x", images: [], files: [file(26 * 1024 * 1024)] })).rejects.toThrow(
      "Attachment size limit exceeded",
    );
    await expect(
      bridge.queueFollowUp("n1", { text: "x", images: [], files: [file(20 * 1024 * 1024), file(20 * 1024 * 1024), file(20 * 1024 * 1024)] }),
    ).rejects.toThrow("Attachment size limit exceeded");
  });

  it("starts omp with the configured executable and only a preset omp knows", async () => {
    let preset = "gpt";
    const preferences = () =>
      Promise.resolve({ modelPreset: preset, agents: { omp: { executable: "/opt/bin/omp" } } } as unknown as AgentControlPreferences);
    mocks.nativeOmpConfig.mockResolvedValue(
      JSON.stringify({ modelRoles: { value: {} }, modelPresets: { value: { gpt: { modelRoles: { default: "a/b" } } } } }),
    );
    const { bridge } = await setup({ preferences });
    await createSession(bridge);
    expect(mocks.startNativeSession).toHaveBeenLastCalledWith("/work", null, null, undefined, "gpt", "/opt/bin/omp");
    expect(await bridge.getConnection()).toMatchObject({ modelPreset: "gpt" });
    preset = "codex-medium";
    await createSession(bridge);
    expect(mocks.startNativeSession).toHaveBeenLastCalledWith("/work", null, null, undefined, undefined, "/opt/bin/omp");
    await bridge.createSession({ title: "s", workspace: "/work", runtime: "omp-rpc", agentKind: "omp", modelPreset: "deep" } as CreateSessionInput);
    expect(mocks.startNativeSession).toHaveBeenLastCalledWith("/work", null, null, undefined, "deep", "/opt/bin/omp");
  });

  it("diffs only what changed since the turn started", async () => {
    const trees = ["a".repeat(40), "b".repeat(40)];
    const git = vi.fn(async (_cwd: string, args: readonly string[]) =>
      args.includes("diff") ? "diff --git a/x.ts b/x.ts\n+1\n" : "",
    );
    const turnBaselines = new NativeTurnBaselines({
      snapshot: async () => ({ kind: "tree", tree: trees.shift() ?? "c".repeat(40) }),
      git,
      now: () => Date.parse("2026-12-15T00:00:00Z"),
    });
    mocks.nativeGitDiff.mockResolvedValue({ sessionId: "n1", workspace: "/work", files: [], refreshedAt: "now" });
    const { bridge } = await setup({ turnBaselines });
    await createSession(bridge);
    expect((await bridge.getDiff("n1")).turn).toEqual({ state: "unavailable", reason: "no-turn" });
    await bridge.sendMessage("n1", input("go"));
    await turnBaselines.idle();
    expect((await bridge.getDiff("n1")).turn).toEqual({ state: "ready", startedAt: "2026-12-15T00:00:00.000Z" });
    const turn = await bridge.getDiff("n1", { scope: "turn" });
    expect(turn).toMatchObject({ scope: "turn", files: [{ id: "x.ts", path: "x.ts" }] });
    expect(git).toHaveBeenCalledWith("/work", expect.arrayContaining(["diff", "a".repeat(40), "b".repeat(40)]));
    await expect(bridge.getDiff("n1", { scope: "later" } as never)).rejects.toThrow("Diff scope must be all or turn");
  });

  it("shows why stored history did not load and reads it again on the next open", async () => {
    storeSessions([{ id: "s1", workspace: "/work", title: "old", sessionFile: "/s/s1.jsonl" }]);
    let fail = true;
    mocks.callNativeRpc.mockImplementation(async (_sessionId: string, value: { type: string }) => {
      if (value.type === "get_messages") {
        if (fail) throw new Error("get_messages timed out");
        return { success: true, data: { messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }] } };
      }
      return { success: true, data: {} };
    });
    const { bridge } = await setup();
    await bridge.resumeSession("s1");
    const first = await bridge.getTranscript("s1");
    expect(first).toEqual([expect.objectContaining({ kind: "notice", title: "이전 대화를 불러오지 못했습니다", tone: "warning" })]);
    expect(mocks.callNativeRpc).toHaveBeenCalledWith("s1", { type: "get_messages" }, 30_000);
    fail = false;
    await bridge.resumeSession("s1");
    const second = await bridge.getTranscript("s1");
    expect(second.map((item) => item.kind)).toEqual(["message"]);
  });

  it("stops an idle omp quietly and resumes its session file on the next message", async () => {
    vi.useFakeTimers();
    try {
      mocks.callNativeRpc.mockImplementation(async (_sessionId: string, value: { type: string }) =>
        value.type === "get_state" ? { success: true, data: { sessionFile: "/s/n1.jsonl" } } : { success: true, data: {} },
      );
      const { bridge } = await setup({ idleSuspendMs: 1000 });
      await createSession(bridge);
      frame("n1", { type: "agent_start" });
      await vi.advanceTimersByTimeAsync(1500);
      expect(mocks.stopNativeSession).not.toHaveBeenCalled();
      frame("n1", { type: "prompt_result", status: "completed", agentInvoked: false });
      await vi.advanceTimersByTimeAsync(999);
      expect(mocks.stopNativeSession).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.stopNativeSession).toHaveBeenCalledWith("n1");
      nativeEvent({ kind: "exited", sessionId: "n1", code: null });
      expect((await bridge.getTranscript("n1")).some((item) => item.kind === "notice")).toBe(false);
      expect((await bridge.listSessions())[0]?.status).toBe("idle");
      mocks.startNativeSession.mockClear();
      await bridge.sendMessage("n1", input("again"));
      expect(mocks.startNativeSession).toHaveBeenCalledWith("/work", "/s/n1.jsonl", "n1", undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the first message after omp restarts and reuses its message ids", async () => {
    vi.useFakeTimers();
    try {
      mocks.callNativeRpc.mockImplementation(async (_sessionId: string, value: { type: string }) =>
        value.type === "get_state" ? { success: true, data: { sessionFile: "/s/n1.jsonl" } } : { success: true, data: {} },
      );
      const { bridge } = await setup({ idleSuspendMs: 1000 });
      await createSession(bridge);
      const turn = (prompt: string, reply: string) => {
        frame("n1", { type: "agent_start" });
        frame("n1", { type: "message_start", messageId: "msg-1", message: { role: "user", content: [{ type: "text", text: prompt }] } });
        frame("n1", { type: "message_start", messageId: "msg-2", message: { role: "assistant", content: [] } });
        frame("n1", { type: "message_end", messageId: "msg-2", message: { role: "assistant", content: [{ type: "text", text: reply }] } });
        frame("n1", { type: "agent_end" });
        frame("n1", { type: "prompt_result", status: "completed", agentInvoked: true });
      };
      await bridge.sendMessage("n1", input("first"));
      turn("first", "one");
      nativeEvent({ kind: "exited", sessionId: "n1", code: null });
      await bridge.sendMessage("n1", input("second"));
      turn("second", "two");
      const messages = (await bridge.getTranscript("n1")).flatMap((item) =>
        item.kind === "message" ? [[item.role, item.content]] : [],
      );
      expect(messages).toEqual([
        ["user", "first"],
        ["assistant", "one"],
        ["user", "second"],
        ["assistant", "two"],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("hands a Claude terminal session over by reading its transcript through the terminal bridge", async () => {
    const claude = {
      id: "terminal-1",
      title: "claude work",
      workspace: "/work",
      agentKind: "claude",
      runtime: "terminal",
      status: "idle",
      surfaces: ["terminal"],
    } as unknown as AgentSession;
    const terminal = {
      createSession: vi.fn(),
      listSessions: vi.fn(async () => [claude]),
      getTranscript: vi.fn(async () => [
        { id: "m1", kind: "message", sessionId: "terminal-1", role: "user", content: "fix the parser", createdAt: "" },
        { id: "m2", kind: "message", sessionId: "terminal-1", role: "assistant", content: "done", createdAt: "" },
      ]),
    };
    const { bridge } = await setup({ terminal: terminal as never });
    const result = await bridge.handoffSession({ sourceSessionId: "terminal-1", targetAgentKind: "omp" });
    expect(result.delivery).toEqual({ kind: "sent" });
    expect(terminal.getTranscript).toHaveBeenCalledWith("terminal-1");
    const prompt = mocks.callNativeRpc.mock.calls.find(([, value]) => value?.type === "prompt")?.[1] as { message: string };
    expect(prompt.message).toContain("fix the parser");
    const withoutReader = { createSession: vi.fn(), listSessions: vi.fn(async () => [claude]) };
    const second = await setup({ terminal: withoutReader as never });
    await expect(second.bridge.handoffSession({ sourceSessionId: "terminal-1", targetAgentKind: "omp" })).rejects.toThrow(
      "claude work의 대화를 읽는 경로가 없어 이어갈 수 없습니다.",
    );
  });

  it("hands a session to codex through its terminal and says why nothing was sent", async () => {
    const claude = {
      id: "terminal-1",
      title: "claude work",
      workspace: "/work",
      agentKind: "claude",
      runtime: "herdr",
      status: "idle",
      surfaces: ["terminal"],
    } as unknown as AgentSession;
    const created = { ...claude, id: "terminal-2", agentKind: "codex" } as AgentSession;
    let refusal: string | undefined;
    const terminal = {
      createSession: vi.fn(async () => created),
      deleteSession: vi.fn(async () => undefined),
      listSessions: vi.fn(async () => [claude]),
      getTranscript: vi.fn(async () => [
        { id: "m1", kind: "message", sessionId: "terminal-1", role: "user", content: "fix the parser", createdAt: "" },
      ]),
      sendFirstMessage: vi.fn(async (_sessionId: string, _input: { text: string }) =>
        refusal ? { kind: "not_executed" as const, detail: refusal } : ("prompt" as const),
      ),
    };
    const { bridge } = await setup({ terminal: terminal as never });

    const result = await bridge.handoffSession({ sourceSessionId: "terminal-1", targetAgentKind: "codex" });

    expect(result).toEqual({ session: created, delivery: { kind: "sent" } });
    expect(terminal.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: "codex", workspace: "/work" }),
    );
    expect(terminal.sendFirstMessage.mock.calls[0]![1].text).toContain("fix the parser");

    refusal = "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요.";
    await expect(
      bridge.handoffSession({ sourceSessionId: "terminal-1", targetAgentKind: "codex" }),
    ).rejects.toThrow("터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요.");
    expect(terminal.deleteSession).not.toHaveBeenCalled();
  });

  it.each([
    ["refused", { kind: "not_executed", detail: "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요." }, "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요.", false],
    ["cut off while typing", { kind: "not_executed", detail: "broken pipe", uncertain: true }, "broken pipe", true],
    ["rejected", new Error("the session ended"), "the session ended", true],
  ] as const)("keeps the first message for Claude when it is %s", async (_why, outcome, detail, uncertain) => {
    const stored = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => void stored.set(key, value),
        removeItem: (key: string) => void stored.delete(key),
        key: (index: number) => [...stored.keys()][index] ?? null,
        get length() {
          return stored.size;
        },
      },
    });
    const codex = {
      id: "terminal-1",
      title: "codex work",
      workspace: "/work",
      agentKind: "codex",
      runtime: "herdr",
      status: "idle",
      surfaces: ["terminal"],
    } as unknown as AgentSession;
    const created = { ...codex, id: "terminal-9", agentKind: "claude" } as AgentSession;
    const terminal = {
      createSession: vi.fn(async () => created),
      deleteSession: vi.fn(async () => undefined),
      listSessions: vi.fn(async () => [codex]),
      getTranscript: vi.fn(async () => [
        { id: "m1", kind: "message", sessionId: "terminal-1", role: "user", content: "fix the parser", createdAt: "" },
      ]),
      sendFirstMessage: vi.fn(async (_sessionId: string, _input: { text: string }) => {
        if (outcome instanceof Error) throw outcome;
        return outcome;
      }),
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { bridge } = await setup({ terminal: terminal as never });
    try {
      const result = await bridge.handoffSession({ sourceSessionId: "terminal-1", targetAgentKind: "claude" });
      expect(result.delivery.kind).toBe("pending");
      await vi.waitFor(() => expect(undeliveredMessage("terminal-9")).toBeDefined());
      const sent = terminal.sendFirstMessage.mock.calls[0]![1].text;
      expect(undeliveredMessage("terminal-9")).toEqual({ text: sent, detail, uncertain, inDraft: true });
      expect(readStoredDraft("terminal-9")?.text).toBe(sent);
      expect(terminal.sendFirstMessage).toHaveBeenCalledTimes(1);
      expect(terminal.deleteSession).not.toHaveBeenCalled();
    } finally {
      forgetUndeliveredMessage("terminal-9");
      logged.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("explains that omp cannot retry at once and reports the capability as off", async () => {
    const { bridge } = await setup();
    const session = await createSession(bridge);
    expect(session.capabilities).toMatchObject({ retryNow: false });
    await expect(bridge.controlRetry("n1", "now")).rejects.toThrow("omp는 지금 바로 다시 시도하는 기능을 제공하지 않습니다.");
    await bridge.controlRetry("n1", "abort");
    expect(mocks.callNativeRpc).toHaveBeenCalledWith("n1", { type: "abort_retry" }, expect.any(Number));
  });

  it("returns the worktree setup report without touching GJC state for omp sessions", async () => {
    const report = { setup: { status: "failed" as const, exitCode: 1, output: "npm ci failed" } };
    mocks.createNativeWorktree.mockResolvedValue({ worktree: WORKTREE, branchExisted: false, setup: report });
    mocks.startNativeSession.mockResolvedValueOnce({ id: "w1", cwd: WT_PATH, model: "m" });
    const { bridge } = await setup();
    const created = await bridge.createSession({ title: "s", workspace: "/repo", runtime: "omp-rpc", agentKind: "omp", isolation: "worktree" } as CreateSessionInput);
    expect(created.worktreeSetup).toEqual(report);
    expect((await bridge.listSessions()).find((session) => session.id === "w1")?.worktreeSetup).toBeUndefined();
    expect(mocks.excludeGjcState).not.toHaveBeenCalled();
    mocks.startNativeSession.mockResolvedValueOnce({ id: "o1", cwd: "/work", model: "m" });
    const plain = await bridge.createSession({ title: "o", workspace: "/work", runtime: "omp-rpc", agentKind: "omp", isolation: "workspace" } as CreateSessionInput);
    expect(plain.worktreeSetup).toBeUndefined();
    expect(mocks.excludeGjcState).not.toHaveBeenCalled();
  });

  it("reads the omp session file when omp cannot send the stored history", async () => {
    const sessionFile = "/home/u/.omp/agent/sessions/w/s1.jsonl";
    storeSessions([{ id: "s1", workspace: "/work", title: "old", sessionFile }]);
    mocks.callNativeRpc.mockImplementation(async (_sessionId: string, value: { type: string }) => {
      if (value.type === "get_messages") throw new Error("get_messages timed out");
      return { success: true, data: {} };
    });
    mocks.nativeOmpSessionRead.mockResolvedValue(
      [
        JSON.stringify({ type: "session", id: "h", cwd: "/work" }),
        JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-12-01T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "hello from file" }] } }),
        JSON.stringify({ type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-01T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "answer from file" }] } }),
      ].join("\n") + "\n",
    );
    const { bridge, events } = await setup();
    await bridge.resumeSession("s1");
    expect(mocks.nativeOmpSessionRead).toHaveBeenCalledWith(sessionFile);
    const items = await bridge.getTranscript("s1");
    expect(items).toEqual([
      expect.objectContaining({ kind: "message", role: "user", content: "hello from file" }),
      expect.objectContaining({ kind: "message", role: "assistant", content: "answer from file" }),
    ]);
    expect(events.some((event) => event.type === "transcript.synced" && event.sessionId === "s1")).toBe(true);
    mocks.nativeOmpSessionRead.mockRejectedValue(new Error("omp session file is outside the omp agent folder"));
    storeSessions([{ id: "s2", workspace: "/work", title: "lost", sessionFile: "/elsewhere/s2.jsonl" }]);
    const second = await setup();
    await second.bridge.resumeSession("s2");
    expect(await second.bridge.getTranscript("s2")).toEqual([
      expect.objectContaining({
        kind: "notice",
        title: "이전 대화를 불러오지 못했습니다",
        content: expect.stringContaining("omp session file is outside the omp agent folder"),
      }),
    ]);
  });

  it("restarts idle omp at once and busy omp after its turn when settings are applied", async () => {
    vi.useFakeTimers();
    try {
      mocks.callNativeRpc.mockImplementation(async (_sessionId: string, value: { type: string }) =>
        value.type === "get_state" ? { success: true, data: { sessionFile: "/s/n1.jsonl" } } : { success: true, data: {} },
      );
      const { bridge } = await setup();
      await createSession(bridge);
      mocks.startNativeSession.mockClear();
      const reconnecting = bridge.reconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.stopNativeSession).toHaveBeenCalledWith("n1");
      expect(mocks.startNativeSession).not.toHaveBeenCalled();
      nativeEvent({ kind: "exited", sessionId: "n1", code: null });
      await expect(reconnecting).resolves.toMatchObject({ state: "connected" });
      expect(mocks.startNativeSession).toHaveBeenCalledWith("/work", "/s/n1.jsonl", "n1", undefined);
      expect((await bridge.getTranscript("n1")).some((item) => item.kind === "notice")).toBe(false);

      mocks.stopNativeSession.mockClear();
      mocks.startNativeSession.mockClear();
      frame("n1", { type: "agent_start" });
      await bridge.reconnect();
      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.stopNativeSession).not.toHaveBeenCalled();
      frame("n1", { type: "prompt_result", status: "completed", agentInvoked: false });
      await vi.advanceTimersByTimeAsync(999);
      expect(mocks.stopNativeSession).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.stopNativeSession).toHaveBeenCalledWith("n1");
      nativeEvent({ kind: "exited", sessionId: "n1", code: null });
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.startNativeSession).toHaveBeenCalledWith("/work", "/s/n1.jsonl", "n1", undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a session omp could not restart with the applied settings", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    mocks.stopNativeSession.mockImplementationOnce(async () => {
      queueMicrotask(() => nativeEvent({ kind: "exited", sessionId: "n1", code: null }));
    });
    mocks.startNativeSession.mockRejectedValueOnce(new Error("Model preset not found"));
    await expect(bridge.reconnect()).rejects.toThrow("바뀐 설정을 적용하려고 omp를 다시 시작하지 못한 세션이 있습니다: s");
    expect(await bridge.getTranscript("n1")).toContainEqual(
      expect.objectContaining({ kind: "notice", title: "바뀐 설정으로 omp를 다시 시작하지 못했습니다", tone: "warning" }),
    );
  });

  it("keeps sent attachment files for the agent to read and failed delivery files for discard", async () => {
    const discard = vi.fn(async () => undefined);
    const attachments = new NativeAttachmentLedger(discard);
    attachments.track("img-1", "/data/attachments/1.png");
    attachments.track("file-1", "/data/attachments/2.txt");
    attachments.track("file-2", "/data/attachments/3.txt");
    const { bridge } = await setup({ attachments });
    await createSession(bridge);
    await bridge.sendMessage("n1", {
      text: "look",
      images: [{ id: "i", name: "a.png", mimeType: "image/png", token: "img-1", data: "" }],
      files: [{ id: "f", name: "b.txt", mimeType: "text/plain", size: 3, token: "file-1" }],
    });
    expect(discard).not.toHaveBeenCalled();
    mocks.callNativeRpc.mockRejectedValueOnce(new Error("omp is gone"));
    await expect(
      bridge.queueFollowUp("n1", {
        text: "again",
        images: [],
        files: [{ id: "g", name: "c.txt", mimeType: "text/plain", size: 3, token: "file-2" }],
      }),
    ).rejects.toThrow("omp is gone");
    await attachments.discard(["img-1", "file-1", "file-2"]);
    expect(discard).toHaveBeenCalledExactlyOnceWith(["/data/attachments/3.txt"]);
  });

  it("hands omp the original path of an attached file with its saved copy", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    const file = { id: "f", name: "a.md", mimeType: "text/markdown", size: 3, token: "t", nativePath: "/data/attachments/a.md", originalPath: "/Users/me/a.md" };
    await bridge.sendMessage("n1", { text: "look", images: [], files: [file] });
    expect(JSON.stringify(mocks.callNativeRpc.mock.calls)).toContain(
      JSON.stringify('- "/Users/me/a.md"\n  Saved copy: "/data/attachments/a.md"').slice(1, -1),
    );
  });

  it("hands omp attached files in the block the transcript recognises", async () => {
    const { bridge } = await setup();
    await createSession(bridge);
    const file = { id: "f", name: "메모.md", mimeType: "text/markdown", size: 3, token: "t", nativePath: "/data/attachments/__.md" };
    await bridge.sendMessage("n1", { text: "look", images: [], files: [file] });
    expect(JSON.stringify(mocks.callNativeRpc.mock.calls)).toContain(
      JSON.stringify('look\n\n<local-files>\n- "/data/attachments/__.md"\n</local-files>').slice(1, -1),
    );
  });
});

describe("TauriGjcBridge read worker sandbox", () => {
  const worker = (access: "read" | "write") =>
    ({ title: "w", workspace: "/work", runtime: "omp-rpc", agentKind: "omp", delegation: { access } }) as CreateSessionInput;
  const sandboxed = () => mocks.startNativeSession.mock.calls.map((call) => call[6]);
  const started = (id: string) => mocks.startNativeSession.mockResolvedValueOnce({ id, cwd: "/work", model: "m" });

  it("starts only a read worker's omp in the sandbox, also on a fork and on the next start", async () => {
    mocks.callNativeRpc.mockImplementation(async (sessionId: string, value: { type: string }) =>
      value.type === "get_state" ? { success: true, data: { sessionFile: `/s/${sessionId}.jsonl` } } : { success: true, data: {} },
    );
    const { bridge } = await setup();
    started("r1");
    await bridge.createSession(worker("read"));
    started("w1");
    await bridge.createSession(worker("write"));
    started("p1");
    await createSession(bridge);
    expect(sandboxed()).toEqual(["/work", undefined, undefined]);

    started("f1");
    await bridge.forkSession({ sourceSessionId: "r1" });
    expect(sandboxed().at(-1)).toBe("/work");

    nativeEvent({ kind: "exited", sessionId: "r1", code: null });
    started("r1");
    await bridge.sendMessage("r1", input("again"));
    expect(sandboxed()).toHaveLength(5);
    expect(sandboxed().at(-1)).toBe("/work");
  });
});

describe("TauriGjcBridge Antigravity routing", () => {
  const AGY = "agy-00000000-0000-4000-8000-000000000001";
  const agyRow = { id: AGY, title: "agy chat", workspace: "/work", runtime: "antigravity-acp", agentKind: "antigravity", status: "idle", updatedAtMs: 5 } as unknown as AgentSession;

  async function acpSetup() {
    const saved = new Map<string, string>([
      ["antigravity-acp-sessions.json", JSON.stringify({ sessions: [{ id: AGY, title: "agy chat", workspace: "/work", createdAt: "2026-12-15T00:00:00Z" }] })],
    ]);
    const acpStore = new NativeAcpSessionStore({ read: async (name) => saved.get(name) ?? null, write: async () => undefined });
    const acp = {
      rows: vi.fn(() => [agyRow]),
      createSession: vi.fn(async () => agyRow),
      sendMessage: vi.fn(async () => "prompt" as const),
      deleteSession: vi.fn(async () => undefined),
      sessionTitle: vi.fn(() => "agy chat"),
      worktreeOf: vi.fn(() => undefined),
      workspaceOf: vi.fn(() => "/work"),
      getTranscript: vi.fn(async () => [{ id: "m1", kind: "message", sessionId: AGY, role: "user", content: "earlier ask", createdAt: "" }]),
      sessionOfTool: vi.fn((toolId: string) => (toolId.startsWith(AGY) ? AGY : undefined)),
      toolDecisionInfo: vi.fn(() => ({ name: "Allow once", requiresConfirmation: true })),
      resolveToolCall: vi.fn(async () => undefined),
      refreshSessionContext: vi.fn(async () => undefined),
      prewarm: vi.fn(async () => undefined),
      dispose: vi.fn(),
      stopReader: vi.fn(async () => true),
    };
    const { bridge } = await setup({ acpStore, acp: acp as never });
    return { bridge, acp };
  }

  it("ends an ACP session's own process and leaves omp sessions to their adapter", async () => {
    const { bridge, acp } = await acpSetup();
    await createSession(bridge);
    await expect(bridge.stopSessionProcess(AGY)).resolves.toBe(true);
    expect(acp.stopReader).toHaveBeenCalledWith(AGY);
    await expect(bridge.stopSessionProcess("n1")).resolves.toBe(false);
    expect(acp.stopReader).toHaveBeenCalledTimes(1);
  });

  it("creates, lists, messages and deletes Antigravity chats through the ACP runtime", async () => {
    const { bridge, acp } = await acpSetup();
    const created = await bridge.createSession({ title: "a", workspace: "/work", runtime: "antigravity-acp", agentKind: "antigravity" } as CreateSessionInput);
    expect(created.id).toBe(AGY);
    expect(mocks.startNativeSession).not.toHaveBeenCalled();
    expect((await bridge.listSessions()).map((session) => session.id)).toContain(AGY);
    const file = { id: "f", name: "a.txt", mimeType: "text/plain", size: 3, token: "t", nativePath: "/data/attachments/a.txt" };
    await bridge.sendMessage(AGY, { text: "hi", images: [], files: [file] });
    expect(acp.sendMessage).toHaveBeenCalledWith(AGY, {
      text: "hi",
      images: [],
      files: [{ id: "f", name: "a.txt", mimeType: "text/plain", size: 3, nativePath: "/data/attachments/a.txt" }],
    });
    expect(await bridge.confirmSessionRemoval(AGY, "delete")).toBe(true);
    expect(mocks.confirm).toHaveBeenLastCalledWith(
      "세션을 삭제할까요?",
      "agy chat\n\n목록에서 지우고 이 세션의 Antigravity를 종료합니다. 대화는 Antigravity 기록에 남아 CLI에서 이어 갈 수 있습니다.",
    );
    await bridge.deleteSession(AGY);
    expect(acp.deleteSession).toHaveBeenCalledWith(AGY);
  });

  it("refreshes an Antigravity chat context through the ACP runtime", async () => {
    const { bridge, acp } = await acpSetup();
    expect(acp.prewarm).toHaveBeenCalledTimes(1);
    await bridge.refreshSessionContext(AGY);
    expect(acp.refreshSessionContext).toHaveBeenCalledWith(AGY);
    expect(mocks.startNativeSession).not.toHaveBeenCalled();
  });

  it("asks before allowing an Antigravity tool call", async () => {
    const { bridge, acp } = await acpSetup();
    mocks.confirm.mockResolvedValueOnce(false);
    await expect(bridge.resolveToolCall(`${AGY}:call-1`, { optionId: "allow-once" })).rejects.toThrow("Operation cancelled");
    expect(acp.resolveToolCall).not.toHaveBeenCalled();
    await bridge.resolveToolCall(`${AGY}:call-1`, { optionId: "allow-once" });
    expect(mocks.confirm).toHaveBeenLastCalledWith("이 도구 실행을 허용할까요?", "Allow once");
    expect(acp.resolveToolCall).toHaveBeenCalledWith(`${AGY}:call-1`, { optionId: "allow-once" });
  });

  it("lets a paired phone allow one Antigravity call without the Mac prompt", async () => {
    const { bridge, acp } = await acpSetup();
    mocks.confirm.mockClear();
    acp.toolDecisionInfo.mockReturnValueOnce({ name: "Allow once", requiresConfirmation: true, once: true } as never);
    await bridge.resolveToolCall(`${AGY}:call-1`, { optionId: "allow-once" }, "remote");
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(acp.resolveToolCall).toHaveBeenCalledTimes(1);
    acp.toolDecisionInfo.mockReturnValueOnce({ name: "Always allow", requiresConfirmation: true, once: false } as never);
    mocks.confirm.mockResolvedValueOnce(false);
    await expect(bridge.resolveToolCall(`${AGY}:call-1`, { optionId: "allow-always" }, "remote")).rejects.toThrow("Operation cancelled");
    expect(acp.resolveToolCall).toHaveBeenCalledTimes(1);
  });

  it("hands an omp chat over to a new Antigravity chat", async () => {
    const { bridge, acp } = await acpSetup();
    await createSession(bridge);
    frame("n1", { type: "message_start", messageId: "u1", message: { role: "user", content: [{ type: "text", text: "port the parser" }] } });
    const result = await bridge.handoffSession({ sourceSessionId: "n1", targetAgentKind: "antigravity" });
    expect(result).toMatchObject({ session: { id: AGY }, delivery: { kind: "sent" } });
    expect(acp.createSession).toHaveBeenCalledWith(expect.objectContaining({ runtime: "antigravity-acp", agentKind: "antigravity", workspace: "/work" }));
    expect((acp.sendMessage.mock.calls[0] as unknown[])[1]).toMatchObject({ text: expect.stringContaining("port the parser") });
  });

  it("creates, lists, messages, forks, hands off, and deletes GJC chats through the GJC ACP runtime instead of omp", async () => {
    const GJC = "gjc-11111111-2222-3333-4444-555555555555";
    const gjcRow: AgentSession = {
      id: GJC,
      title: "gjc chat",
      subtitle: "GJC · work",
      workspace: "/work",
      runtime: "gjc",
      agentKind: "gjc",
      surfaces: ["chat"],
      status: "idle",
      updatedAt: "now",
      updatedAtMs: 20,
      pinned: false,
      unread: false,
      accent: "#ff8a34",
      ownership: "gajae",
      attachment: "attached",
    };
    const forkedRow: AgentSession = { ...gjcRow, id: "gjc-99999999-2222-3333-4444-555555555555", title: "gjc chat (포크)", parentId: GJC };
    const saved = new Map<string, string>([
      ["gjc-acp-sessions.json", JSON.stringify({ sessions: [{ id: GJC, title: "gjc chat", workspace: "/work", createdAt: "2026-12-15T00:00:00Z" }] })],
    ]);
    const gjcStore = new NativeAcpSessionStore(
      { read: async (name) => saved.get(name) ?? null, write: async () => undefined },
      undefined,
      GJC_ACP_STORE_CONFIG,
    );
    const gjcAcp = {
      rows: vi.fn(() => [gjcRow]),
      createSession: vi.fn(async () => gjcRow),
      forkSession: vi.fn(async () => forkedRow),
      sendMessage: vi.fn(async () => "prompt" as const),
      deleteSession: vi.fn(async () => undefined),
      sessionTitle: vi.fn(() => "gjc chat"),
      worktreeOf: vi.fn(() => undefined),
      workspaceOf: vi.fn(() => "/work"),
      getTranscript: vi.fn(async () => [{ id: "m1", kind: "message", sessionId: GJC, role: "user", content: "gjc ask", createdAt: "" }]),
      sessionOfTool: vi.fn((toolId: string) => (toolId.startsWith(GJC) ? GJC : undefined)),
      toolDecisionInfo: vi.fn(() => ({ name: "Allow once", requiresConfirmation: true })),
      resolveToolCall: vi.fn(async () => undefined),
      refreshSessionContext: vi.fn(async () => undefined),
      setSessionConfig: vi.fn(async () => undefined),
      cycleThinking: vi.fn(async () => "high"),
      prewarm: vi.fn(async () => undefined),
      dispose: vi.fn(),
    };
    const { bridge } = await setup({ gjcStore, gjcAcp: gjcAcp as never });
    expect(gjcAcp.prewarm).toHaveBeenCalledTimes(1);
    const created = await bridge.createSession({ title: "g", workspace: "/work", runtime: "gjc", agentKind: "gjc" } as CreateSessionInput);
    expect(created).toMatchObject({ id: GJC, runtime: "gjc", agentKind: "gjc" });
    expect(mocks.startNativeSession).not.toHaveBeenCalled();
    expect((await bridge.listSessions()).map((session) => session.id)).toContain(GJC);
    await bridge.refreshSessionContext(GJC);
    expect(gjcAcp.refreshSessionContext).toHaveBeenCalledWith(GJC);
    await bridge.setSessionConfig(GJC, "model", "codex-pro");
    expect(gjcAcp.setSessionConfig).toHaveBeenCalledWith(GJC, "model", "codex-pro");
    expect(await bridge.cycleThinking(GJC)).toBe("high");
    await bridge.sendMessage(GJC, { text: "hello gjc", images: [], files: [] });
    expect(gjcAcp.sendMessage).toHaveBeenCalledWith(GJC, { text: "hello gjc", images: [], files: [] });
    const forked = await bridge.forkSession({ sourceSessionId: GJC });
    expect(forked.id).toBe(forkedRow.id);
    expect(gjcAcp.forkSession).toHaveBeenCalledWith({ sourceSessionId: GJC });
    await bridge.resolveToolCall(`${GJC}:call-1`, { optionId: "allow-once" });
    expect(gjcAcp.resolveToolCall).toHaveBeenCalledWith(`${GJC}:call-1`, { optionId: "allow-once" });
    expect(await bridge.confirmSessionRemoval(GJC, "delete")).toBe(true);
    expect(mocks.confirm).toHaveBeenLastCalledWith(
      "세션을 삭제할까요?",
      "gjc chat\n\n목록에서 지우고 이 세션의 GJC를 종료합니다. 대화는 GJC 기록에 남아 터미널에서 이어 갈 수 있습니다.",
    );
    await createSession(bridge);
    frame("n1", { type: "message_start", messageId: "u1", message: { role: "user", content: [{ type: "text", text: "move to gjc" }] } });
    const handed = await bridge.handoffSession({ sourceSessionId: "n1", targetAgentKind: "gjc" });
    expect(handed).toMatchObject({ session: { id: GJC, runtime: "gjc", agentKind: "gjc" }, delivery: { kind: "sent" } });
    expect(gjcAcp.createSession).toHaveBeenLastCalledWith(expect.objectContaining({ runtime: "gjc", agentKind: "gjc", workspace: "/work" }));
    await bridge.deleteSession(GJC);
    expect(gjcAcp.deleteSession).toHaveBeenCalledWith(GJC);
  });

  it("loads cold session pages without redundant transcript.synced and evicts oldest cold transcripts past the cap", async () => {
    const records = Array.from({ length: 8 }, (_, index) => ({
      id: `cold-${index + 1}`,
      workspace: "/work",
      title: `cold ${index + 1}`,
      sessionFile: `/home/u/.omp/agent/sessions/w/cold-${index + 1}.jsonl`,
    }));
    storeSessions(records);
    mocks.nativeOmpSessionRead.mockImplementation(async (path: string) => {
      const tag = path.slice(path.lastIndexOf("/") + 1, -6);
      return (
        [
          JSON.stringify({ type: "session", id: `h-${tag}`, cwd: "/work" }),
          JSON.stringify({
            type: "message",
            id: `e-${tag}`,
            parentId: null,
            timestamp: "2026-12-01T00:00:00.000Z",
            message: { role: "user", content: [{ type: "text", text: `hello ${tag}` }] },
          }),
        ].join("\n") + "\n"
      );
    });
    const { bridge, events } = await setup();
    for (const record of records) {
      const page = await bridge.getTranscriptPage(record.id);
      expect(page.items).toEqual([expect.objectContaining({ kind: "message", content: `hello ${record.id}` })]);
    }
    expect(events.some((event) => event.type === "transcript.synced")).toBe(false);
    expect(mocks.nativeOmpSessionRead).toHaveBeenCalledTimes(8);

    mocks.nativeOmpSessionRead.mockClear();
    await bridge.getTranscriptPage("cold-8");
    expect(mocks.nativeOmpSessionRead).not.toHaveBeenCalled();

    const reloaded = await bridge.getTranscriptPage("cold-1");
    expect(reloaded.items).toEqual([expect.objectContaining({ kind: "message", content: "hello cold-1" })]);
    expect(mocks.nativeOmpSessionRead).toHaveBeenCalledTimes(1);
    expect(mocks.nativeOmpSessionRead).toHaveBeenCalledWith("/home/u/.omp/agent/sessions/w/cold-1.jsonl");
  });

  it("uses native Rust tail pagination for cold sessions without loading the full transcript into JS memory", async () => {
    storeSessions([
      {
        id: "cold-paged",
        title: "Paged",
        workspace: "/work",
        sessionFile: "/home/u/.omp/agent/sessions/w/cold-paged.jsonl",
        updatedAt: "2026-12-01T00:00:00.000Z",
        updatedAtMs: 1_000,
      },
    ]);
    mocks.nativeOmpSessionPage.mockResolvedValueOnce({
      items: [
        {
          id: "cold-paged:u25",
          sessionId: "cold-paged",
          kind: "message",
          role: "user",
          content: "latest prompt",
          createdAt: "10:00",
        },
      ],
      hasMoreBefore: true,
      hasMoreAfter: false,
      firstId: "cold-paged:u25",
      lastId: "cold-paged:u25",
      requests: [{ id: "cold-paged:u25", text: "latest prompt", createdAt: "10:00" }],
    });
    const { bridge } = await setup();
    const page = await bridge.getTranscriptPage("cold-paged");
    expect(page.hasMoreBefore).toBe(true);
    expect(page.items).toEqual([expect.objectContaining({ id: "cold-paged:u25", content: "latest prompt" })]);
    expect(mocks.nativeOmpSessionPage).toHaveBeenCalledWith(
      "/home/u/.omp/agent/sessions/w/cold-paged.jsonl",
      "cold-paged",
      undefined,
    );
    expect(mocks.nativeOmpSessionRead).not.toHaveBeenCalled();
    expect(mocks.nativeOmpSessionItems).not.toHaveBeenCalled();
    expect(bridge.sessionSource("cold-paged")?.loaded).toEqual([]);
  });

  it("tracks streaming activity without copying state.rows.items or calling JSON.stringify in updateSession", async () => {
    const { bridge, events } = await setup();
    await createSession(bridge);
    await bridge.sendMessage("n1", input("stream test"));
    frame("n1", { type: "agent_start" });

    const itemsSpy = vi.spyOn(OmpLiveRows.prototype, "items");
    const stringifySpy = vi.spyOn(JSON, "stringify");
    try {
      const assistant = { role: "assistant", content: [] };
      frame("n1", { type: "message_start", messageId: "m1", message: assistant });
      frame("n1", {
        type: "message_update",
        messageId: "m1",
        message: assistant,
        assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
      });
      frame("n1", {
        type: "message_update",
        messageId: "m1",
        message: assistant,
        assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "plan" },
      });
      expect((await bridge.listSessions())[0]?.liveStatus?.activity).toBe("생각하는 중");

      frame("n1", {
        type: "message_update",
        messageId: "m1",
        message: assistant,
        assistantMessageEvent: { type: "thinking_end", contentIndex: 0, content: "plan" },
      });
      frame("n1", {
        type: "message_update",
        messageId: "m1",
        message: assistant,
        assistantMessageEvent: { type: "text_start", contentIndex: 1 },
      });
      frame("n1", {
        type: "message_update",
        messageId: "m1",
        message: assistant,
        assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "hello" },
      });
      expect((await bridge.listSessions())[0]?.liveStatus?.activity).toBe("답을 쓰는 중");
      expect(stringifySpy).not.toHaveBeenCalled();

      frame("n1", {
        type: "tool_execution_start",
        toolCallId: "t1",
        toolName: "bash",
        args: { command: "echo ok" },
      });
      expect((await bridge.listSessions())[0]?.liveStatus?.activity).toContain("bash");

      stringifySpy.mockClear();
      frame("n1", {
        type: "tool_execution_end",
        toolCallId: "t1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "ok" }] },
        isError: false,
      });
      expect((await bridge.listSessions())[0]?.liveStatus?.activity).toBe("답을 쓰는 중");

      const updatedCountBefore = events.filter((event) => event.type === "session.updated").length;
      frame("n1", {
        type: "message_update",
        messageId: "m1",
        message: assistant,
        assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: " world" },
      });
      expect(events.filter((event) => event.type === "session.updated").length).toBe(updatedCountBefore);
      expect(itemsSpy).not.toHaveBeenCalled();
      expect(stringifySpy).not.toHaveBeenCalled();
    } finally {
      itemsSpy.mockRestore();
      stringifySpy.mockRestore();
    }
  });
});
