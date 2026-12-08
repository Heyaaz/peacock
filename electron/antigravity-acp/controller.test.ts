import { EventEmitter } from "node:events";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "../../shared/agent-contract.js";
import type { AcpProcess } from "./acp-client.js";
import { AntigravityAcpController } from "./controller.js";
import { AntigravityAcpSessionStore } from "./session-store.js";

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

  constructor(private readonly replay: { user?: string; assistant?: string } = {}) {
    this.permissionAnswered = new Promise((resolve) => {
      this.resolvePermission = resolve;
    });
  }

  on(event: string, listener: (...args: never[]) => void): this {
    this.events.on(event, listener);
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
    this.stdout.emit("data", Buffer.from(`${JSON.stringify(message)}\n`));
  }

  private receive(message: Record<string, unknown>): void {
    this.writes.push(message);
    const id = message.id;
    if (id !== undefined && typeof message.method !== "string") {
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
    if (method === "session/new") {
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { sessionId: "acp-session-1", configOptions: CONFIG } });
      return;
    }
    if (method === "session/load") {
      this.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-session-1", update: { sessionUpdate: "user_message_chunk", messageId: "u1", content: { type: "text", text: this.replay.user ?? "earlier" } } },
      });
      this.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-session-1", update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: this.replay.assistant ?? "answer" } } },
      });
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { configOptions: CONFIG } });
      return;
    }
    if (method === "session/set_config_option") {
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: { configOptions: CONFIG } });
      return;
    }
    if (method === "session/set_mode") {
      if (id !== undefined) this.send({ jsonrpc: "2.0", id, result: {} });
      return;
    }
    if (method === "session/prompt") {
      this.promptText = Array.isArray(params.prompt) ? JSON.stringify(params.prompt) : undefined;
      this.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-session-1", update: { sessionUpdate: "agent_thought_chunk", messageId: "t1", content: { type: "text", text: "thinking" } } },
      });
      this.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "acp-session-1", update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: "Hello" } } },
      });
      this.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-session-1",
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
          sessionId: "acp-session-1",
          toolCall: { toolCallId: "call-1", title: "Run tests", name: "bash", kind: "execute", rawInput: { command: "npm test" } },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        },
      });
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
                sessionId: "acp-session-1",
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
              params: { sessionId: "acp-session-1", update: { sessionUpdate: "agent_message_chunk", messageId: "a1", content: { type: "text", text: " world" } } },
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

function fixture() {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "gajae-agy-acp-")));
  const processes: FakeProcess[] = [];
  const events: AgentEvent[] = [];
  const signal = eventSignal(events);
  const controller = new AntigravityAcpController({
    store: new AntigravityAcpSessionStore(directory),
    detect: async () => ({
      id: "antigravity",
      name: "Antigravity",
      installed: true,
      binary: "/bin/agy",
      version: "1.5.21",
    }),
    environment: async () => ({ PATH: "/usr/bin" }),
    spawn: () => {
      const process = new FakeProcess({ user: "earlier", assistant: "answer" });
      processes.push(process);
      return process;
    },
    emit: (event) => signal.emit(event),
  });
  return { controller, directory, processes, events, signal };
}

describe("AntigravityAcpController", () => {
  it("creates a chat, handshakes, streams a turn and answers its approval", async () => {
    const { controller, directory, processes, events, signal } = fixture();
    const created = await controller.createSession({
      runtime: "antigravity-acp",
      workspace: directory,
      agentKind: "antigravity",
      title: "chat",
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

  it("loads the agent's history after its process ends", async () => {
    const { controller, directory, processes, signal } = fixture();
    const created = await controller.createSession({ runtime: "antigravity-acp", workspace: directory, agentKind: "antigravity", title: "chat" });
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
});
