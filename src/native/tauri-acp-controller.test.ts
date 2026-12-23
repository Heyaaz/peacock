import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "../../shared/agent-contract";
import { DEFAULT_SESSION_TITLE } from "../../shared/session-title";
import type { AcpProcess } from "./tauri-acp-client";
import { AntigravityAcpController, GJC_ACP_PROFILE, type AntigravityAcpControllerOptions } from "./tauri-acp-controller";
import { projectTranscriptItemForDelivery } from "../../shared/transcript-body-preview";
import { GJC_ACP_STORE_CONFIG, NativeAcpSessionStore } from "./tauri-acp-store";

const worktreeMocks = vi.hoisted(() => ({
  createNativeWorktree: vi.fn(),
  excludeGjcState: vi.fn(async () => true),
}));

vi.mock("./native-worktree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./native-worktree")>()),
  createNativeWorktree: worktreeMocks.createNativeWorktree,
  excludeGjcState: worktreeMocks.excludeGjcState,
}));

const CONFIG = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select" as const,
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
    ],
  },
  {
    id: "thought_level",
    name: "Thinking Level",
    category: "thought_level",
    type: "select" as const,
    currentValue: "high",
    options: [
      { value: "low", name: "Low" },
      { value: "high", name: "High" },
    ],
  },
  {
    id: "mode",
    name: "Mode",
    category: "mode",
    type: "select" as const,
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "auto", name: "Auto" },
    ],
  },
];

class FakeProcess implements AcpProcess {
  readonly pid = 1234;
  readonly stdin = {
    write: (chunk: string): boolean => {
      for (const line of chunk.split("\n").filter(Boolean)) this.receive(JSON.parse(line) as Record<string, unknown>);
      return true;
    },
    end: vi.fn(),
    on: vi.fn(),
  };
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  private readonly events = new EventEmitter();
  readonly writes: Record<string, unknown>[] = [];
  permission: { id: string | number; respond(outcome: unknown): void } | undefined;
  permissionOutcome: unknown;
  readonly permissionAnswered: Promise<void>;
  private resolvePermission!: () => void;
  promptText: string | undefined;
  readonly prompts: string[] = [];
  readonly cancels: unknown[] = [];
  holdPrompts = false;
  failLoad = false;
  configAfterSet: unknown[] = CONFIG;
  abandonPermission = false;
  lastSessionId = "acp-session-1";
  private nextSession = 1;
  private promptSessionId = "acp-session-1";
  replayUpdates?: Record<string, unknown>[];
  elicit?: { message: string; schema: Record<string, unknown> };
  readonly responses = new Map<string | number, unknown>();
  private readonly responseWaiters = new Map<string | number, (result: unknown) => void>();
  private readonly pendingPrompts: { id: string | number | undefined; text: string }[] = [];

  private readonly replay: { user?: string; assistant?: string };

  constructor(replay: { user?: string; assistant?: string } = {}) {
    this.replay = replay;
    this.permissionAnswered = new Promise((resolve) => {
      this.resolvePermission = resolve;
    });
  }

  on(event: string, listener: (...args: never[]) => void): this {
    this.events.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  kill(): boolean {
    this.events.emit("exit", 0, null);
    return true;
  }

  exit(code = 0): void {
    this.events.emit("exit", code, null);
  }

  send(message: Record<string, unknown>): void {
    this.stdout.emit("data", `${JSON.stringify(message)}\n`);
  }

  finishPrompt(stopReason = "end_turn"): void {
    const pending = this.pendingPrompts.shift();
    if (!pending) return;
    this.send({ jsonrpc: "2.0", id: pending.id, result: { stopReason } });
  }

  responseFor(id: string | number): Promise<unknown> {
    if (this.responses.has(id)) return Promise.resolve(this.responses.get(id));
    const { promise, resolve } = Promise.withResolvers<unknown>();
    this.responseWaiters.set(id, resolve);
    return promise;
  }

  background(messageId: string, text: string): void {
    this.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: this.lastSessionId,
        update: { sessionUpdate: "agent_message_chunk", messageId, content: { type: "text", text } },
      },
    });
  }

  private receive(message: Record<string, unknown>): void {
    this.writes.push(message);
    const id = message.id as string | number | undefined;
    if (id !== undefined && typeof message.method !== "string") {
      this.responses.set(id, message.result);
      this.responseWaiters.get(id)?.(message.result);
      this.responseWaiters.delete(id);
      this.permissionOutcome = message.result;
      this.permission?.respond(message.result);
      return;
    }
    const method = message.method;
    const params = (message.params ?? {}) as Record<string, unknown>;
    if (method === "initialize") {
      if (id !== undefined)
        this.send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            agentInfo: { name: "Antigravity ACP Server", version: "1.5.21" },
          },
        });
      return;
    }
    if (method === "session/list") {
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { sessions: [] } });
      return;
    }
    if (method === "session/new") {
      const sessionId = `acp-session-${this.nextSession++}`;
      this.lastSessionId = sessionId;
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { sessionId, configOptions: CONFIG } });
      return;
    }
    if (method === "session/fork") {
      const sessionId = `acp-session-${this.nextSession++}`;
      this.lastSessionId = sessionId;
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { sessionId, configOptions: CONFIG } });
      return;
    }
    if (method === "session/delete") {
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "session/load") {
      if (this.failLoad) {
        if (id !== undefined)
          this.send({ jsonrpc: "2.0", id, error: { code: -32002, message: "trajectory not found" } });
        return;
      }
      const sessionId = typeof params.sessionId === "string" ? params.sessionId : "acp-session-1";
      this.lastSessionId = sessionId;
      if (this.replayUpdates) {
        for (const update of this.replayUpdates) {
          this.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
        }
      } else {
        this.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: this.replay.user ?? "earlier" } } },
        });
        this.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: this.replay.assistant ?? "answer" } } },
        });
      }
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { configOptions: CONFIG } });
      return;
    }
    if (method === "session/set_config_option") {
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { configOptions: this.configAfterSet } });
      return;
    }
    if (method === "session/set_mode") {
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "session/cancel") {
      this.cancels.push(params);
      while (this.pendingPrompts.length > 0) this.finishPrompt("cancelled");
      return;
    }
    if (method === "session/prompt") {
      if (typeof params.sessionId === "string") this.promptSessionId = params.sessionId;
      this.lastSessionId = this.promptSessionId;
      this.promptText = Array.isArray(params.prompt) ? JSON.stringify(params.prompt) : undefined;
      if (this.promptText) this.prompts.push(this.promptText);
      if (this.elicit && id !== undefined) {
        this.send({
          jsonrpc: "2.0",
          id: 900,
          method: "elicitation/create",
          params: {
            sessionId: this.promptSessionId,
            mode: "form",
            message: this.elicit.message,
            requestedSchema: this.elicit.schema,
          },
        });
      }
      if (this.holdPrompts) {
        this.pendingPrompts.push({ id, text: this.promptText ?? "" });
        return;
      }
      this.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: this.promptSessionId, update: { sessionUpdate: "agent_thought_chunk", messageId: "t1", content: { type: "text", text: "thinking" } } },
      });
      this.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: this.promptSessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Hello" } } },
      });
      this.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: this.promptSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-1",
            title: "Run tests",
            name: "bash",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: "npm test" },
          },
        },
      });
      this.send({
        jsonrpc: "2.0",
        id: 100,
        method: "session/request_permission",
        params: {
          sessionId: this.promptSessionId,
          toolCall: { toolCallId: "call-1", title: "Run tests", name: "bash", kind: "execute", rawInput: { command: "npm test" } },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      if (this.abandonPermission) {
        if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
        return;
      }
      this.permission = {
        id: 100,
        respond: (outcome) => {
          this.permission = undefined;
          this.resolvePermission();
          if (id !== undefined) {
            void outcome;
            this.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: this.promptSessionId,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId: "call-1",
                  status: "completed",
                  content: [{ type: "content", content: { type: "text", text: "tests pass" } }],
                },
              },
            });
            this.send({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: this.promptSessionId, update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: " world" } } },
            });
            this.send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
          }
        },
      };
      return;
    }
  }
}

