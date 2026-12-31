import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "../../shared/agent-contract";
import { DEFAULT_SESSION_TITLE } from "../../shared/session-title";
import type { AcpProcess } from "./tauri-acp-client";
import { AntigravityAcpController, GJC_ACP_PROFILE, type AntigravityAcpControllerOptions } from "./tauri-acp-controller";
import { projectTranscriptItemForDelivery } from "../../shared/transcript-body-preview";
import { GJC_ACP_STORE_CONFIG, NativeAcpSessionStore } from "./tauri-acp-store";
import { registerAcpDelegationPort, type AcpDelegationPort, type AcpTurnReport } from "./acp-delegation";
import type { NativeCommandRulesStore } from "./command-rules-store";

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
  newSessionError?: string;
  newSessionErrorCode = -32603;
  newSessionErrorTimes = Infinity;
  newSessionConfig: unknown[] = CONFIG;
  setConfigError?: string;
  loadConfig: unknown[] = CONFIG;
  abandonPermission = false;
  failSetMode = false;
  holdSetMode = false;
  private heldSetMode: string | number | undefined;
  cancelAnswer: string | Error = "cancelled";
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

  releaseSetMode(): void {
    this.send({ jsonrpc: "2.0", id: this.heldSetMode, result: {} });
  }

  failPrompt(message: string): void {
    const pending = this.pendingPrompts.shift();
    if (!pending) return;
    this.send({ jsonrpc: "2.0", id: pending.id, error: { code: -32603, message } });
  }

  update(update: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: this.lastSessionId, update } });
  }

  askPermission(
    id: number,
    toolCall: Record<string, unknown>,
    kinds = ["allow_once", "allow_always", "reject_once", "reject_always"],
    names = kinds,
  ): void {
    this.send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId: this.lastSessionId,
        toolCall,
        options: kinds.map((kind, index) => ({
          optionId: `${kind.replace("_", "-")}${kinds.indexOf(kind) === index ? "" : `-${index}`}`,
          name: names[index],
          kind,
        })),
      },
    });
  }

  sent(method: string): Record<string, unknown>[] {
    return this.writes.filter((message) => message.method === method).map((message) => message.params as Record<string, unknown>);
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
    if (method === "session/new" && this.newSessionError && this.newSessionErrorTimes-- > 0) {
      this.send({ jsonrpc: "2.0", id, error: { code: this.newSessionErrorCode, message: this.newSessionError } });
      return;
    }
    if (method === "session/new") {
      const sessionId = `acp-session-${this.nextSession++}`;
      this.lastSessionId = sessionId;
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { sessionId, configOptions: this.newSessionConfig } });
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
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { configOptions: this.loadConfig } });
      return;
    }
    if (method === "session/set_config_option" && this.setConfigError) {
      this.send({ jsonrpc: "2.0", id, error: { code: -32602, message: this.setConfigError } });
      return;
    }
    if (method === "session/set_config_option") {
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { configOptions: this.configAfterSet } });
      return;
    }
    if (method === "session/set_mode") {
      if (id === undefined) return;
      if (this.holdSetMode) this.heldSetMode = id;
      else if (this.failSetMode) this.send({ jsonrpc: "2.0", id, error: { code: -32602, message: "unknown mode" } });
      else this.send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "session/cancel") {
      this.cancels.push(params);
      while (this.pendingPrompts.length > 0) {
        if (typeof this.cancelAnswer === "string") this.finishPrompt(this.cancelAnswer);
        else this.failPrompt(this.cancelAnswer.message);
      }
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
      branch: "themis/x",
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
    expect(controller.toolDecisionInfo(tool.id, { optionId: "allow-once" })).toMatchObject({ requiresConfirmation: true, once: true });
    expect(controller.toolDecisionInfo(tool.id, { optionId: "allow-once", rule: { prefix: "npm" } })).toMatchObject({ once: false });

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

  it("tells the agent both the saved copy and the original of an attached file", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      agentKind: "antigravity",
      title: "chat",
      isolation: "workspace",
    });
    const file = { id: "f", name: "ideas.md", mimeType: "text/markdown", size: 3, nativePath: "/data/attachments/ideas.md" };
    await controller.sendMessage(created.id, {
      text: "look",
      images: [],
      files: [{ ...file, originalPath: "/Users/me/Desktop/ideas.md" }, { ...file, id: "g" }],
    });
    const blocks = processes[0]!.sent("session/prompt")[0]!.prompt as Array<{ type: string; text?: string }>;
    expect(blocks.map(({ type }) => type)).toEqual(["text", "resource_link", "resource_link", "text"]);
    expect(blocks[3]!.text).toContain('- "/Users/me/Desktop/ideas.md"\n  Saved copy: "/data/attachments/ideas.md"');
    expect(blocks[3]!.text!.match(/^- /gmu)).toHaveLength(1);
  });

  it.each([
    ["with text", "문서 확인해봐", '문서 확인해봐\n\n<local-files>\n- "ideas.md"\n</local-files>'],
    ["without text", "", '<local-files>\n- "ideas.md"\n</local-files>'],
  ])("records the attached file on the user row of a message %s", async (_label, text, content) => {
    const { controller, directory } = await fixture();
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      agentKind: "antigravity",
      title: "chat",
      isolation: "workspace",
    });
    await controller.sendMessage(created.id, {
      text,
      images: [],
      files: [{ id: "f", name: "ideas.md", mimeType: "text/markdown", size: 3, nativePath: "/data/attachments/ideas.md" }],
    });
    const rows = await controller.getTranscript(created.id);
    expect(rows.find((item) => item.kind === "message" && item.role === "user")).toMatchObject({ content });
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
    process.update({ sessionUpdate: "usage_update", used: 508_038, size: 1_000_000 });

    await controller.compactSession(created.id);
    expect(process.prompts).toHaveLength(1);
    expect(process.prompts[0]).toContain("/compact");
    await controller.compactSession(created.id);
    expect(process.prompts).toHaveLength(1);

    const during = (await controller.listSessions()).find((session) => session.id === created.id);
    expect(during?.phase).toBe("compacting");
    expect(during?.liveStatus?.activity).toBe("세션 context 압축 중");

    process.finishPrompt("end_turn");
    await flushTasks();

    const after = (await controller.listSessions()).find((session) => session.id === created.id);
    expect(after?.phase).toBeUndefined();
    expect(after?.usagePercent).toBeUndefined();
    expect(after?.liveStatus?.contextPercent).toBeUndefined();
    const items = await controller.getTranscript(created.id);
    expect(items.some((item) => item.kind === "notice" && item.content.includes("마무리 메시지 없이"))).toBe(false);
    expect(items).toContainEqual(
      expect.objectContaining({
        kind: "compaction",
        tokensBefore: 508_038,
        summary: "",
      }),
    );
  });

  it("keeps updated usage when /compact emits usage_update and skips compaction card on failure", async () => {
    const { controller, directory, processes } = await fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
    await controller.refreshSessionContext(created.id);
    const process = processes[0]!;
    process.holdPrompts = true;
    process.update({ sessionUpdate: "usage_update", used: 400_000, size: 1_000_000 });

    await controller.sendMessage(created.id, { text: "/compact", images: [], files: [] });
    process.update({ sessionUpdate: "usage_update", used: 20_000, size: 1_000_000 });
    process.finishPrompt("end_turn");
    await flushTasks();

    const after = (await controller.listSessions()).find((session) => session.id === created.id);
    expect(after?.phase).toBeUndefined();
    expect(after?.usagePercent).toBe(2);
    expect(after?.liveStatus?.contextTokens).toBe(20_000);
    expect(await controller.getTranscript(created.id)).toContainEqual(
      expect.objectContaining({ kind: "compaction", tokensBefore: 400_000 }),
    );

    await controller.compactSession(created.id);
    process.failPrompt("compact error");
    await flushTasks();
    const afterFail = await controller.getTranscript(created.id);
    expect(afterFail.filter((item) => item.kind === "compaction")).toHaveLength(1);
    expect((await controller.listSessions()).find((session) => session.id === created.id)?.usagePercent).toBe(2);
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

  describe("a system message the model made up", () => {
    const invented =
      "user\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system.\n\n<SYSTEM_MESSAGE>\nCommand exited with code 0.\n</SYSTEM_MESSAGE>";
    const open = async (configure?: (process: FakeProcess) => void) => {
      const made = await fixture(configure);
      const created = await made.controller.createSession({ runtime: "antigravity-acp", workspace: made.directory, isolation: "workspace", agentKind: "antigravity", title: "chat" });
      await made.controller.refreshSessionContext(created.id);
      const answer = async () =>
        (await made.controller.getTranscript(created.id)).flatMap((item) =>
          item.kind === "message" && item.role === "assistant" ? [item.content] : [],
        );
      return { ...made, created, answer };
    };

    it("stays out of a streaming answer, and a held back word returns when the turn ends", async () => {
      const { controller, processes, events, created, answer } = await open();
      const process = processes[0]!;
      process.holdPrompts = true;
      await controller.sendMessage(created.id, { text: "go", images: [], files: [] });
      process.background("m1", "waiting ");
      for (const letter of invented) process.background("m1", letter);
      expect(await answer()).toEqual(["waiting "]);
      process.background("m1", "\nask the user");
      process.finishPrompt();
      await flushTasks();
      expect(await answer()).toEqual(["waiting \nask the user"]);
      expect(JSON.stringify(events)).not.toContain("SYSTEM_MESSAGE");
      controller.dispose();
    });

    it("is taken back from a reply that arrives outside a turn", async () => {
      const { controller, processes, events, answer } = await open();
      processes[0]!.background("m1", "waiting user");
      processes[0]!.background("m1", invented.slice("user".length));
      expect(await answer()).toEqual(["waiting "]);
      expect(events).toContainEqual(expect.objectContaining({ type: "message.updated", message: expect.objectContaining({ content: "waiting " }) }));
      controller.dispose();
    });

    it("is gone when an old chat is loaded again", async () => {
      const { controller, processes, created, answer } = await open((process) => {
        process.replayUpdates = [
          { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: `waiting ${invented}` } },
        ];
      });
      processes[0]!.exit(0);
      await flushTasks();
      await controller.refreshSessionContext(created.id);
      expect(await answer()).toEqual(["waiting "]);
      controller.dispose();
    });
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

describe("GJC model preset", () => {
  const presetConfig = (currentValue: string) => [
    { id: "model", name: "Model", category: "model", type: "select" as const, currentValue, options: ["astra", "go"].map((value) => ({ value, name: value })) },
  ];
  const missing = 'Internal error: Unknown model profile "nope". Available profiles: astra, go';

  async function gjc(configured: string, rejected: Record<string, string> = {}, arrange?: (process: FakeProcess) => void) {
    const setting = { preset: configured };
    const roleModels = {
      snapshot: vi.fn(async (_session: unknown, scope: "session" | "global", preset: string | undefined) => ({ scope, activePreset: preset ?? null }) as never),
      setSessionRole: vi.fn(async () => undefined),
      changeDefaults: vi.fn(async () => undefined),
      warm: vi.fn(),
    };
    const presets: (string | undefined)[] = [];
    const made: FakeProcess[] = [];
    const store = new NativeAcpSessionStore({ read: async () => null, write: async () => undefined }, undefined, GJC_ACP_STORE_CONFIG);
    await store.load();
    const base = await fixture(undefined, {
      store,
      presetRetryDelayMs: 0,
      profile: { ...GJC_ACP_PROFILE, defaultModelPreset: async () => setting.preset, roleModels },
      spawn: async (_sessionId, _cwd, _readOnly, preset) => {
        const process = new FakeProcess();
        presets.push(preset);
        if (preset && rejected[preset]) process.newSessionError = rejected[preset];
        if (preset) process.newSessionConfig = presetConfig(preset);
        if (preset) arrange?.(process);
        made.push(process);
        return process;
      },
    });
    const open = async (input: { modelPreset?: string } = {}) => {
      const created = await base.controller.createSession({ runtime: "gjc", agentKind: "gjc", workspace: "/work/gjc", isolation: "workspace", title: "chat", ...input });
      await base.controller.refreshSessionContext(created.id);
      return created.id;
    };
    const notices = async (id: string) =>
      (await base.controller.getTranscript(id)).flatMap((item) => (item.kind === "notice" ? [JSON.stringify(item)] : []));
    const picked = (process: FakeProcess) => process.sent("session/set_config_option").map((params) => params.value);
    return { ...base, store, setting, presets, made, open, notices, picked, roleModels };
  }

  it("starts GJC on the saved preset and leaves the model it opened with alone", async () => {
    const { controller, presets, made, open, notices, picked } = await gjc("astra");
    const id = await open();
    await open();
    expect(presets).toEqual(["astra"]);
    expect(picked(made[0]!)).toEqual([]);
    expect(await notices(id)).toEqual([]);
    controller.dispose();
  });

  it("puts a new chat on the preset asked for, or on the one saved since GJC started", async () => {
    const { controller, setting, presets, made, open, picked } = await gjc("astra");
    await open();
    await open({ modelPreset: "go" });
    setting.preset = "go";
    await open();
    expect(presets).toEqual(["astra"]);
    expect(picked(made[0]!)).toEqual(["go", "go"]);
    controller.dispose();
  });

  it("opens on GJC's own model and says why when it refuses the preset", async () => {
    const { controller, presets, made, open, notices } = await gjc("nope", { nope: missing });
    const kill = vi.spyOn(FakeProcess.prototype, "kill");
    const id = await open();
    expect(presets).toEqual(["nope", undefined]);
    expect(made[1]!.sent("session/new")).toHaveLength(1);
    const shown = await notices(id);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("'nope'");
    expect(shown[0]).toContain("Unknown model profile");
    expect(shown[0]).not.toContain("Available profiles");
    await open();
    expect(presets).toEqual(["nope", undefined]);
    kill.mockRestore();
    controller.dispose();
  });

  it("stays quiet when the refused preset is only the built-in default", async () => {
    const { controller, presets, open, notices } = await gjc("codex-medium", {
      "codex-medium": 'Internal error: Model profile "codex-medium" requires credentials for: openai-codex. Run /login',
    });
    const id = await open();
    expect(presets).toEqual(["codex-medium", undefined]);
    expect(await notices(id)).toEqual([]);
    controller.dispose();
  });

  it("uses a preset saved after the first one was refused, without moving the chat already open", async () => {
    const { controller, setting, presets, made, open } = await gjc("nope", { nope: missing });
    const first = await open();
    setting.preset = "astra";
    await open();
    expect(presets).toEqual(["nope", undefined, "astra"]);
    await controller.refreshSessionContext(first);
    expect(made[2]!.sent("session/load")).toEqual([]);
    made[1]!.holdPrompts = true;
    await controller.sendMessage(first, { text: "still here", images: [], files: [] });
    expect(made[1]!.prompts).toHaveLength(1);
    controller.dispose();
  });

  it("says why when a running GJC cannot switch to the saved preset", async () => {
    const { controller, setting, made, open, notices } = await gjc("astra");
    await open();
    setting.preset = "eco";
    made[0]!.setConfigError = 'Invalid params: Model profile "eco" default selector did not resolve: x/eco:high';
    const shown = await notices(await open());
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("'eco'");
    expect(shown[0]).toContain("'astra'");
    controller.dispose();
  });

  it("asks again before giving a preset up over credentials GJC could not read yet", async () => {
    const unread = { astra: 'Authentication required: Model preset "astra" has no usable provider credentials.' };
    const once = await gjc("astra", unread, (process) => {
      process.newSessionErrorCode = -32000;
      process.newSessionErrorTimes = 3;
    });
    expect(await once.notices(await once.open())).toEqual([]);
    expect(once.presets).toEqual(["astra"]);
    once.controller.dispose();

    const always = await gjc("astra", unread, (process) => {
      process.newSessionErrorCode = -32000;
    });
    expect(await always.notices(await always.open())).toHaveLength(1);
    expect(always.presets).toEqual(["astra", undefined]);
    expect(always.made[0]!.sent("session/new")).toHaveLength(4);
    always.controller.dispose();
  });

  it("keeps a chat's own role model and puts it back, with the preset's, when the chat is loaded again", async () => {
    const { controller, store, made, open, picked, roleModels } = await gjc("astra", {}, (process) => {
      process.replayUpdates = [];
      process.loadConfig = [...presetConfig("astra"), { ...CONFIG[1]!, currentValue: "high" }];
      process.configAfterSet = [...presetConfig("astra"), { ...CONFIG[1]!, currentValue: "low" }];
    });
    const id = await open();
    expect(await controller.updateModelSettings(id, { type: "role", role: "planner", model: "a/b", thinking: null }, "session")).toEqual({ scope: "session", activePreset: "astra" });
    await controller.updateModelSettings(id, { type: "role", role: "critic", model: "a/c" }, "session");
    await controller.updateModelSettings(id, { type: "role", role: "critic", model: null }, "session");
    expect(store.get(id)?.roleModels).toEqual({ planner: "a/b" });
    expect(roleModels.changeDefaults).not.toHaveBeenCalled();

    made[0]!.exit(0);
    await flushTasks();
    roleModels.setSessionRole.mockClear();
    await controller.refreshSessionContext(id);
    expect(picked(made[1]!)).toEqual(["astra", "high"]);
    expect(roleModels.setSessionRole.mock.calls).toEqual([[{ acpSessionId: "acp-session-1", workspace: "/work/gjc" }, "planner", "a/b"]]);

    await controller.setSessionConfig(id, "model", "astra");
    expect(store.get(id)?.roleModels).toBeUndefined();
    controller.dispose();
  });

  it("says so when a loaded chat's role models cannot be put back", async () => {
    const { controller, made, open, notices, roleModels } = await gjc("astra", {}, (process) => {
      process.replayUpdates = [];
    });
    const id = await open();
    await controller.updateModelSettings(id, { type: "role", role: "planner", model: "a/b" }, "session");
    made[0]!.exit(0);
    await flushTasks();
    roleModels.setSessionRole.mockRejectedValueOnce(new Error("gone"));
    await controller.refreshSessionContext(id);
    expect((await notices(id)).join()).toContain("gone");
    controller.dispose();
  });

  it("sends a default to GJC without touching the chat's own role models", async () => {
    const { controller, store, open, roleModels } = await gjc("astra");
    const id = await open();
    const change = { type: "fallbacks" as const, role: "critic", chain: ["a/b"] };
    await controller.updateModelSettings(id, change, "global");
    expect(roleModels.changeDefaults).toHaveBeenCalledWith({ acpSessionId: "acp-session-1", workspace: "/work/gjc" }, change);
    expect(store.get(id)?.roleModels).toBeUndefined();
    await expect(controller.updateModelSettings(id, change, "session")).rejects.toThrow("하위 에이전트");
    controller.dispose();
  });

  it("does not hide other failures behind a second start", async () => {
    const { controller, presets, open } = await gjc("astra", { astra: "Internal error: broker unavailable" });
    await expect(open()).rejects.toThrow("broker unavailable");
    expect(presets).toEqual(["astra"]);
    controller.dispose();
  });
});

describe("AntigravityAcpController delegation", () => {
  const server = {
    name: "themis",
    command: "/app/themis",
    args: ["--delegate-mcp"],
    env: [{ name: "THEMIS_DELEGATE_SOCKET", value: "/tmp/delegate.sock" }],
  };

  function recordingPort() {
    const asked: string[] = [];
    const reports: AcpTurnReport[] = [];
    const port: AcpDelegationPort = {
      mcpServers: async (sessionId) => {
        asked.push(sessionId);
        return [server];
      },
      turnEnded: (report) => {
        reports.push(report);
      },
    };
    return { port, asked, reports };
  }

  const chat = {
    runtime: "antigravity-acp" as const,
    workspace: "/work/agy",
    isolation: "workspace" as const,
    agentKind: "antigravity" as const,
    title: "chat",
  };
  const conductor = { ...chat, orchestrator: true };
  const prompt = (body: string) => ({ text: body, images: [], files: [] });
  const rules = {
    rulesForWorkspace: async () => [{ tool: "bash", prefix: "npm", decision: "allow", createdAt: "2026-12-28T00:00:00Z" }],
  } as unknown as NativeCommandRulesStore;

  async function reloadedStore(saved: Map<string, string>) {
    const store = new NativeAcpSessionStore({
      read: async (name) => saved.get(name) ?? null,
      write: async (name, content) => {
        saved.set(name, content);
      },
    });
    await store.load();
    return store;
  }

  async function opened(
    delegation?: { access: "read" | "write" },
    options: Partial<AntigravityAcpControllerOptions> = {},
    configure?: (process: FakeProcess) => void,
    launch?: { permissionMode: string },
  ) {
    const recording = recordingPort();
    const made = await fixture(configure, { delegationPort: recording.port, commandRules: rules, ...options });
    const created = await made.controller.createSession(delegation ? { ...chat, delegation, ...(launch ? { launch } : {}) } : conductor);
    await made.controller.refreshSessionContext(created.id);
    const process = made.processes[0]!;
    process.holdPrompts = true;
    return { ...made, ...recording, created, process };
  }

  it("gives a conductor chat the delegation server on new, load and the load after a fork", async () => {
    const first = await opened();
    expect(first.process.sent("session/new")).toEqual([{ cwd: "/work/agy", mcpServers: [server] }]);
    expect(first.asked).toEqual([first.created.id]);
    expect(first.process.sent("session/set_mode")).toEqual([]);

    const fork = await first.controller.forkSession({ sourceSessionId: first.created.id });
    expect(first.process.sent("session/load")).toEqual([
      { sessionId: "acp-session-2", cwd: "/work/agy", mcpServers: [server] },
    ]);
    expect(first.asked).toEqual([first.created.id, fork.id]);

    await first.store.flushed();
    const second = await fixture(undefined, { delegationPort: first.port, store: await reloadedStore(first.saved) });
    await second.controller.refreshSessionContext(first.created.id);
    expect(second.processes[0]!.sent("session/load")).toEqual([
      { sessionId: "acp-session-1", cwd: "/work/agy", mcpServers: [server] },
    ]);
  });

  it("gives no delegation server to a chat that was not started as an orchestrator", async () => {
    const recording = recordingPort();
    const made = await fixture(undefined, { delegationPort: recording.port });
    const created = await made.controller.createSession(chat);
    await made.controller.refreshSessionContext(created.id);
    const fork = await made.controller.forkSession({ sourceSessionId: created.id });
    expect(made.processes[0]!.sent("session/new")).toEqual([{ cwd: "/work/agy", mcpServers: [] }]);
    expect(made.processes[0]!.sent("session/load")).toEqual([{ sessionId: "acp-session-2", cwd: "/work/agy", mcpServers: [] }]);
    expect(recording.asked).toEqual([]);
    expect(created.orchestrator).toBeUndefined();
    expect(fork.orchestrator).toBeUndefined();
    expect(made.store.get(created.id)!.orchestrator).toBeUndefined();
  });

  it("keeps the orchestrator mark on the record, its row, a fork and a reload", async () => {
    const first = await opened();
    expect(first.created.orchestrator).toBe(true);
    const fork = await first.controller.forkSession({ sourceSessionId: first.created.id });
    expect(fork.orchestrator).toBe(true);
    await first.store.flushed();
    const reloaded = await reloadedStore(first.saved);
    expect(reloaded.get(first.created.id)!.orchestrator).toBe(true);
    const second = await fixture(undefined, { delegationPort: first.port, store: reloaded });
    expect(second.controller.rows().filter((row) => row.orchestrator).map((row) => row.id).sort()).toEqual(
      [first.created.id, fork.id].sort(),
    );
  });

  it("never marks a worker as an orchestrator", async () => {
    const recording = recordingPort();
    const made = await fixture(undefined, { delegationPort: recording.port });
    const created = await made.controller.createSession({ ...conductor, delegation: { access: "write" } });
    await made.controller.refreshSessionContext(created.id);
    expect(created.orchestrator).toBeUndefined();
    expect(made.processes[0]!.sent("session/new")).toEqual([{ cwd: "/work/agy", mcpServers: [] }]);
    expect(recording.asked).toEqual([]);
  });

  it("says when a turn starts, before it says how it ended", async () => {
    const order: string[] = [];
    const made = await opened(undefined, {
      delegationPort: {
        mcpServers: async () => [],
        turnStarted: (sessionId) => order.push(`start:${sessionId}`),
        turnEnded: (report) => order.push(`end:${report.sessionId}`),
      },
    });
    await made.controller.sendMessage(made.created.id, prompt("first"));
    await made.controller.queueFollowUp(made.created.id, prompt("second"));
    expect(order).toEqual([`start:${made.created.id}`]);
    made.process.finishPrompt("end_turn");
    await vi.waitFor(() => expect(order).toHaveLength(2));
    made.process.finishPrompt("end_turn");
    await vi.waitFor(() => expect(order).toHaveLength(3));
    expect(order).toEqual([`start:${made.created.id}`, `start:${made.created.id}`, `end:${made.created.id}`]);
  });

  it("opens the chat without delegation tools when they cannot be issued", async () => {
    const log = vi.fn();
    const made = await opened(undefined, {
      log,
      delegationPort: {
        mcpServers: async () => {
          throw new Error("no socket");
        },
        turnEnded: () => undefined,
      },
    });
    expect(made.process.sent("session/new")).toEqual([{ cwd: "/work/agy", mcpServers: [] }]);
    expect(log).toHaveBeenCalled();
  });

  it("waits for the delegation server only as long as a start step", async () => {
    const answerAfter = async (delay: number) => {
      const made = await fixture(undefined, {
        startStepTimeoutMs: 200,
        log: () => undefined,
        delegationPort: {
          mcpServers: () => new Promise((resolve) => setTimeout(() => resolve([server]), delay)),
          turnEnded: () => undefined,
        },
      });
      const created = await made.controller.createSession(conductor);
      await made.controller.refreshSessionContext(created.id);
      return made.processes[0]!.sent("session/new")[0]!.mcpServers;
    };
    expect(await answerAfter(10)).toEqual([server]);
    expect(await answerAfter(600)).toEqual([]);
  });

  it("uses a registered port when no port is passed in", async () => {
    const recording = recordingPort();
    const unregister = registerAcpDelegationPort(recording.port);
    try {
      const made = await fixture();
      const created = await made.controller.createSession(conductor);
      await made.controller.refreshSessionContext(created.id);
      expect(made.processes[0]!.sent("session/new")).toEqual([{ cwd: "/work/agy", mcpServers: [server] }]);
    } finally {
      unregister();
    }
    const after = await fixture();
    const created = await after.controller.createSession(conductor);
    await after.controller.refreshSessionContext(created.id);
    expect(after.processes[0]!.sent("session/new")).toEqual([{ cwd: "/work/agy", mcpServers: [] }]);
  });

  it.each(["read", "write"] as const)("gives a %s worker no tools and keeps the user's mode, also after a restart", async (access) => {
    const first = await opened({ access }, {}, undefined, { permissionMode: "auto" });
    expect(first.process.sent("session/new")).toEqual([{ cwd: "/work/agy", mcpServers: [] }]);
    expect(first.process.sent("session/set_mode").at(-1)).toEqual({ sessionId: "acp-session-1", modeId: "auto" });
    expect(first.asked).toEqual([]);

    await first.store.flushed();
    const second = await fixture(undefined, { delegationPort: first.port, store: await reloadedStore(first.saved) });
    await second.controller.refreshSessionContext(first.created.id);
    expect(second.processes[0]!.sent("session/load")).toEqual([
      { sessionId: "acp-session-1", cwd: "/work/agy", mcpServers: [] },
    ]);
    expect(second.processes[0]!.sent("session/set_mode")).toEqual([{ sessionId: "acp-session-1", modeId: "auto" }]);
    expect(first.asked).toEqual([]);
  });

  it("keeps the worker limits on a forked worker", async () => {
    const made = await opened({ access: "read" });
    const fork = await made.controller.forkSession({ sourceSessionId: made.created.id });
    expect(made.store.get(fork.id)).toMatchObject({ delegationAccess: "read" });
    const forked = made.processes[1]!;
    expect(made.process.sent("session/load")).toEqual([]);
    expect(forked.sent("session/load")).toEqual([{ sessionId: "acp-session-2", cwd: "/work/agy", mcpServers: [] }]);
    await made.controller.sendMessage(fork.id, prompt("look"));
    forked.askPermission(501, { toolCallId: "change-1", kind: "edit" });
    expect(await forked.responseFor(501)).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
  });

  it("sends nothing to a worker whose mode cannot be set", async () => {
    const made = await fixture((process) => {
      process.failSetMode = true;
    });
    const created = await made.controller.createSession({ ...chat, launch: { permissionMode: "auto" }, delegation: { access: "read" } });
    await expect(made.controller.sendMessage(created.id, prompt("go"))).rejects.toThrow("unknown mode");
    await expect(made.controller.sendMessage(created.id, prompt("go"))).rejects.toThrow("unknown mode");
    expect(made.processes.flatMap((process) => process.sent("session/prompt"))).toEqual([]);
  });

  it("holds a worker's first message until its mode is set, also while the chat is already opening", async () => {
    const made = await fixture((process) => {
      process.holdSetMode = true;
    });
    const created = await made.controller.createSession({ ...chat, launch: { permissionMode: "auto" }, delegation: { access: "read" } });
    const opening = made.controller.refreshSessionContext(created.id);
    await vi.waitFor(() => expect(made.processes[0]?.sent("session/set_mode")).toHaveLength(1));
    const sending = made.controller.sendMessage(created.id, prompt("go"));
    await flushTasks();
    await flushTasks();
    expect(made.processes[0]!.sent("session/prompt")).toEqual([]);
    made.processes[0]!.releaseSetMode();
    await vi.waitFor(() => expect(made.processes[0]!.sent("session/set_mode")).toHaveLength(2));
    await flushTasks();
    expect(made.processes[0]!.sent("session/prompt")).toEqual([]);
    made.processes[0]!.releaseSetMode();
    await Promise.all([opening, sending]);
    await vi.waitFor(() => expect(made.processes[0]!.sent("session/prompt")).toHaveLength(1));
  });

  it.each(["edit", "delete", "move"])("rejects a read worker's %s request without asking", async (kind) => {
    const made = await opened({ access: "read" });
    await made.controller.sendMessage(made.created.id, prompt("look"));
    made.process.askPermission(501, { toolCallId: "change-1", title: "Change a.ts", kind });
    expect(await made.process.responseFor(501)).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
    const tool = (await made.controller.getTranscript(made.created.id)).find((item) => item.kind === "tool");
    expect(tool).toMatchObject({ status: "denied" });
    const row = (await made.controller.listSessions()).find((session) => session.id === made.created.id)!;
    expect(row.status).toBe("running");
  });

  async function singleUse(kinds: string[], names: string[]) {
    const made = await opened();
    await made.controller.sendMessage(made.created.id, prompt("work"));
    made.process.askPermission(501, { toolCallId: "run-1", title: "Build", kind: "execute", rawInput: { command: "make" } }, kinds, names);
    await flushTasks();
    const tool = (await made.controller.getTranscript(made.created.id)).find((item) => item.kind === "tool")!;
    return made.controller.toolDecisionInfo(tool.id, { optionId: "allow-once" });
  }

  it.each([
    ["Allow once", true],
    ["allow", true],
    ["Yes", true],
    ["Yes, allow once", true],
    ["Approve Once", true],
    ["Yes, and don't ask again", false],
    ["Allow for this session", false],
    ["Always Allow", false],
    ["Allow once and remember", false],
    ["", false],
  ])("treats an allow_once option named %j as a single use: %s", async (name, once) => {
    await expect(singleUse(["allow_once", "reject_once"], [name, "Reject"])).resolves.toMatchObject({
      requiresConfirmation: true,
      once,
    });
  });

  it("does not trust the kind when two options claim a single use", async () => {
    await expect(
      singleUse(["allow_once", "allow_once", "reject_once"], ["Allow once", "Allow", "Reject"]),
    ).resolves.toMatchObject({ once: false });
  });

  it("remembers the tool kind from an earlier update when the request does not say it", async () => {
    const made = await opened({ access: "read" });
    await made.controller.sendMessage(made.created.id, prompt("look"));
    made.process.update({ sessionUpdate: "tool_call", toolCallId: "change-1", title: "Move a.ts", kind: "move", status: "pending" });
    made.process.askPermission(501, { toolCallId: "change-1" });
    expect(await made.process.responseFor(501)).toEqual({ outcome: { outcome: "selected", optionId: "reject-once" } });
  });

  it("cancels the request instead of storing a lasting rejection when only that is offered", async () => {
    const made = await opened({ access: "read" });
    await made.controller.sendMessage(made.created.id, prompt("look"));
    made.process.askPermission(501, { toolCallId: "change-1", kind: "edit" }, ["allow_once", "reject_always"]);
    expect(await made.process.responseFor(501)).toEqual({ outcome: { outcome: "cancelled" } });
  });

  it.each([{ access: "read" as const }, { access: "write" as const }, undefined])("applies the allow rule for %o", async (delegation) => {
    const made = await opened(delegation);
    await made.controller.sendMessage(made.created.id, prompt("work"));
    made.process.askPermission(501, { toolCallId: "run-1", title: "Test", kind: "execute", rawInput: { command: "npm test" } });
    expect(await made.process.responseFor(501)).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
  });

  it("asks the user about a write worker's edit", async () => {
    const made = await opened({ access: "write" });
    await made.controller.sendMessage(made.created.id, prompt("work"));
    made.process.askPermission(501, { toolCallId: "change-1", kind: "edit" });
    await flushTasks();
    expect(made.process.responses.has(501)).toBe(false);
  });

  it.each([
    ["read", 0],
    ["write", 1],
  ] as const)("lets a %s worker write through the client %i times", async (access, times) => {
    const fs = { readTextFile: vi.fn(async () => ""), writeTextFile: vi.fn(async () => undefined) };
    const made = await opened({ access }, { fs });
    made.process.send({
      jsonrpc: "2.0",
      id: 600,
      method: "fs/write_text_file",
      params: { sessionId: "acp-session-1", path: "/work/agy/a.ts", content: "x" },
    });
    await made.process.responseFor(600);
    expect(fs.writeTextFile).toHaveBeenCalledTimes(times);
    const answer = made.process.writes.find((message) => message.id === 600)!;
    expect("error" in answer).toBe(times === 0);
  });

  it("refuses a delegated worker where the agent has no worker permissions", async () => {
    const saved = new Map<string, string>();
    const store = new NativeAcpSessionStore(
      { read: async () => null, write: async (name, content) => void saved.set(name, content) },
      undefined,
      GJC_ACP_STORE_CONFIG,
    );
    await store.load();
    const made = await fixture(undefined, { store, profile: GJC_ACP_PROFILE });
    await expect(
      made.controller.createSession({ runtime: "gjc", agentKind: "gjc", workspace: "/work/gjc", isolation: "workspace", delegation: { access: "read" } }),
    ).rejects.toThrow("delegated worker");
    expect(store.list()).toEqual([]);
  });

  it("records the worktree made for a worker and refuses one that is not its workspace", async () => {
    const made = await fixture();
    const worktree = { path: "/work/agy-wt", branch: "themis/dlg", sourceWorkspace: "/work/agy", managed: true as const };
    const created = await made.controller.createSession({ ...chat, workspace: "/work/agy-wt", delegation: { access: "write", worktree } });
    expect(created.worktree).toEqual(worktree);
    await expect(
      made.controller.createSession({ ...chat, delegation: { access: "write", worktree } }),
    ).rejects.toThrow("worktree");
    expect(made.store.list()).toHaveLength(1);
  });

  it("reports a finished turn with that turn's answer only", async () => {
    const made = await opened();
    await made.controller.sendMessage(made.created.id, prompt("first"));
    made.process.background("m1", "first answer");
    made.process.finishPrompt("end_turn");
    await vi.waitFor(() => expect(made.reports).toHaveLength(1));
    await made.controller.sendMessage(made.created.id, prompt("second"));
    made.process.background("m2", "second answer");
    made.process.finishPrompt("end_turn");
    await vi.waitFor(() => expect(made.reports).toHaveLength(2));
    expect(made.reports).toEqual([
      { sessionId: made.created.id, outcome: "completed", answer: "first answer" },
      { sessionId: made.created.id, outcome: "completed", answer: "second answer" },
    ]);
  });

  it.each([
    ["max_tokens", "max_tokens", undefined],
    ["max_turn_requests", "max_turn_requests", undefined],
    ["refusal", "refusal", undefined],
    ["cancelled", "cancelled", undefined],
    ["paused", "failed", "paused"],
  ] as const)("reports the stop reason %s as %s", async (reason, outcome, detail) => {
    const made = await opened();
    await made.controller.sendMessage(made.created.id, prompt("go"));
    made.process.finishPrompt(reason);
    await vi.waitFor(() => expect(made.reports).toHaveLength(1));
    expect(made.reports[0]).toEqual({ sessionId: made.created.id, outcome, answer: "", ...(detail ? { detail } : {}) });
  });

  it.each([
    ["answers cancelled", "cancelled" as string | Error],
    ["still answers end_turn", "end_turn" as string | Error],
    ["errors", new Error("aborted") as string | Error],
  ])("reports a stopped turn as cancelled when the agent %s", async (_label, answer) => {
    const made = await opened(undefined, {}, (process) => {
      process.cancelAnswer = answer;
    });
    await made.controller.sendMessage(made.created.id, prompt("go"));
    await made.controller.cancelRun(made.created.id);
    await vi.waitFor(() => expect(made.reports).toHaveLength(1));
    expect(made.reports[0]!.outcome).toBe("cancelled");
  });

  it("reports a failed prompt with its reason", async () => {
    const made = await opened();
    await made.controller.sendMessage(made.created.id, prompt("go"));
    made.process.failPrompt("quota exceeded");
    await vi.waitFor(() => expect(made.reports).toHaveLength(1));
    expect(made.reports[0]).toMatchObject({ outcome: "failed", detail: "quota exceeded" });
  });

  it("reports a process that ends mid-turn once, with its exit code", async () => {
    const made = await opened();
    await made.controller.sendMessage(made.created.id, prompt("go"));
    made.process.background("m1", "half an");
    made.process.exit(1);
    await flushTasks();
    await flushTasks();
    expect(made.reports).toEqual([{ sessionId: made.created.id, outcome: "exited", answer: "half an", exitCode: 1 }]);
  });

  it("reports queued follow-ups as one turn that ends with the last one", async () => {
    const made = await opened();
    await made.controller.sendMessage(made.created.id, prompt("first"));
    await made.controller.queueFollowUp(made.created.id, prompt("second"));
    made.process.finishPrompt("end_turn");
    await vi.waitFor(() => expect(made.process.sent("session/prompt")).toHaveLength(2));
    expect(made.reports).toEqual([]);
    made.process.background("m2", "after both");
    made.process.finishPrompt("end_turn");
    await vi.waitFor(() => expect(made.reports).toHaveLength(1));
    expect(made.reports[0]).toMatchObject({ outcome: "completed", answer: "after both" });
  });

  it("reports nothing for a chat that is deleted mid-turn", async () => {
    const made = await opened();
    await made.controller.sendMessage(made.created.id, prompt("go"));
    await made.controller.deleteSession(made.created.id);
    await flushTasks();
    await flushTasks();
    expect(made.reports).toEqual([]);
  });
});

describe("AntigravityAcpController read worker process", () => {
  const chat = {
    runtime: "antigravity-acp" as const,
    workspace: "/work/agy",
    isolation: "workspace" as const,
    agentKind: "antigravity" as const,
    title: "chat",
  };
  const conductor = { ...chat, orchestrator: true };
  const read = { ...chat, delegation: { access: "read" as const } };
  const write = { ...chat, delegation: { access: "write" as const } };
  const message = (body: string) => ({ text: body, images: [], files: [] });

  async function setup(
    options: Partial<AntigravityAcpControllerOptions> = {},
    configure?: (process: FakeProcess) => void,
  ) {
    const spawned: { sessionId: string; cwd: string; readOnly?: string; process: FakeProcess }[] = [];
    const fs = { readTextFile: vi.fn(async () => "text"), writeTextFile: vi.fn(async () => undefined) };
    const kill = vi.fn();
    const terminal = {
      create: vi.fn(async () => ({
        output: async () => ({ output: "", truncated: false }),
        waitForExit: async () => ({ exitCode: 0, signal: null }),
        kill,
        release: async () => undefined,
      })),
    };
    const reports: AcpTurnReport[] = [];
    const made = await fixture(undefined, {
      fs,
      terminal: terminal as unknown as AntigravityAcpControllerOptions["terminal"],
      delegationPort: { mcpServers: async () => [], turnEnded: (report) => reports.push(report) },
      spawn: async (sessionId, cwd, readOnly) => {
        const process = new FakeProcess({ user: "earlier", assistant: "answer" });
        configure?.(process);
        spawned.push({ sessionId, cwd, ...(readOnly ? { readOnly } : {}), process });
        return process;
      },
      ...options,
    });
    const open = async (input: typeof chat | typeof read) => {
      const created = await made.controller.createSession(input);
      await made.controller.refreshSessionContext(created.id);
      return created.id;
    };
    const readers = () => spawned.filter((entry) => entry.readOnly);
    return { ...made, spawned, readers, fs, terminal, kill, reports, open };
  }

  const request = async (process: FakeProcess, id: number, method: string, params: Record<string, unknown>) => {
    process.send({ jsonrpc: "2.0", id, method, params: { sessionId: process.lastSessionId, ...params } });
    await vi.waitFor(() => expect(process.writes.some((written) => written.id === id)).toBe(true));
    return process.writes.find((written) => written.id === id) as { result?: unknown; error?: { message: string } };
  };

  it("gives each read worker its own sandboxed process and keeps the others shared", async () => {
    const made = await setup();
    await made.open(conductor);
    await made.open(write);
    const first = await made.open(read);
    const second = await made.open(read);
    expect(made.spawned.map((entry) => entry.readOnly)).toEqual([undefined, "/work/agy", "/work/agy"]);
    expect(made.readers().map((entry) => entry.sessionId)).toEqual([first, second]);
    expect(made.spawned[0]!.process.sent("session/new")).toHaveLength(2);
    for (const reader of made.readers()) expect(reader.process.sent("session/new")).toHaveLength(1);
    expect(made.spawned[0]!.process.sent("initialize")[0]).toMatchObject({
      clientCapabilities: { fs: { writeTextFile: true }, terminal: true },
    });
    expect(made.readers()[0]!.process.sent("initialize")[0]).toMatchObject({
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
  });

  it("does not read files for a read worker, which would reach past what its sandbox hides", async () => {
    const made = await setup();
    await made.open(read);
    const process = made.readers()[0]!.process;
    const answered = await request(process, 700, "fs/read_text_file", { path: "/Users/someone/delegate/x.token" });
    expect(answered.error?.message).toContain("own tools");
    expect(answered.result).toBeUndefined();
    expect(made.fs.readTextFile).not.toHaveBeenCalled();
  });

  it("refuses a read worker's file writes and terminals, which would run outside its sandbox", async () => {
    const made = await setup();
    await made.open(read);
    const process = made.readers()[0]!.process;
    const written = await request(process, 701, "fs/write_text_file", { path: "/work/agy/x", content: "x" });
    const ran = await request(process, 702, "terminal/create", { command: "touch", args: ["x"] });
    expect(written.error?.message).toContain("read");
    expect(ran.error?.message).toContain("read");
    expect(made.fs.writeTextFile).not.toHaveBeenCalled();
    expect(made.terminal.create).not.toHaveBeenCalled();
  });

  it("ends the process to stop a read worker and leaves the shared one alone", async () => {
    const made = await setup({}, (process) => {
      process.holdPrompts = true;
    });
    const boss = await made.open(conductor);
    const worker = await made.open(read);
    await made.controller.sendMessage(worker, message("look"));
    await flushTasks();
    const shared = vi.spyOn(made.spawned[0]!.process, "kill");
    const own = vi.spyOn(made.readers()[0]!.process, "kill");

    await expect(made.controller.stopReader(boss)).resolves.toBe(false);
    await expect(made.controller.stopReader(worker)).resolves.toBe(true);

    expect(own).toHaveBeenCalled();
    expect(shared).not.toHaveBeenCalled();
    expect(made.reports.map((report) => [report.sessionId, report.outcome])).toEqual([[worker, "exited"]]);
    await flushTasks();
    await flushTasks();
    expect(JSON.stringify(await made.controller.getTranscript(worker))).not.toContain("마무리 메시지 없이");
    await expect(made.controller.stopReader(worker)).resolves.toBe(true);

    await made.controller.sendMessage(worker, message("again"));
    await flushTasks();
    expect(made.readers()).toHaveLength(2);
    expect(made.readers()[1]!.process.sent("session/load")).toHaveLength(1);
  });

  it("does not call a stop confirmed while the process is still there", async () => {
    const made = await setup({ readerStopMs: 20 });
    const worker = await made.open(read);
    const process = made.readers()[0]!.process;
    vi.spyOn(process, "kill").mockImplementation(() => true);
    await expect(made.controller.stopReader(worker)).rejects.toThrow("종료를 확인하지 못했습니다");
    await expect(made.controller.stopReader(worker)).rejects.toThrow("종료를 확인하지 못했습니다");
    process.exit(0);
    await expect(made.controller.stopReader(worker)).resolves.toBe(true);
  });

  it("stops a process that is still starting", async () => {
    let release = () => {};
    const made = await setup();
    const slow = await setup({
      spawn: (_sessionId, _cwd, readOnly) =>
        new Promise((resolve) => {
          release = () => {
            const process = new FakeProcess();
            made.spawned.push({ sessionId: "slow", cwd: "", ...(readOnly ? { readOnly } : {}), process });
            resolve(process);
          };
        }),
    });
    const created = await slow.controller.createSession(read);
    const opening = slow.controller.refreshSessionContext(created.id).catch((error: unknown) => error);
    await flushTasks();
    const stopping = slow.controller.stopReader(created.id);
    release();
    await expect(stopping).resolves.toBe(true);
    await expect(opening).resolves.toBeInstanceOf(Error);
    expect(made.spawned[0]!.process.sent("session/new")).toEqual([]);
  });

  it("ends an idle read worker's process and opens the next one in the sandbox again", async () => {
    const made = await setup({ readerIdleMs: 15 });
    const worker = await made.open(read);
    const own = vi.spyOn(made.readers()[0]!.process, "kill");
    await vi.waitFor(() => expect(own).toHaveBeenCalled());
    await made.controller.sendMessage(worker, message("again"));
    await flushTasks();
    expect(made.readers()).toHaveLength(2);
    expect(made.readers()[1]!.readOnly).toBe("/work/agy");
    expect(made.readers()[1]!.process.sent("session/load")).toHaveLength(1);
  });

  it("keeps a working read worker's process past the idle time", async () => {
    const made = await setup({ readerIdleMs: 15 }, (process) => {
      process.holdPrompts = true;
    });
    const worker = await made.open(read);
    const own = vi.spyOn(made.readers()[0]!.process, "kill");
    await made.controller.sendMessage(worker, message("look"));
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(own).not.toHaveBeenCalled();
    made.readers()[0]!.process.finishPrompt();
    await vi.waitFor(() => expect(own).toHaveBeenCalled());
  });

  it("ends the process when the chat is deleted and when the app closes", async () => {
    const made = await setup();
    const first = await made.open(read);
    await made.open(read);
    const [deleted, closed] = made.readers().map((entry) => vi.spyOn(entry.process, "kill"));
    await made.controller.deleteSession(first);
    expect(deleted).toHaveBeenCalled();
    expect(closed).not.toHaveBeenCalled();
    made.controller.dispose();
    expect(closed).toHaveBeenCalled();
  });

  it("gives a fork of a read worker its own sandboxed process", async () => {
    const made = await setup();
    const worker = await made.open(read);
    const fork = await made.controller.forkSession({ sourceSessionId: worker });
    expect(made.readers().map((entry) => entry.sessionId)).toEqual([worker, fork.id]);
    expect(made.spawned).toHaveLength(2);
  });

  it("does not start a read worker's process just to warm up", async () => {
    const made = await setup();
    await made.controller.createSession(read);
    await made.controller.prewarm();
    expect(made.spawned).toEqual([]);
  });

  it("starts nothing else when the sandbox cannot be set up", async () => {
    const spawn = vi.fn(async (): Promise<AcpProcess> => {
      throw new Error("sandbox-exec를 찾지 못해 읽기 전용 워커를 열 수 없습니다");
    });
    const made = await setup({ spawn });
    const created = await made.controller.createSession(read);
    await expect(made.controller.sendMessage(created.id, message("look"))).rejects.toThrow("sandbox-exec");
    expect(spawn.mock.calls).toEqual([[created.id, "/work/agy", "/work/agy"]]);
  });

  it("ends only the terminals of the chat it is asked about", async () => {
    const made = await setup();
    const boss = await made.open(conductor);
    await request(made.spawned[0]!.process, 703, "terminal/create", { command: "sleep", args: ["60"] });
    await made.controller.stopSessionTerminals("agy-other");
    expect(made.kill).not.toHaveBeenCalled();
    await made.controller.stopSessionTerminals(boss);
    expect(made.kill).toHaveBeenCalledTimes(1);
  });

  it("leaves another chat's terminal running when a read worker's process ends", async () => {
    const made = await setup();
    const boss = await made.open(conductor);
    await made.open(read);
    const shared = made.spawned[0]!.process;
    await request(shared, 703, "terminal/create", { command: "sleep", args: ["60"] });
    expect(made.terminal.create).toHaveBeenCalledTimes(1);
    made.readers()[0]!.process.exit(1);
    await flushTasks();
    expect(made.kill).not.toHaveBeenCalled();
    expect(boss).toBeTruthy();
  });
});