function eventSignal(events: AgentEvent[]) {
  const waiters = new Set<{ match(event: AgentEvent): boolean; resolve(event: AgentEvent): void }>();
  return {
    emit(event: AgentEvent): void {
      events.push(event);
      for (const waiter of [...waiters]) {
        if (!waiter.match(event)) continue;
        waiters.delete(waiter);
        waiter.resolve(event);
      }
    },
    wait(match: (event: AgentEvent) => boolean): Promise<AgentEvent> {
      const found = events.find(match);
      if (found) return Promise.resolve(found);
      return new Promise((resolve) => waiters.add({ match, resolve }));
    },
  };
}

async function flushTasks(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  await promise;
}

async function fixture(
  configure?: (process: FakeProcess) => void,
  options: Partial<AntigravityAcpControllerOptions> = {},
) {
  const directory = "/work/agy";
  const processes: FakeProcess[] = [];
  const events: AgentEvent[] = [];
  const signal = eventSignal(events);
  const saved = new Map<string, string>();
  const store = new NativeAcpSessionStore({
    read: async (name) => saved.get(name) ?? null,
    write: async (name, content) => {
      saved.set(name, content);
    },
  });
  await store.load();
  const controller = new AntigravityAcpController({
    store,
    detect: async () => ({ installed: true, binary: "/bin/agy" }),
    spawn: async () => {
      const process = new FakeProcess({ user: "earlier", assistant: "answer" });
      configure?.(process);
      processes.push(process);
      return process;
    },
    emit: (event) => signal.emit(event),
    workspaceExists: async () => true,
    ...options,
  });
  return { controller, directory, processes, events, signal, store, saved };
}

describe("AntigravityAcpController", () => {
  it("gives up on a start step that never finishes and shows why in the chat", async () => {
    const saved = new Map<string, string>();
    const store = new NativeAcpSessionStore({
      read: async (name) => saved.get(name) ?? null,
      write: async (name, content) => {
        saved.set(name, content);
      },
    });
    await store.load();
    let hang = false;
    const controller = new AntigravityAcpController({
      store,
      detect: () => (hang ? new Promise(() => undefined) : Promise.resolve({ installed: true, binary: "/bin/agy" })),
      spawn: async () => new FakeProcess(),
      emit: () => undefined,
      log: () => undefined,
      startStepTimeoutMs: 20,
      workspaceExists: async () => true,
    });
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: "/work/agy",
      agentKind: "antigravity",
      title: "chat",
      isolation: "workspace",
    });

    hang = true;
    await expect(controller.refreshSessionContext(created.id)).rejects.toThrow("agy 설치 확인");
    const notices = (await controller.getTranscript(created.id)).filter((item) => item.kind === "notice");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ tone: "warning" });

    hang = false;
    await controller.refreshSessionContext(created.id);
    const row = (await controller.listSessions()).find((session) => session.id === created.id)!;
    expect(row).toMatchObject({ modelDisplay: "Gemini 4 Neon" });
  });

  it("returns the setup report of a new worktree chat", async () => {
    const { controller } = await fixture();
    const worktree = {
      sourceWorkspace: "/work/agy",
      path: "/work/agy.gajae-worktrees/x",
      branch: "peacock/x",
      managed: true as const,
      createdBranch: true,
    };
    const report = { copyProblems: [{ path: ".env", reason: "failed" }] };
    worktreeMocks.createNativeWorktree.mockResolvedValueOnce({ worktree, branchExisted: false, setup: report });
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: "/work/agy",
      isolation: "worktree",
      agentKind: "antigravity",
      title: "wt",
    });
    expect(created.worktreeSetup).toEqual(report);
    expect(created.workspace).toBe(worktree.path);
    expect((await controller.listSessions()).find((session) => session.id === created.id)?.worktreeSetup).toBeUndefined();
  });

  it("creates a chat, handshakes, streams a turn and answers its approval", async () => {
    const { controller, directory, processes, events, signal } = await fixture();
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      agentKind: "antigravity",
      title: "chat",
      isolation: "workspace",
    });
    expect(created).toMatchObject({ runtime: "antigravity-acp", status: "idle", surfaces: ["chat"], agentKind: "antigravity" });

    await controller.refreshSessionContext(created.id);
    expect(processes).toHaveLength(1);
    expect(events.some((event) => event.type === "session.config")).toBe(true);

    await controller.sendMessage(created.id, { text: "hi", images: [], files: [] });
    const approval = (await signal.wait(
      (event) => event.type === "tool.updated" && event.tool.status === "approval-required",
    )) as Extract<AgentEvent, { type: "tool.updated" }>;
    const tool = approval.tool;
    expect(tool).toMatchObject({
      name: "bash",
      command: "npm test",
      permissionOptions: expect.arrayContaining([expect.objectContaining({ optionId: "allow-once" })]),
    });
    expect(controller.toolDecisionInfo(tool.id, { optionId: "allow-once" })).toMatchObject({ requiresConfirmation: true });

    await controller.resolveToolCall(tool.id, { optionId: "allow-once" });
    await processes[0]!.permissionAnswered;
    expect(processes[0]!.permissionOutcome).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    await signal.wait((event) => event.type === "session.activity" && event.category === "completed");

    const items = await controller.getTranscript(created.id);
    expect(items.some((item) => item.kind === "message" && item.role === "user" && item.content === "hi")).toBe(true);
    expect(items.some((item) => item.kind === "message" && item.role === "assistant" && item.content === "Hello world")).toBe(true);
    expect(items.some((item) => item.kind === "thought" && item.content === "thinking")).toBe(true);
    expect(items.some((item) => item.kind === "tool" && item.status === "completed" && item.output === "tests pass")).toBe(true);
    const row = (await controller.listSessions()).find((session) => session.id === created.id)!;
    expect(row).toMatchObject({ model: "gemini-4-neon", modelDisplay: "Gemini 4 Neon", thinking: "high", mode: "default", status: "idle" });
    expect(processes[0]!.promptText).toContain("hi");
  });

  it("starts with the closest effort the selected model offers", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      agentKind: "antigravity",
      title: "chat",
      launch: { effort: "max" },
      isolation: "workspace",
    });
    await controller.refreshSessionContext(created.id);

    const setEffort = processes[0]!.writes.find(
      (write) =>
        write.method === "session/set_config_option" &&
        (write.params as { configId?: string } | undefined)?.configId === "thought_level",
    );
    expect(setEffort?.params).toMatchObject({ configId: "thought_level", value: "high" });
    const items = await controller.getTranscript(created.id);
    expect(
      items.some(
        (item) => item.kind === "notice" && item.content.includes("max") && item.content.includes("high"),
      ),
    ).toBe(true);
    controller.dispose();
  });

  it("reports no thinking level instead of failing when the model offers none", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      agentKind: "antigravity",
      title: "chat",
      isolation: "workspace",
    });
    await controller.refreshSessionContext(created.id);
    processes[0]!.configAfterSet = CONFIG.filter((option) => option.id !== "thought_level");
    await controller.setSessionConfig(created.id, "model", "gemini-pro-orchestrator");

    await expect(controller.cycleThinking(created.id)).resolves.toBeUndefined();
    expect(
      processes[0]!.writes.some(
        (write) =>
          write.method === "session/set_config_option" &&
          (write.params as { configId?: string } | undefined)?.configId === "thought_level",
      ),
    ).toBe(false);
    controller.dispose();
  });

  it("takes the agent's title while the chat has its default one", async () => {
    const { controller, directory, processes, signal } = await fixture();
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      agentKind: "antigravity",
      title: DEFAULT_SESSION_TITLE,
      isolation: "workspace",
    });
    await controller.refreshSessionContext(created.id);
    const fake = processes[0]!;
    const sendTitle = (title: string) =>
      fake.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-session-1", update: { sessionUpdate: "session_info_update", title } },
      });

    sendTitle("Generated title");
    await signal.wait(
      (event) => event.type === "session.updated" && event.session.title === "Generated title",
    );
    expect(controller.sessionTitle(created.id)).toBe("Generated title");

    await controller.renameSession(created.id, "My title");
    sendTitle("Another generated title");
    await flushTasks();
    expect(controller.sessionTitle(created.id)).toBe("My title");
    controller.dispose();
  });

  it("loads the agent's history after its process ends", async () => {
    const { controller, directory, processes, signal } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const first = processes[0]!;
    first.exit(1);
    await controller.refreshSessionContext(created.id);
    await signal.wait((event) => event.type === "transcript.invalidated");
    expect(processes).toHaveLength(2);
    expect(first.writes.some((message) => message.method === "session/load")).toBe(false);
    expect(processes[1]!.writes.some((message) => message.method === "session/load")).toBe(true);
    const items = await controller.getTranscript(created.id);
    expect(items.some((item) => item.kind === "message" && item.content === "earlier")).toBe(true);
    expect(items.some((item) => item.kind === "message" && item.content === "answer")).toBe(true);
  });

  it("loads a saved session history from a cold controller on refreshSessionContext", async () => {
    const first = await fixture();
    const created = await first.controller.createSession({
      runtime: "antigravity-acp",
      workspace: first.directory,
      isolation: "workspace",
      agentKind: "antigravity",
      title: "chat",
    });
    await first.controller.refreshSessionContext(created.id);
    first.controller.dispose();

    const second = await fixture(undefined, { store: first.store });
    await second.controller.refreshSessionContext(created.id);
    expect(second.processes).toHaveLength(1);
    expect(second.processes[0]!.writes.some((message) => message.method === "session/load")).toBe(true);
    expect(second.events.some((event) => event.type === "transcript.invalidated")).toBe(true);
    const items = await second.controller.getTranscript(created.id);
    expect(items.some((item) => item.kind === "message" && item.content === "earlier")).toBe(true);
    expect(items.some((item) => item.kind === "message" && item.content === "answer")).toBe(true);
    second.controller.dispose();
  });

  it("steers a running turn with a second prompt, ahead of anything already queued", async () => {
    const { controller, directory, processes, signal } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;

    await expect(controller.sendMessage(created.id, { text: "start the work", images: [], files: [] })).resolves.toBe("prompt");
    await expect(controller.queueFollowUp(created.id, { text: "later", images: [], files: [] })).resolves.toBe("prompt");
    expect(process.prompts).toHaveLength(1);

    await expect(controller.steerSession(created.id, { text: "/steer change direction", images: [], files: [] })).resolves.toBe("steer");
    await flushTasks();

    expect(process.cancels).toHaveLength(0);
    expect(process.prompts).toHaveLength(2);
    expect(process.prompts[1]).toContain("change direction");
    expect(process.prompts.join("\n")).not.toContain("/steer");
    expect(await controller.listQueuedMessages(created.id)).toEqual([
      { id: "followUp-0", text: "later", mode: "followUp", label: "later" },
    ]);
    const users = async () => (await controller.getTranscript(created.id))
      .filter((item) => item.kind === "message" && item.role === "user")
      .map((item) => (item.kind === "message" ? item.content : ""));
    expect(await users()).toEqual(["start the work"]);

    process.background("after-steer", "on it");
    await signal.wait(
      (event) => event.type === "transcript.appended" && event.item.kind === "message" && event.item.role === "user" && event.item.content === "change direction",
    );
    expect(await users()).toEqual(["start the work", "change direction"]);
    const contents = (await controller.getTranscript(created.id))
      .flatMap((item) => (item.kind === "message" ? [item.content] : []));
    expect(contents.indexOf("change direction")).toBeLessThan(contents.indexOf("on it"));

    process.finishPrompt();
    await flushTasks();
    expect((await controller.listSessions()).find((session) => session.id === created.id)?.status).toBe("running");
    expect((await controller.getTranscript(created.id)).some(
      (item) => item.kind === "message" && item.role === "user" && item.content === "later",
    )).toBe(false);

    process.finishPrompt();
    await signal.wait(
      (event) => event.type === "transcript.appended" && event.item.kind === "message" && event.item.role === "user" && event.item.content === "later",
    );
    process.finishPrompt();
    await signal.wait((event) => event.type === "session.activity" && event.category === "completed");
    expect((await controller.getTranscript(created.id)).some((item) => item.kind === "notice" && item.tone === "warning")).toBe(false);
  });

  it("delivers a steer agy has not taken up yet as the next turn when flushed", async () => {
    const { controller, directory, processes, signal } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;

    await controller.sendMessage(created.id, { text: "start the work", images: [], files: [] });
    await controller.steerSession(created.id, { text: "/steer change direction", images: [], files: [] });
    await flushTasks();
    expect(process.prompts).toHaveLength(2);

    await expect(controller.flushQueuedNow(created.id)).resolves.toBe(true);
    expect(process.cancels).toHaveLength(1);
    await signal.wait(
      (event) => event.type === "transcript.appended" && event.item.kind === "message" && event.item.role === "user" && event.item.content === "change direction",
    );
    expect(process.prompts).toHaveLength(3);
    expect(process.prompts[2]).toContain("change direction");
    expect((await controller.listSessions()).find((session) => session.id === created.id)?.status).toBe("running");
    expect((await controller.getTranscript(created.id)).filter(
      (item) => item.kind === "message" && item.role === "user" && item.content === "change direction",
    )).toHaveLength(1);
  });

  it("strips the composer's /steer command from a message sent to an idle chat", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;

    await expect(controller.sendMessage(created.id, { text: "/steer fix the test", images: [], files: [] })).resolves.toBe("prompt");
    expect(process.prompts).toHaveLength(1);
    expect(process.prompts[0]).toContain("fix the test");
    expect(process.prompts[0]).not.toContain("/steer");
    expect(process.cancels).toHaveLength(0);
    const items = await controller.getTranscript(created.id);
    expect(items.some((item) => item.kind === "message" && item.role === "user" && item.content === "fix the test")).toBe(true);
  });

  it("sends the CLI's own /compact command", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;

    await controller.compactSession(created.id);
    expect(process.prompts).toHaveLength(1);
    expect(process.prompts[0]).toContain("/compact");
  });

  it("delivers the queued messages when a flush interrupts the turn", async () => {
    const { controller, directory, processes, signal } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;

    await controller.sendMessage(created.id, { text: "first", images: [], files: [] });
    await expect(controller.sendMessage(created.id, { text: "/queue second", images: [], files: [] })).resolves.toBe("prompt");
    await expect(controller.listQueuedMessages(created.id)).resolves.toEqual([
      { id: "followUp-0", text: "second", mode: "followUp", label: "second" },
    ]);

    await expect(controller.flushQueuedNow(created.id)).resolves.toBe(true);
    await signal.wait(
      (event) => event.type === "transcript.appended" && event.item.kind === "message" && event.item.role === "user" && event.item.content === "second",
    );
    expect(process.cancels).toHaveLength(1);
    expect(process.prompts).toHaveLength(2);
    expect(process.prompts[1]).toContain("second");
    expect(process.prompts.join("\n")).not.toContain("/queue");
    expect(await controller.listQueuedMessages(created.id)).toEqual([]);
  });

  it("drops the queue a user stop leaves behind", async () => {
    const { controller, directory, processes, events } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;

    await controller.sendMessage(created.id, { text: "first", images: [], files: [] });
    await controller.queueFollowUp(created.id, { text: "second", images: [], files: [] });
    await controller.cancelRun(created.id);
    await flushTasks();
    expect(process.cancels).toHaveLength(1);
    expect(process.prompts).toHaveLength(1);
    expect(events.some((event) => event.type === "session.activity")).toBe(false);
    expect(await controller.listQueuedMessages(created.id)).toEqual([]);
    expect((await controller.getTranscript(created.id)).some((item) => item.kind === "notice")).toBe(false);
  });

  it("shows the agent's question form and answers it field by field", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;
    process.elicit = {
      message: "How should I proceed?",
      schema: {
        type: "object",
        properties: {
          strategy: { type: "string", title: "Strategy", enum: ["conservative", "balanced"] },
          tests: { type: "boolean", title: "Run the tests" },
          notes: { type: "string", title: "Notes", description: "Anything else" },
        },
        required: ["strategy", "tests", "notes"],
      },
    };

    await controller.sendMessage(created.id, { text: "plan it", images: [], files: [] });
    const pending = await controller.listPendingQuestions(created.id);
    expect(pending).toHaveLength(3);
    expect(pending[0]).toMatchObject({
      question: "How should I proceed?\nStrategy",
      options: [{ label: "conservative" }, { label: "balanced" }],
      multi: false,
      status: "pending",
      answerable: true,
    });
    expect(pending[1]?.options).toEqual([{ label: "Yes" }, { label: "No" }]);
    expect(pending[2]?.question).toContain("Anything else");

    await controller.answerQuestion(created.id, pending[0]!.id, { selected: ["balanced"] });
    expect((await controller.getTranscript(created.id)).some(
      (item) => item.kind === "question" && item.id === pending[0]!.id && item.status === "answered" && item.answerSummary === "balanced",
    )).toBe(true);
    expect(process.responses.has(900)).toBe(false);

    await controller.answerQuestion(created.id, pending[1]!.id, { selected: ["No"] });
    await controller.answerQuestion(created.id, pending[2]!.id, { selected: [], custom: "be careful" });
    expect(await process.responseFor(900)).toEqual({
      action: "accept",
      content: { strategy: "balanced", tests: false, notes: "be careful" },
    });
    expect(await controller.listPendingQuestions(created.id)).toEqual([]);
  });

  it("keeps a question open when its answer does not fit the form", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;
    process.elicit = {
      message: "How many?",
      schema: { type: "object", properties: { count: { type: "integer", title: "Count" } }, required: ["count"] },
    };

    await controller.sendMessage(created.id, { text: "go", images: [], files: [] });
    const [card] = await controller.listPendingQuestions(created.id);
    await controller.answerQuestion(created.id, card!.id, { selected: [], custom: "two" });
    const rejected = (await controller.getTranscript(created.id)).find((item) => item.kind === "question" && item.id === card!.id);
    expect(rejected).toMatchObject({ status: "rejected", error: "답을 숫자로 입력해 주세요" });
    expect(process.responses.has(900)).toBe(false);

    await controller.answerQuestion(created.id, card!.id, { selected: [], custom: "2" });
    expect(await process.responseFor(900)).toEqual({ action: "accept", content: { count: 2 } });
  });

  it("cancels the question form when the turn is stopped", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;
    process.elicit = {
      message: "Pick",
      schema: { type: "object", properties: { choice: { type: "string", enum: ["a", "b"] } }, required: ["choice"] },
    };

    await controller.sendMessage(created.id, { text: "go", images: [], files: [] });
    const [card] = await controller.listPendingQuestions(created.id);
    await controller.cancelRun(created.id);
    expect(await process.responseFor(900)).toEqual({ action: "cancel" });
    const row = (await controller.getTranscript(created.id)).find((item) => item.kind === "question" && item.id === card!.id);
    expect(row).toMatchObject({ status: "cancelled", answerable: false });
  });

  it("shows a background wake's reply as a settled message and pings it", async () => {
    const { controller, directory, processes, events } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    processes[0]!.background("bg1", "done while you were away");

    const row = (await controller.getTranscript(created.id)).find(
      (item) => item.kind === "message" && item.id.endsWith("bg1"),
    );
    expect(row).toMatchObject({ content: "done while you were away", streaming: false });
    expect(events.some((event) => event.type === "session.activity" && event.category === "message")).toBe(true);
    const listed = (await controller.listSessions()).find((session) => session.id === created.id)!;
    expect(listed.unread).toBe(true);
  });

  it("settles a permission card the agent abandoned when its turn ended", async () => {
    const { controller, directory, processes, signal } = await fixture((process) => {
      process.abandonPermission = true;
    });
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    await controller.sendMessage(created.id, { text: "hi", images: [], files: [] });
    await signal.wait((event) => event.type === "session.activity" && event.category === "completed");

    const tool = (await controller.getTranscript(created.id)).find((item) => item.kind === "tool");
    expect(tool).toMatchObject({ status: "cancelled" });
    await expect(controller.resolveToolCall(tool!.id, { optionId: "allow-once" })).rejects.toThrow("No pending permission");
    expect(processes[0]!.responses.get(100)).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it("says a turn stopped at its limit instead of reporting it done", async () => {
    const { controller, directory, processes, events } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;

    await controller.sendMessage(created.id, { text: "do the long job", images: [], files: [] });
    process.finishPrompt("max_turn_requests");
    await flushTasks();

    expect(events.some((event) => event.type === "session.activity" && event.category === "completed")).toBe(false);
    expect(events.some((event) => event.type === "session.activity" && event.category === "message")).toBe(true);
    const notice = (await controller.getTranscript(created.id)).find((item) => item.kind === "notice");
    expect(notice?.content).toContain("요청 수");
    const listed = (await controller.listSessions()).find((session) => session.id === created.id)!;
    expect(listed.status).toBe("idle");
    expect(listed.unread).toBe(true);
  });

  it("marks a refused turn as failed with an explanation", async () => {
    const { controller, directory, processes, events } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;

    await controller.sendMessage(created.id, { text: "do something", images: [], files: [] });
    process.finishPrompt("refusal");
    await flushTasks();

    expect(events.some((event) => event.type === "session.activity" && event.category === "failed")).toBe(true);
    const notice = (await controller.getTranscript(created.id)).find((item) => item.kind === "notice");
    expect(notice?.content).toContain("거부");
    const listed = (await controller.listSessions()).find((session) => session.id === created.id)!;
    expect(listed.status).toBe("failed");
  });

  it("marks a turn that ended without a closing message", async () => {
    const { controller, directory, processes, events } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;

    await controller.sendMessage(created.id, { text: "just tools, no words", images: [], files: [] });
    process.finishPrompt();
    await flushTasks();

    expect(events.some((event) => event.type === "session.activity" && event.category === "completed")).toBe(true);
    const notice = (await controller.getTranscript(created.id)).find((item) => item.kind === "notice");
    expect(notice?.content).toContain("마무리 메시지");
  });

  it("keeps the chat usable when the agent no longer has its conversation", async () => {
    const { controller, directory, processes, signal } = await fixture((process) => {
      process.failLoad = true;
    });
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    expect(processes[0]!.writes.some((message) => message.method === "session/new")).toBe(true);
    processes[0]!.exit(1);

    await controller.refreshSessionContext(created.id);
    await signal.wait((event) => event.type === "transcript.invalidated");
    expect(processes[1]!.writes.some((message) => message.method === "session/new")).toBe(true);
    const items = await controller.getTranscript(created.id);
    expect(items.some((item) => item.kind === "notice" && item.content.includes("새 대화로"))).toBe(true);

    await controller.sendMessage(created.id, { text: "carry on", images: [], files: [] });
    expect(processes[1]!.prompts[0]).toContain("carry on");
  });

  it("reuses one agy acp process across Antigravity chats", async () => {
    const { controller, directory, processes } = await fixture();
    const first = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      isolation: "workspace",
      agentKind: "antigravity",
      title: "first",
    });
    const second = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      isolation: "workspace",
      agentKind: "antigravity",
      title: "second",
    });
    await controller.refreshSessionContext(first.id);
    await controller.refreshSessionContext(second.id);
    expect(processes).toHaveLength(1);
    const process = processes[0]!;
    expect(process.writes.filter((message) => message.method === "session/new")).toHaveLength(2);
    process.holdPrompts = true;
    await controller.sendMessage(first.id, { text: "first turn", images: [], files: [] });
    await controller.sendMessage(second.id, { text: "second turn", images: [], files: [] });
    expect(process.prompts).toHaveLength(2);
    expect(process.prompts[0]).toContain("first turn");
    expect(process.prompts[1]).toContain("second turn");
    process.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-session-2",
        update: { sessionUpdate: "agent_message_chunk", messageId: "only-second", content: { type: "text", text: "second reply" } },
      },
    });
    const firstItems = await controller.getTranscript(first.id);
    const secondItems = await controller.getTranscript(second.id);
    expect(secondItems.some((item) => item.kind === "message" && item.content === "second reply")).toBe(true);
    expect(firstItems.some((item) => item.kind === "message" && item.content === "second reply")).toBe(false);
    process.finishPrompt();
    process.finishPrompt();
    await flushTasks();
    controller.dispose();
  });

  it("prewarms agy acp before an Antigravity chat opens", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      isolation: "workspace",
      agentKind: "antigravity",
      title: "chat",
    });
    await controller.prewarm();
    expect(processes).toHaveLength(1);
    const process = processes[0]!;
    expect(process.writes.filter((message) => message.method === "initialize")).toHaveLength(1);
    expect(process.writes.some((message) => message.method === "session/list")).toBe(true);
    expect(process.writes.some((message) => message.method === "session/new")).toBe(false);
    await controller.refreshSessionContext(created.id);
    expect(processes).toHaveLength(1);
    expect(process.writes.filter((message) => message.method === "initialize")).toHaveLength(1);
    expect(process.writes.some((message) => message.method === "session/new")).toBe(true);
    controller.dispose();
  });

  it("keeps the shared agy acp process open for another chat", async () => {
    const { controller, directory, processes } = await fixture();
    const first = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      isolation: "workspace",
      agentKind: "antigravity",
      title: "first",
    });
    const second = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      isolation: "workspace",
      agentKind: "antigravity",
      title: "second",
    });
    await controller.refreshSessionContext(first.id);
    await controller.refreshSessionContext(second.id);
    expect(processes).toHaveLength(1);
    const process = processes[0]!;
    await controller.deleteSession(first.id);
    process.holdPrompts = true;
    await controller.sendMessage(second.id, { text: "still here", images: [], files: [] });
    expect(processes).toHaveLength(1);
    expect(process.prompts.at(-1)).toContain("still here");
    process.finishPrompt();
    await flushTasks();
    controller.dispose();
  });

  it("asks agy to use its own file and terminal tools and keeps the chat across a restart", async () => {
    const { controller, directory, processes, store, saved } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const init = processes[0]!.writes.find((message) => message.method === "initialize") as { params: Record<string, unknown> };
    expect(init.params.clientCapabilities).toEqual({
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      elicitation: { form: {} },
    });
    await store.flushed();
    const persisted = JSON.parse(saved.get("antigravity-acp-sessions.json")!) as { sessions: { id: string; acpSessionId?: string }[] };
    expect(persisted.sessions).toEqual([expect.objectContaining({ id: created.id, acpSessionId: "acp-session-1", workspace: directory })]);
    const reloaded = new NativeAcpSessionStore({ read: async (name) => saved.get(name) ?? null, write: async () => undefined });
    await reloaded.load();
    expect(reloaded.get(created.id)).toMatchObject({ title: "chat", acpSessionId: "acp-session-1" });
  });

  it("suppresses per-chunk replay events during session/load and invalidates once at the end", async () => {
    const { controller, directory, processes, events } = await fixture((process) => {
      process.replayUpdates = [
        { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: "hi" } },
        { sessionUpdate: "agent_thought_chunk", messageId: "t1", content: { type: "text", text: "think " } },
        { sessionUpdate: "agent_thought_chunk", messageId: "t1", content: { type: "text", text: "more" } },
        { sessionUpdate: "tool_call", toolCallId: "c1", title: "Read", name: "read", status: "in_progress" },
        { sessionUpdate: "tool_call_update", toolCallId: "c1", status: "completed", content: [{ type: "content", content: { type: "text", text: "ok" } }] },
        { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "hello " } },
        { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "world" } },
        { sessionUpdate: "plan", entries: [{ content: "step 1", status: "completed" }] },
      ];
    });
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    processes[0]!.exit(0);
    await flushTasks();
    events.length = 0;

    await controller.refreshSessionContext(created.id);

    const replayNoise = events.filter((event) =>
      event.type === "message.delta" ||
      event.type === "thought.delta" ||
      event.type === "tool.updated" ||
      event.type === "plan.updated" ||
      event.type === "transcript.appended",
    );
    expect(replayNoise).toEqual([]);
    expect(events.filter((event) => event.type === "transcript.invalidated")).toHaveLength(1);
    const items = await controller.getTranscript(created.id);
    expect(items.find((item) => item.kind === "thought")?.content).toBe("think more");
    expect(items.find((item) => item.kind === "tool")).toMatchObject({ status: "completed", output: "ok" });
    expect(items.find((item) => item.kind === "message" && item.role === "assistant")).toMatchObject({ content: "hello world" });
    expect(items.find((item) => item.kind === "plan")).toMatchObject({ entries: [{ content: "step 1", status: "completed" }] });
  });

  it("rejects creating a chat for a workspace that is not an existing folder", async () => {
    const { controller, directory } = await fixture(undefined, { workspaceExists: async () => false });
    await expect(
      controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" }),
    ).rejects.toThrow("Workspace must be an existing folder");
  });

  it("relays fs and terminal client requests when providers are configured", async () => {
    const readTextFile = vi.fn(async () => "one\ntwo\nthree");
    const writeTextFile = vi.fn(async () => undefined);
    const output = { output: "done", truncated: false };
    const waitForExit = vi.fn(async () => ({ exitCode: 0, signal: null }));
    const kill = vi.fn(async () => undefined);
    const release = vi.fn(async () => undefined);
    const create = vi.fn(() => ({ output: () => output, waitForExit, kill, release }));
    const { controller, directory, processes } = await fixture(undefined, {
      fs: { readTextFile, writeTextFile },
      terminal: { create },
    });
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      isolation: "workspace",
      agentKind: "antigravity",
      title: "chat",
    });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    expect(process.writes.find((write) => write.method === "initialize")).toMatchObject({
      params: {
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
          elicitation: { form: {} },
        },
      },
    });
    process.send({ jsonrpc: "2.0", id: 950, method: "fs/read_text_file", params: { path: "/tmp/a.txt", line: 2, limit: 2 } });
    expect(await process.responseFor(950)).toEqual({ content: "two\nthree" });
    process.send({ jsonrpc: "2.0", id: 951, method: "fs/write_text_file", params: { path: "/tmp/a.txt", content: "hi" } });
    expect(await process.responseFor(951)).toEqual({});
    expect(writeTextFile).toHaveBeenCalledWith("/tmp/a.txt", "hi");
    process.send({
      jsonrpc: "2.0",
      id: 952,
      method: "terminal/create",
      params: {
        command: "echo",
        args: ["hi"],
        cwd: "/tmp/work",
        env: [{ name: "FOO", value: "bar" }],
        outputByteLimit: 64,
      },
    });
    const createdTerminal = await process.responseFor(952);
    const terminalId =
      createdTerminal && typeof createdTerminal === "object" && "terminalId" in createdTerminal && typeof createdTerminal.terminalId === "string"
        ? createdTerminal.terminalId
        : "";
    expect(terminalId).not.toBe("");
    expect(create).toHaveBeenCalledWith({
      command: "echo",
      args: ["hi"],
      cwd: "/tmp/work",
      env: { FOO: "bar" },
      outputByteLimit: 64,
    });
    process.send({ jsonrpc: "2.0", id: 953, method: "terminal/output", params: { terminalId } });
    expect(await process.responseFor(953)).toEqual(output);
    process.send({ jsonrpc: "2.0", id: 954, method: "terminal/wait_for_exit", params: { terminalId } });
    expect(await process.responseFor(954)).toEqual({ exitCode: 0, signal: null });
    process.send({ jsonrpc: "2.0", id: 955, method: "terminal/kill", params: { terminalId } });
    expect(await process.responseFor(955)).toEqual({});
    process.send({ jsonrpc: "2.0", id: 956, method: "terminal/release", params: { terminalId } });
    expect(await process.responseFor(956)).toEqual({});
    expect(kill).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("reads projected transcript body artifacts for an Antigravity chat", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      isolation: "workspace",
      agentKind: "antigravity",
      title: "chat",
    });
    await controller.refreshSessionContext(created.id);
    const longCommand = "x".repeat(2000);
    processes[0]!.send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "acp-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-artifact",
          name: "bash",
          status: "completed",
          rawInput: { command: longCommand },
          rawOutput: `${longCommand} output`,
        },
      },
    });
    const items = await controller.getTranscript(created.id);
    const tool = items.find((item) => item.kind === "tool");
    if (!tool || tool.kind !== "tool") throw new Error("missing tool row");
    const projected = projectTranscriptItemForDelivery(tool);
    if (projected.kind !== "tool" || !projected.inputArtifactId) throw new Error("missing projected artifact");
    await expect(controller.readArtifact(created.id, projected.inputArtifactId)).resolves.toEqual({
      artifactId: projected.inputArtifactId,
      text: longCommand,
      complete: true,
      totalBytes: 2000,
    });
    await expect(controller.readArtifact(created.id, "bad id")).rejects.toThrow("Invalid artifact id");
    await expect(controller.readArtifact("missing", "artifact")).rejects.toThrow("Unknown session: missing");
    await expect(controller.readArtifact(created.id, "missing-artifact")).rejects.toThrow("Artifact not found: missing-artifact");
  });

  it("refuses to create chats before its store has loaded", async () => {
    const store = new NativeAcpSessionStore({ read: async () => { throw new Error("disk"); }, write: async () => undefined });
    await expect(store.load()).rejects.toThrow("disk");
    expect(() => store.create({ title: "x", workspace: "/work" })).toThrow("refusing to overwrite");
  });

  it("runs GJC chats with runtime gjc, modelPreset, excludeGjcState, fork, and remote delete", async () => {
    worktreeMocks.excludeGjcState.mockClear();
    const saved = new Map<string, string>();
    const store = new NativeAcpSessionStore(
      {
        read: async (name) => saved.get(name) ?? null,
        write: async (name, content) => {
          saved.set(name, content);
        },
      },
      undefined,
      GJC_ACP_STORE_CONFIG,
    );
    await store.load();
    const events: AgentEvent[] = [];
    const processes: FakeProcess[] = [];
    const controller = new AntigravityAcpController({
      store,
      profile: GJC_ACP_PROFILE,
      detect: async () => ({ installed: true, binary: "/usr/local/bin/gjc" }),
      spawn: async () => {
        const proc = new FakeProcess();
        processes.push(proc);
        return proc;
      },
      emit: (event) => events.push(event),
      workspaceExists: async () => true,
    });
    const created = await controller.createSession({
      runtime: "gjc",
      agentKind: "gjc",
      workspace: "/tmp/gjc-project",
      isolation: "workspace",
      title: "GJC 세션",
      modelPreset: "gemini-4-carbon",
    });
    expect(created).toMatchObject({
      runtime: "gjc",
      agentKind: "gjc",
      accent: "#ff8a34",
      title: "GJC 세션",
      workspace: "/tmp/gjc-project",
      capabilities: expect.objectContaining({
        send: true,
        fork: true,
        modelConfig: true,
        thinking: true,
        goal: false,
        sideQuestion: false,
        suggestion: false,
      }),
    });
    expect(created.id.startsWith("gjc-")).toBe(true);
    expect(worktreeMocks.excludeGjcState).toHaveBeenCalledWith("/tmp/gjc-project");
    expect(controller.sessionOfTool(`${created.id}:call-1`)).toBe(created.id);

    await controller.refreshSessionContext(created.id);
    const proc = processes[0]!;
    expect(proc.writes).toContainEqual(
      expect.objectContaining({
        method: "session/set_config_option",
        params: { sessionId: "acp-session-1", configId: "model", value: "gemini-4-carbon" },
      }),
    );

    const forked = await controller.forkSession({ sourceSessionId: created.id, title: "분기 세션" });
    expect(forked).toMatchObject({
      runtime: "gjc",
      agentKind: "gjc",
      parentId: created.id,
      title: "분기 세션",
    });
    expect(proc.writes).toContainEqual(
      expect.objectContaining({
        method: "session/fork",
        params: { sessionId: "acp-session-1", cwd: "/tmp/gjc-project" },
      }),
    );

    await controller.deleteSession(created.id);
    expect(proc.writes).toContainEqual(
      expect.objectContaining({
        method: "session/delete",
        params: { sessionId: "acp-session-1" },
      }),
    );
    expect(saved.has("gjc-acp-sessions.json")).toBe(true);
    controller.dispose();
  });
});
