import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runsInTerminal, type AgentEvent, type TranscriptItem } from "../../shared/agent-contract.js";
import type { AgentAvailability } from "../../shared/terminal-ipc.js";
import { OmpRpcController, ompRpcArgs, sessionOfOmpToolId } from "./controller.js";
import { FakeRpcProcess, settle } from "./fake-process.test-util.js";
import { OmpRpcSessionStore } from "./session-store.js";
import { PROMPT_SUGGESTION_REQUEST } from "../gjc-sdk-prompt-suggestion.js";
import { TODO_REMINDER_BODY, TODO_REMINDER_MESSAGE, TODO_REMINDER_TITLE } from "../../shared/todo-reminder.js";
import type { PrepareWorktree } from "../worktree-service.js";
import { fakeOmpConfig } from "./fake-config.test-util.js";
import type { OmpConfigRunner } from "./model-settings.js";

type Row = { dir: string; frame: Record<string, unknown> };

function fixture(name: string): Row[] {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Row);
}

function turnFrames(name: string): Record<string, unknown>[] {
  const rows = fixture(name);
  const start = rows.findIndex((row) => row.dir === "in" && row.frame.type === "response" && row.frame.command === "prompt");
  const end = rows.findIndex((row) => row.dir === "in" && row.frame.type === "prompt_result");
  return rows.slice(start + 1, end + 1).filter((row) => row.dir === "in").map((row) => row.frame);
}

const CONTEXT_REPORT = [
  "Context window: 950000 tokens (2% used)",
  "  System prompt    [░░░░] 0%  1861 tokens",
  "  System tools     [░░░░] 1%  5743 tokens",
  "  Messages         [░░░░] 0%  6746 tokens",
  "  Auto-compact buf [█░░░] 15%  142500 tokens",
  "  Free             [███░] 83%  793150 tokens",
].join("\n");

function setup(options: { installed?: boolean; rules?: Record<string, "allow" | "reject">; recapIdleMs?: number; prepareWorktree?: PrepareWorktree; promptSuggestions?: boolean; todoReminder?: boolean; todoPhases?: unknown[]; refuseSteer?: () => boolean; configRunner?: OmpConfigRunner; picker?: () => Record<string, unknown>; runningSubagents?: () => Record<string, unknown>[]; pendingAsync?: () => boolean; jobsReport?: () => string } = {}) {
  const addRule = vi.fn(async () => undefined);
  const commandRules = {
    decide: vi.fn(async (_root: string, _tool: string, command: string) => {
      const prefix = Object.keys(options.rules ?? {}).find((candidate) => command.startsWith(candidate));
      return prefix ? { prefix, decision: options.rules![prefix]!, root: "/repo" } : undefined;
    }),
    add: addRule,
  };
  const directory = mkdtempSync(path.join(tmpdir(), "gajae-omp-rpc-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "gajae-omp-ws-"));
  const sessionFile = path.join(workspace, "omp-session.jsonl");
  const store = new OmpRpcSessionStore(directory);
  const events: AgentEvent[] = [];
  const claim = vi.fn();
  const detect = vi.fn(async (): Promise<AgentAvailability> =>
    options.installed === false
      ? { id: "omp", name: "Oh My Pi", installed: false, reason: "설치되어 있지 않습니다" }
      : { id: "omp", name: "Oh My Pi", installed: true, binary: "/bin/omp", version: "19.1.1" },
  );
  const processes: { child: FakeRpcProcess; command: string; args: readonly string[]; env: Record<string, string> }[] = [];
  let prompts = 0;
  let busyPrompt = false;
  let goal: Record<string, unknown> | null = null;
  const modes = { fast: false, autoCompaction: true };
  const bashCalls: { child: FakeRpcProcess; frame: Record<string, unknown> }[] = [];
  let treeLeaf: string | undefined;
  let todoPhases = options.todoPhases;
  const configInputs: { binary: string; cwd: string; env: Record<string, string> }[] = [];
  const spawn = vi.fn((command: string, args: readonly string[], spawnOptions: { cwd: string; env: Record<string, string> }) => {
    const child = new FakeRpcProcess();
    processes.push({ child, command, args, env: spawnOptions.env });
    let openFile = sessionFile;
    child.respond((frame) => {
      if (typeof frame.id !== "string") return;
      const answer = (data?: unknown) =>
        queueMicrotask(() => child.emitFrames({ id: frame.id, type: "response", command: frame.type, success: true, ...(data === undefined ? {} : { data }) }));
      if (frame.type === "get_state")
        answer({
          sessionFile: openFile,
          sessionId: "01a2103a-b2a8-7412-b3ed-0106bbece8c3",
          model: { provider: "opencodex", id: "deepseek-flash", name: "DeepSeek Flash", input: ["text"] },
          thinkingLevel: "low",
          configuredThinkingLevel: "low",
          thinkingLevels: ["off", "auto", "low", "high"],
          contextUsage: { percent: 1.5, tokens: 14350, contextWindow: 950000 },
          autoCompactionEnabled: modes.autoCompaction,
          fastModeEnabled: modes.fast,
          fastModeActive: false,
          slowModeSupported: false,
          slowModeEnabled: false,
          ...(todoPhases ? { todoPhases } : {}),
          ...(options.pendingAsync?.() ? { hasPendingAsyncWork: true } : {}),
        });
      else if (frame.type === "set_fast_mode") {
        modes.fast = frame.enabled === true;
        answer({ enabled: modes.fast, active: false });
      } else if (frame.type === "set_auto_compaction") {
        modes.autoCompaction = frame.enabled === true;
        answer();
      }
      else if (frame.type === "prompt" && frame.message === "/context")
        queueMicrotask(() =>
          child.emitFrames(
            { type: "command_output", text: CONTEXT_REPORT },
            { id: frame.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } },
          ),
        );
      else if (frame.type === "prompt" && frame.message === "/jobs" && options.jobsReport)
        queueMicrotask(() =>
          child.emitFrames(
            { type: "command_output", text: options.jobsReport!() },
            { id: frame.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } },
          ),
        );
      else if (frame.type === "prompt" && frame.message === "/session")
        queueMicrotask(() =>
          child.emitFrames(
            { type: "command_output", text: "Session\n  Messages: 4" },
            { id: frame.id, type: "response", command: "prompt", success: true, data: { agentInvoked: false } },
          ),
        );
      else if (frame.type === "prompt") {
        if (busyPrompt)
          queueMicrotask(() =>
            child.emitFrames({
              id: frame.id,
              type: "response",
              command: "prompt",
              success: false,
              error: "Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.",
            }),
          );
        else {
          prompts += 1;
          answer();
        }
      } else if (frame.type === "get_login_providers")
        answer({ providers: [{ id: "opencodex", name: "OpenCodex", available: true, authenticated: true }] });
      else if (frame.type === "get_model_picker")
        answer(options.picker ? options.picker() : {
          rows: [
            { provider: "opencodex", id: "deepseek-flash", name: "DeepSeek Flash", current: true },
            { provider: "anthropic", id: "claude-x", name: "Claude X", roles: [{ role: "smol", label: "SMOL" }] },
          ],
          recent: 1,
          total: 2,
        });
      else if (frame.type === "get_available_models")
        answer({
          models: [
            { provider: "opencodex", id: "deepseek-flash", contextWindow: 950000, cost: { input: 0, output: 0 }, tps: 132 },
            { provider: "anthropic", id: "claude-x", contextWindow: 200000, cost: { input: 3, output: 15 }, int: 61.5 },
          ],
        });
      else if (frame.type === "get_available_commands") answer({ commands: [{ name: "compact", description: "Compact the context", input: { hint: "[instructions]" }, source: "builtin" }] });
      else if (frame.type === "cycle_thinking_level") answer({ level: "high" });
      else if (frame.type === "abort_and_deliver_queue") answer({ aborted: true });
      else if (frame.type === "fork") {
        openFile = path.join(workspace, `fork-${String(frame.entryId ?? "end")}.jsonl`);
        answer({ cancelled: false });
      } else if (frame.type === "navigate_tree" && (treeLeaf = frame.entryId === "u1" ? "c0" : String(frame.entryId)) !== undefined) answer({ cancelled: false, editorText: frame.entryId === "u1" ? "first question" : undefined });
      else if (frame.type === "get_branch_messages") answer({ messages: [{ entryId: "u1", text: "first question" }] });
      else if (frame.type === "get_tree")
        answer({
          leafId: treeLeaf ?? "c2",
          tree: [
            {
              entry: { type: "model_change", id: "m0", parentId: null },
              children: [
                {
                  entry: { type: "message", id: "u1", parentId: "m0", message: { role: "user", content: "first question" } },
                  children: [
                    { entry: { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: [{ type: "text", text: "old answer" }] } }, children: [] },
                    {
                      entry: { type: "message", id: "a2", parentId: "u1", message: { role: "assistant", content: [{ type: "toolCall", name: "bash" }] } },
                      label: "retry",
                      children: [{ entry: { type: "custom", id: "c2", parentId: "a2" }, children: [] }],
                    },
                  ],
                },
              ],
            },
          ],
        });
      else if (frame.type === "bash") bashCalls.push({ child, frame });
      else if (frame.type === "export_html") answer({ path: frame.outputPath });
      else if (frame.type === "get_session_stats")
        answer({
          sessionId: "x",
          userMessages: 2,
          assistantMessages: 3,
          toolCalls: 1,
          toolResults: 1,
          totalMessages: 6,
          tokens: { input: 724, output: 52, reasoning: 3, cacheRead: 43520, cacheWrite: 0, total: 44296 },
          cost: 0.0123,
          premiumRequests: 0,
        });
      else if (frame.type === "promote_queued_message") answer({ promoted: frame.message === "later" });
      else if (frame.type === "remove_queued_message") answer({ removed: frame.queue === "steering" && frame.message === "now" });
      else if (frame.type === "cancel_subagent") answer({ cancelled: frame.subagentId === "sa-1" });
      else if (frame.type === "get_subagents" && options.runningSubagents) answer({ subagents: options.runningSubagents() });
      else if (frame.type === "get_subagent_messages")
        answer({
          sessionFile: "/tmp/sa-1.jsonl",
          fromByte: 0,
          nextByte: 100,
          reset: false,
          entries: [],
          messages: [
            { role: "user", content: "find the parser" },
            { role: "assistant", content: [{ type: "thinking", thinking: "hm" }, { type: "text", text: "Looking." }, { type: "toolCall", id: "c1", name: "grep", arguments: { pattern: "parse" } }] },
            { role: "toolResult", toolCallId: "c1", toolName: "grep", content: [{ type: "text", text: "src/parse.ts" }], isError: false },
            { role: "toolResult", toolCallId: "c2", toolName: "read", content: [{ type: "text", text: "ENOENT" }], isError: true },
          ],
        });
      else if (frame.type === "goal") {
        if (frame.op === "create") goal = { id: "g1", objective: frame.objective, status: "active", tokensUsed: 0, timeUsedSeconds: 0, createdAt: 1, updatedAt: 1 };
        else if (frame.op === "pause" && goal) goal = { ...goal, status: "paused" };
        else if (frame.op === "resume" && goal) goal = { ...goal, status: "active" };
        else if (frame.op === "drop") goal = null;
        answer({ goal, state: goal ? { enabled: goal.status === "active", mode: "active", goal } : null });
      } else if (frame.type === "btw") answer({ record: { id: "btw-1", leafId: null, question: frame.question, answer: "", status: "running", createdAt: 1, updatedAt: 1 } });
      else if (frame.type === "steer" && options.refuseSteer?.())
        queueMicrotask(() => child.emitFrames({ id: frame.id, type: "response", command: "steer", success: false, error: "nothing to steer" }));
      else answer();
    });
    queueMicrotask(() => child.ready());
    return child;
  });
  const controller = new OmpRpcController({
    store,
    detect,
    environment: async () => ({ PATH: "/usr/bin", HOME: "/Users/me" }),
    spawn,
    emit: (event) => events.push(event),
    claim,
    log: () => undefined,
    resyncDelaysMs: [0, 5, 5],
    ...(options.recapIdleMs !== undefined ? { recapIdleMs: options.recapIdleMs } : {}),
    commandRules: commandRules as never,
    ...(options.prepareWorktree ? { prepareWorktree: options.prepareWorktree } : {}),
    ...(options.promptSuggestions !== undefined ? { promptSuggestionsEnabled: () => options.promptSuggestions! } : {}),
    ...(options.todoReminder !== undefined ? { todoReminderEnabled: () => options.todoReminder! } : {}),
    ...(options.configRunner ? { configRunner: (input: { binary: string; cwd: string; env: Record<string, string> }) => { configInputs.push(input); return options.configRunner!; } } : {}),
    modelSettleMs: 1,
  });
  const answerBash = (data: Record<string, unknown>) => {
    const call = bashCalls.shift()!;
    call.child.emitFrames({ id: call.frame.id, type: "response", command: "bash", success: true, data });
  };
  return { directory, workspace, sessionFile, store, events, claim, detect, controller, processes, spawn, configInputs, prompts: () => prompts, addRule, bashCalls, answerBash, setBusyPrompt: (value: boolean) => { busyPrompt = value; }, setTodoPhases: (value: unknown[]) => { todoPhases = value; } };
}

async function newChat(context: ReturnType<typeof setup>, title = "chat") {
  return context.controller.createSession({ runtime: "omp-rpc", workspace: context.workspace, isolation: "workspace", agentKind: "omp", title });
}

const ids = (sessionId: string, items: readonly TranscriptItem[]) => items.map((item) => `${item.kind}:${item.id.slice(sessionId.length + 1)}`);

describe("OmpRpcController", () => {
  it("creates an omp chat row that is a conversation, not a terminal, and claims it", async () => {
    const context = setup();
    const session = await newChat(context, " ");
    expect(session).toMatchObject({
      runtime: "omp-rpc",
      agentKind: "omp",
      surfaces: ["chat"],
      status: "idle",
      title: path.basename(context.workspace),
      subtitle: `Oh My Pi · ${path.basename(context.workspace)}`,
    });
    expect(session.id).toMatch(/^omp-[0-9a-f-]{36}$/u);
    expect(runsInTerminal(session)).toBe(false);
    expect(session.capabilities).toMatchObject({ send: true, cancel: true, streaming: true, goal: true, fork: true, git: true });
    expect(context.claim).toHaveBeenCalledWith(session.id);
    expect(context.events).toEqual([{ type: "session.created", session }]);
    expect(await context.controller.listSessions()).toEqual([session]);
    expect(context.spawn).not.toHaveBeenCalled();
  });

  it("refuses an omp that is not installed, another agent, and a folder that is not there", async () => {
    const missing = setup({ installed: false });
    await expect(missing.controller.createSession({ runtime: "omp-rpc", workspace: missing.workspace, isolation: "workspace" })).rejects.toThrow(
      "Oh My Pi: 설치되어 있지 않습니다",
    );
    const { controller, workspace } = setup();
    await expect(controller.createSession({ runtime: "omp-rpc", workspace, isolation: "workspace", agentKind: "claude" })).rejects.toThrow("An RPC chat runs omp");
    await expect(controller.createSession({ runtime: "omp-rpc", workspace: path.join(workspace, "nope"), isolation: "workspace" })).rejects.toThrow(
      "Workspace must be an existing folder",
    );
  });

  it("starts omp in RPC mode with tool UI when the chat opens, and records its session file", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    expect(context.processes).toHaveLength(1);
    const [started] = context.processes;
    expect(started!.command).toBe("/bin/omp");
    expect(started!.args).toEqual(["--mode", "rpc-ui", "--cwd", context.workspace, "--approval-mode=always-ask"]);
    expect(started!.env).toEqual({ PATH: "/usr/bin", HOME: "/Users/me" });
    expect(started!.child.written.map((frame) => frame.type)).toEqual(["negotiate_protocol", "set_event_filter", "set_ask_dialog", "set_subagent_subscription", "get_state", "get_available_commands", "get_model_picker", "get_available_models"]);
    expect(started!.child.sent("set_event_filter")[0]).toMatchObject({ events: null, messageUpdates: "delta" });
    expect(context.store.get(session.id)).toMatchObject({ sessionFile: context.sessionFile, ompSessionId: "01a2103a-b2a8-7412-b3ed-0106bbece8c3" });
    expect((await context.controller.listSessions())[0]).toMatchObject({ model: "opencodex/deepseek-flash", modelDisplay: "DeepSeek Flash", thinking: "low", usagePercent: 2 });
    await context.controller.refreshSessionContext(session.id);
    expect(context.processes).toHaveLength(1);
  });

  it("streams a turn into rows and events, then gives way to the session file's rows (P0 parallel-approval recording)", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.getTranscriptPage(session.id);
    await expect(context.controller.sendMessage(session.id, { text: "run two echoes", images: [], files: [] })).resolves.toBe("prompt");
    const child = context.processes[0]!.child;
    const prompt = child.sent("prompt")[0]!;
    expect(prompt).toMatchObject({ message: "run two echoes" });
    expect(prompt.streamingBehavior).toBeUndefined();
    expect((await context.controller.listSessions())[0]!.status).toBe("running");

    const frames = turnFrames("approval-parallel.jsonl");
    const result = frames.at(-1)!;
    child.emitFrames(...frames.slice(0, -1));
    await settle();
    const live = await context.controller.getTranscript(session.id);
    expect(ids(session.id, live)).toEqual([
      "message:live:msg-1",
      "tool:call_b845f691543f4b94855c0463",
      "tool:call_903914bc123b4cc68899cb31",
      "message:live:msg-5:0",
    ]);
    expect(live[1]).toMatchObject({ name: "bash", status: "completed", output: "gajae-a\n" });
    expect(live[3]).toMatchObject({ role: "assistant", content: "DONE", streaming: false });
    const types = context.events.map((event) => event.type);
    expect(types).toContain("tool.updated");
    expect(types).toContain("message.updated");
    copyFileSync(new URL("./fixtures/session-approval-parallel.jsonl", import.meta.url), context.sessionFile);
    const before = context.events.length;
    child.emitFrames({ ...result, id: prompt.id });
    await settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const after = context.events.slice(before);
    expect(after).toContainEqual(expect.objectContaining({ type: "session.activity", category: "completed", sessionId: session.id }));
    const synced = after.find((event) => event.type === "transcript.synced");
    expect(synced?.type === "transcript.synced" && ids(session.id, synced.items)).toEqual([
      expect.stringMatching(/^message:[0-9a-f]{8}$/u),
      "tool:call_b845f691543f4b94855c0463",
      "tool:call_903914bc123b4cc68899cb31",
      expect.stringMatching(/^message:[0-9a-f]{8}:0$/u),
    ]);
    const settled = await context.controller.getTranscript(session.id);
    expect(ids(session.id, settled)).toEqual(synced?.type === "transcript.synced" ? ids(session.id, synced.items) : []);
    expect((await context.controller.listSessions())[0]!.status).toBe("idle");
  });

  it("keeps one prompt when a page read meets the same request in the live turn and the file", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.getTranscriptPage(session.id);
    await context.controller.sendMessage(session.id, { text: "run two echoes", images: [], files: [] });
    const child = context.processes[0]!.child;
    const frames = turnFrames("approval-parallel.jsonl");
    child.emitFrames(...frames.slice(0, 4));
    await settle();
    copyFileSync(new URL("./fixtures/session-approval-parallel.jsonl", import.meta.url), context.sessionFile);
    const page = await context.controller.getTranscriptPage(session.id);
    const prompts = page.items.filter((item) => item.kind === "message" && item.role === "user");
    expect(prompts).toHaveLength(1);
  });

  it("keeps both rows of a genuinely repeated prompt when the file holds one of them", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.getTranscriptPage(session.id);
    await context.controller.sendMessage(session.id, { text: "run two echoes", images: [], files: [] });
    const child = context.processes[0]!.child;
    const timestamp = Date.parse("2026-11-25T01:03:32.279Z");
    child.emitFrames(
      ...["msg-1", "msg-2"].flatMap((messageId) => [
        { type: "message_start", messageId, message: { role: "user", content: [{ type: "text", text: "same request" }], timestamp } },
        { type: "message_end", messageId, message: { role: "user", content: [{ type: "text", text: "same request" }], timestamp } },
      ]),
    );
    await settle();
    writeFileSync(
      context.sessionFile,
      `${JSON.stringify({ type: "message", id: "e1", parentId: null, timestamp: "2026-11-25T01:03:32.290Z", message: { role: "user", content: [{ type: "text", text: "same request" }], timestamp } })}\n`,
    );
    const page = await context.controller.getTranscriptPage(session.id);
    const prompts = page.items.filter((item) => item.kind === "message" && item.role === "user");
    expect(prompts).toHaveLength(2);
  });

  it("does not announce a live prompt the page already shows from the file", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.getTranscriptPage(session.id);
    await context.controller.sendMessage(session.id, { text: "run two echoes", images: [], files: [] });
    const child = context.processes[0]!.child;
    copyFileSync(new URL("./fixtures/session-approval-parallel.jsonl", import.meta.url), context.sessionFile);
    const page = await context.controller.getTranscriptPage(session.id);
    expect(page.items.filter((item) => item.kind === "message" && item.role === "user")).toHaveLength(1);
    const before = context.events.length;
    child.emitFrames(...turnFrames("approval-parallel.jsonl").slice(0, 4));
    await settle();
    const appended = context.events.slice(before).filter(
      (event) => event.type === "transcript.appended" && event.item.kind === "message" && event.item.role === "user",
    );
    expect(appended).toEqual([]);
  });

  it("steers or queues while a turn works, and stops it with abort", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.sendMessage(session.id, { text: "first", images: [], files: [] });
    await expect(context.controller.sendMessage(session.id, { text: "/steer look here", images: [], files: [] })).resolves.toBe("steer");
    await context.controller.sendMessage(session.id, { text: "/queue then this", images: [], files: [] });
    const child = context.processes[0]!.child;
    expect(child.sent("steer")[0]).toMatchObject({ message: "look here" });
    expect(child.sent("follow_up")[0]).toMatchObject({ message: "then this" });
    await context.controller.cancelRun(session.id);
    expect(child.sent("abort")).toHaveLength(1);
  });

  it("steers a turn omp reports as processing although this window had not seen it", async () => {
    const context = setup();
    const session = await newChat(context);
    context.setBusyPrompt(true);
    await expect(
      context.controller.sendMessage(session.id, { text: "/steer look here", images: [], files: [] }),
    ).resolves.toBe("steer");
    context.setBusyPrompt(false);
    const child = context.processes[0]!.child;
    expect(child.sent("prompt")[0]).toMatchObject({ message: "look here" });
    expect(child.sent("steer").at(-1)).toMatchObject({ message: "look here" });
    expect((await context.controller.listSessions())[0]!.status).toBe("running");
  });

  it("closes the turn when omp ends in the middle of it, and resumes the session file on the next send", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.getTranscriptPage(session.id);
    await context.controller.sendMessage(session.id, { text: "go", images: [], files: [] });
    const child = context.processes[0]!.child;
    child.emitFrames({ type: "agent_start" }, { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "sleep 9" } });
    await settle();
    copyFileSync(new URL("./fixtures/session-approval-parallel.jsonl", import.meta.url), context.sessionFile);
    child.stderr.write("fatal: out of memory\n");
    await settle();
    child.exit(1);
    await settle();
    expect(context.events).toContainEqual(expect.objectContaining({ type: "session.activity", category: "failed" }));
    expect(context.events).toContainEqual(expect.objectContaining({ type: "tool.updated", tool: expect.objectContaining({ id: `${session.id}:call_1`, status: "cancelled" }) }));
    const notice = context.events.find((event) => event.type === "transcript.appended" && event.item.kind === "notice");
    expect(notice).toMatchObject({ item: { title: "omp가 종료되었습니다", content: "(code 1) fatal: out of memory" } });
    expect((await context.controller.listSessions())[0]!.status).toBe("failed");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const rows = await context.controller.getTranscript(session.id);
    expect(rows.at(-1)).toMatchObject({ kind: "notice", title: "omp가 종료되었습니다" });

    await context.controller.sendMessage(session.id, { text: "again", images: [], files: [] });
    expect(context.processes).toHaveLength(2);
    expect(context.processes[1]!.args).toEqual(["--mode", "rpc-ui", "--cwd", context.workspace, "--resume", context.sessionFile, "--approval-mode=always-ask"]);
  });

  it("sends pictures as omp's images and names other files by their path, and refuses an empty message", async () => {
    const context = setup();
    const session = await newChat(context);
    await expect(context.controller.sendMessage(session.id, { text: "  ", images: [], files: [] })).rejects.toThrow("The message is empty");
    await context.controller.sendMessage(session.id, {
      text: "look",
      images: [{ id: "i", name: "a.png", mimeType: "image/png", data: "AAAA" }],
      files: [{ id: "f", name: "notes.md", mimeType: "text/markdown", size: 3, nativePath: "/tmp/notes.md" }],
    });
    expect(context.processes[0]!.child.sent("prompt")[0]).toMatchObject({
      message: "look\n\nAttached file: /tmp/notes.md",
      images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
    });
  });

  it("names each image's local path so the agent can open it when the model cannot see it", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.sendMessage(session.id, {
      text: "look",
      images: [{ id: "i", name: "a.png", mimeType: "image/png", data: "AAAA", nativePath: "/tmp/shot.png" }],
      files: [],
    });
    expect(context.processes[0]!.child.sent("prompt")[0]).toMatchObject({
      message: 'look\n\n<local-images>\n- "/tmp/shot.png"\n</local-images>',
      images: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
    });
  });

  it("renames and deletes, ending the chat's omp", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    await settle();
    await context.controller.renameSession(session.id, "renamed");
    expect(context.controller.sessionTitle(session.id)).toBe("renamed");
    expect(context.events.at(-1)).toMatchObject({ type: "session.updated", session: { title: "renamed" } });
    let ended = false;
    context.processes[0]!.child.stdin.on("finish", () => {
      ended = true;
    });
    await context.controller.deleteSession(session.id);
    await settle();
    expect(ended).toBe(true);
    expect(context.events.at(-1)).toEqual({ type: "session.deleted", sessionId: session.id });
    expect(await context.controller.listSessions()).toEqual([]);
  });

  it("reads a chat back with the same ids after an app restart, and resumes its session file on open", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    copyFileSync(new URL("./fixtures/session-approval-parallel.jsonl", import.meta.url), context.sessionFile);
    const before = (await context.controller.getTranscriptPage(session.id)).items.map((item) => item.id);
    context.controller.dispose();
    const spawned: { args: readonly string[] }[] = [];
    const next = new OmpRpcController({
      store: new OmpRpcSessionStore(context.directory),
      detect: context.detect,
      environment: async () => ({ PATH: "/usr/bin" }),
      spawn: (command, args, spawnOptions) => {
        spawned.push({ args });
        return context.spawn(command, args, spawnOptions);
      },
      emit: () => undefined,
      log: () => undefined,
    });
    expect((await next.listSessions()).map((row) => [row.id, row.status])).toEqual([[session.id, "idle"]]);
    expect((await next.getTranscriptPage(session.id)).items.map((item) => item.id)).toEqual(before);
    expect(spawned).toEqual([]);
    await next.refreshSessionContext(session.id);
    expect(spawned[0]!.args).toContain("--resume");
    expect(spawned[0]!.args[spawned[0]!.args.indexOf("--resume") + 1]).toBe(context.sessionFile);
    next.dispose();
  });

  it("builds omp's command line from the chat's launch options", () => {
    expect(ompRpcArgs({ workspace: "/w", sessionFile: "/s.jsonl", launch: { model: "opencodex/x", permissionMode: "yolo" } }, true)).toEqual([
      "--mode",
      "rpc-ui",
      "--cwd",
      "/w",
      "--resume",
      "/s.jsonl",
      "--approval-mode=yolo",
      "--model=opencodex/x",
    ]);
    expect(ompRpcArgs({ workspace: "/w", sessionFile: "/s.jsonl" }, false)).toEqual(["--mode", "rpc-ui", "--cwd", "/w", "--approval-mode=always-ask"]);
  });

  it("names the session of a tool id only for its own ids", () => {
    expect(sessionOfOmpToolId("omp-0f8fad5b-d9cb-469f-a165-70867728950e:call_1")).toBe("omp-0f8fad5b-d9cb-469f-a165-70867728950e");
    expect(sessionOfOmpToolId("terminal-0f8fad5b-d9cb-469f-a165-70867728950e:call_1")).toBeUndefined();
    expect(sessionOfOmpToolId("call_1")).toBeUndefined();
  });
});

describe("OmpRpcController approvals and questions (P3)", () => {
  async function working(context: ReturnType<typeof setup>) {
    const session = await newChat(context);
    await context.controller.getTranscriptPage(session.id);
    await context.controller.sendMessage(session.id, { text: "go", images: [], files: [] });
    const child = context.processes[0]!.child;
    child.emitFrames({ type: "agent_start" });
    return { session, child };
  }
  const statusOf = async (context: ReturnType<typeof setup>) => (await context.controller.listSessions())[0]!.status;
  const uiResponses = (child: FakeRpcProcess) => child.sent("extension_ui_response");

  it("lays each of two parallel approvals on its own call's row and answers with omp's options", async () => {
    const context = setup();
    const { session, child } = await working(context);
    child.emitFrames(
      { type: "tool_execution_start", toolCallId: "call_a", toolName: "bash", args: { command: "echo gajae-a" } },
      { type: "tool_execution_start", toolCallId: "call_b", toolName: "bash", args: { command: "echo gajae-b" } },
      { type: "extension_ui_request", id: "req-b", method: "select", title: "Allow tool: bash\nCommand: echo gajae-b", options: ["Approve", "Approve bash for this session", "Deny"] },
      { type: "extension_ui_request", id: "req-a", method: "select", title: "Allow tool: bash\nCommand: echo gajae-a", options: ["Approve", "Approve bash for this session", "Deny"] },
    );
    await settle();
    const rows = await context.controller.getTranscript(session.id);
    const card = (callId: string) => rows.find((item) => item.id === `${session.id}:${callId}`);
    expect(card("call_a")).toMatchObject({
      status: "approval-required",
      permissionOptions: [{ optionId: "allow_once" }, { optionId: "allow_session", kind: "allow_session" }, { optionId: "reject_once" }],
    });
    expect(context.controller.toolDecisionInfo(`${session.id}:call_a`, { optionId: "allow_session" })).toEqual({
      name: "이 세션 동안 허용\n이 세션에서 bash는 다시 묻지 않습니다.",
      requiresConfirmation: true,
    });
    expect(card("call_b")).toMatchObject({ status: "approval-required" });
    expect(await statusOf(context)).toBe("waiting");
    expect(context.events).toContainEqual(expect.objectContaining({ type: "session.activity", category: "permission" }));
    expect(context.controller.sessionOfTool(`${session.id}:call_a`)).toBe(session.id);
    expect(context.controller.toolDecisionInfo(`${session.id}:call_a`, { optionId: "allow_once" })).toEqual({ name: "이번만 허용", requiresConfirmation: true });

    await context.controller.resolveToolCall(`${session.id}:call_a`, { optionId: "allow_once" });
    await context.controller.resolveToolCall(`${session.id}:call_b`, { optionId: "reject_once", comment: "not now" });
    await settle();
    expect(uiResponses(child)).toEqual([
      { type: "extension_ui_response", id: "req-a", value: "Approve" },
      { type: "extension_ui_response", id: "req-b", value: "Deny" },
    ]);
    expect(child.sent("steer").at(-1)).toMatchObject({ message: "[bash 거절 사유] not now" });
    const after = await context.controller.getTranscript(session.id);
    expect(after.find((item) => item.id === `${session.id}:call_a`)).toMatchObject({ status: "approved" });
    expect(after.find((item) => item.id === `${session.id}:call_b`)).toMatchObject({ status: "denied" });
    expect(after.find((item) => item.id === `${session.id}:call_b`)).not.toHaveProperty("permissionOptions");
    expect(await statusOf(context)).toBe("running");
    await expect(context.controller.resolveToolCall(`${session.id}:call_a`, { optionId: "allow_once" })).rejects.toThrow("No pending permission");
  });

  it("answers a card with omp's session grant label, wherever the answer comes from", async () => {
    const context = setup();
    const { session, child } = await working(context);
    child.emitFrames(
      { type: "tool_execution_start", toolCallId: "call_s", toolName: "bash", args: { command: "echo s" } },
      { type: "extension_ui_request", id: "req-s", method: "select", title: "Allow tool: bash\nCommand: echo s", options: ["Approve", "Approve bash for this session", "Deny"] },
    );
    await settle();
    await context.controller.resolveToolCall(`${session.id}:call_s`, { optionId: "allow_session" });
    expect(uiResponses(child).at(-1)).toEqual({ type: "extension_ui_response", id: "req-s", value: "Approve bash for this session" });
    expect(child.sent("steer")).toEqual([]);
  });

  it("records what the person allowed for the session on the chat's row, until omp's process ends", async () => {
    const context = setup();
    const { session, child } = await working(context);
    const allowances = async () => (await context.controller.listSessions())[0]!.sessionAllowances;
    expect(await allowances()).toBeUndefined();
    child.emitFrames(
      { type: "tool_execution_start", toolCallId: "call_1", toolName: "bash", args: { command: "echo 1" } },
      { type: "extension_ui_request", id: "req-1", method: "select", title: "Allow tool: bash\nCommand: echo 1", options: ["Approve", "Approve bash for this session", "Deny"] },
      { type: "tool_execution_start", toolCallId: "call_2", toolName: "edit", args: { path: "src/a.ts" } },
      {
        type: "extension_ui_request",
        id: "req-2",
        method: "select",
        title: "Allow tool: edit\nPath: src/a.ts",
        options: ["Approve Directory: src", "Always Approve Directory: src", "Approve Once", "Deny"],
      },
    );
    await settle();
    await context.controller.resolveToolCall(`${session.id}:call_1`, { optionId: "allow_once" });
    expect(await allowances()).toBeUndefined();
    await context.controller.resolveToolCall(`${session.id}:call_2`, { optionId: "allow_once" });
    expect(await allowances()).toBeUndefined();

    child.emitFrames(
      { type: "tool_execution_start", toolCallId: "call_3", toolName: "bash", args: { command: "echo 3" } },
      { type: "extension_ui_request", id: "req-3", method: "select", title: "Allow tool: bash\nCommand: echo 3", options: ["Approve", "Approve bash for this session", "Deny"] },
      { type: "tool_execution_start", toolCallId: "call_4", toolName: "edit", args: { path: "src/b.ts" } },
      {
        type: "extension_ui_request",
        id: "req-4",
        method: "select",
        title: "Allow tool: edit\nPath: src/b.ts",
        options: ["Approve Directory: src", "Always Approve Directory: src", "Approve Once", "Deny"],
      },
    );
    await settle();
    context.events.length = 0;
    await context.controller.resolveToolCall(`${session.id}:call_3`, { optionId: "allow_session" });
    await context.controller.resolveToolCall(`${session.id}:call_4`, { optionId: "grant-folder" });
    expect(await allowances()).toEqual([
      { id: "tool:bash", scope: "tool", tool: "bash" },
      { id: "folder:edit:src:", scope: "folder", tool: "edit", target: "src" },
    ]);
    expect(context.events.filter((event) => event.type === "session.updated").at(-1)).toMatchObject({
      session: { sessionAllowances: [{ id: "tool:bash" }, { id: "folder:edit:src:" }] },
    });

    child.emitFrames(
      { type: "tool_execution_start", toolCallId: "call_5", toolName: "bash", args: { command: "echo 5" } },
      { type: "extension_ui_request", id: "req-5", method: "select", title: "Allow tool: bash\nCommand: echo 5", options: ["Approve", "Approve bash for this session", "Deny"] },
      { type: "tool_execution_start", toolCallId: "call_6", toolName: "edit", args: { path: "src/c.ts" } },
      {
        type: "extension_ui_request",
        id: "req-6",
        method: "select",
        title: "Allow tool: edit\nPath: src/c.ts",
        options: ["Approve Directory: src", "Always Approve Directory: lib", "Approve Once", "Deny"],
      },
    );
    await settle();
    await context.controller.resolveToolCall(`${session.id}:call_5`, { optionId: "allow_session" });
    await context.controller.resolveToolCall(`${session.id}:call_6`, { optionId: "grant-folder-always" });
    expect(await allowances()).toHaveLength(2);

    child.exit(0);
    await settle();
    expect(await allowances()).toBeUndefined();
    expect(context.events.filter((event) => event.type === "session.updated").at(-1)).toMatchObject({ session: { id: session.id } });
    expect((context.events.filter((event) => event.type === "session.updated").at(-1) as { session: { sessionAllowances?: unknown } }).session.sessionAllowances).toBeUndefined();
  });

  it("answers from a project command rule without a card, and saves a rule a card asks for", async () => {
    const context = setup({ rules: { "echo ": "allow" } });
    const { session, child } = await working(context);
    child.emitFrames(
      { type: "tool_execution_start", toolCallId: "call_r", toolName: "bash", args: { command: "echo ok" } },
      { type: "extension_ui_request", id: "req-r", method: "select", title: "Allow tool: bash\nCommand: echo ok", options: ["Approve", "Deny"] },
      { type: "tool_execution_start", toolCallId: "call_s", toolName: "bash", args: { command: "npm test" } },
      { type: "extension_ui_request", id: "req-s", method: "select", title: "Allow tool: bash\nCommand: npm test", options: ["Approve", "Deny"] },
    );
    await settle();
    expect(uiResponses(child)).toEqual([{ type: "extension_ui_response", id: "req-r", value: "Approve" }]);
    const rows = await context.controller.getTranscript(session.id);
    expect(rows.find((item) => item.id === `${session.id}:call_r`)).toMatchObject({ status: "approved", autoDecision: { prefix: "echo ", decision: "allow" } });
    await context.controller.resolveToolCall(`${session.id}:call_s`, { optionId: "allow_once", rule: { prefix: "npm test" } });
    expect(context.addRule).toHaveBeenCalledWith(context.workspace, "npm test", "allow");
    expect(uiResponses(child).at(-1)).toEqual({ type: "extension_ui_response", id: "req-s", value: "Approve" });
  });

  it("shows a prompt it cannot pair as a card of its own, and closes it when omp cancels it", async () => {
    const context = setup();
    const { session, child } = await working(context);
    child.emitFrames({ type: "extension_ui_request", id: "req-x", method: "select", title: "Allow tool: write\nPath: notes.md", options: ["Approve", "Deny"] });
    await settle();
    const id = `${session.id}:ui:approval-req-x`;
    expect((await context.controller.getTranscript(session.id)).find((item) => item.id === id)).toMatchObject({
      kind: "tool",
      name: "write",
      description: "Path: notes.md",
      status: "approval-required",
    });
    child.emitFrames({ type: "extension_ui_request", id: "c1", method: "cancel", targetId: "req-x" });
    await settle();
    expect((await context.controller.getTranscript(session.id)).find((item) => item.id === id)).toMatchObject({ status: "cancelled" });
    expect(await statusOf(context)).toBe("running");
  });

  it("asks the ask tool's form as question cards and answers with its data once every field has one", async () => {
    const context = setup();
    const { session, child } = await working(context);
    child.emitFrames({
      type: "extension_ui_request",
      id: "form-1",
      method: "form",
      html: '<form><fieldset><legend>Pick a color</legend><label><input type="radio" name="color" value="Red"> Red</label><label><input type="radio" name="color" value="Blue"> Blue</label></fieldset><label>Why <input type="text" name="why"></label></form>',
    });
    await settle();
    const pending = await context.controller.listPendingQuestions(session.id);
    expect(pending.map((card) => [card.question, card.options.map((option) => option.label)])).toEqual([
      ["Pick a color", ["Red", "Blue"]],
      ["Why", []],
    ]);
    expect(await statusOf(context)).toBe("waiting");
    await context.controller.answerQuestion(session.id, pending[0]!.id, { selected: ["Blue"] });
    expect(uiResponses(child)).toEqual([]);
    await context.controller.answerQuestion(session.id, pending[1]!.id, { selected: [], custom: "calm" });
    await settle();
    expect(uiResponses(child)).toEqual([{ type: "extension_ui_response", id: "form-1", data: { color: "Blue", why: "calm" } }]);
    const cards = (await context.controller.getTranscript(session.id)).filter((item) => item.kind === "question");
    expect(cards.map((card) => card.kind === "question" && [card.status, card.answerSummary])).toEqual([
      ["answered", "Blue"],
      ["answered", "calm"],
    ]);
    expect(await statusOf(context)).toBe("running");
  });

  it("keeps a card open with a reason when the answer does not fit, and maps confirm, input and notify", async () => {
    const context = setup();
    const { session, child } = await working(context);
    child.emitFrames(
      { type: "extension_ui_request", id: "f", method: "form", html: '<form><label>Env <select name="env"><option value="dev">Dev</option></select></label></form>' },
      { type: "extension_ui_request", id: "c", method: "confirm", title: "Overwrite?", message: "notes.md exists" },
      { type: "extension_ui_request", id: "i", method: "input", title: "Branch name" },
      { type: "extension_ui_request", id: "n", method: "notify", message: "Indexed 3 files", notifyType: "info" },
      { type: "extension_ui_request", id: "w", method: "setWidget", widgetKey: "x" },
    );
    await settle();
    const [envCard, confirmCard, inputCard] = await context.controller.listPendingQuestions(session.id);
    await context.controller.answerQuestion(session.id, envCard!.id, { selected: [], custom: "prod" });
    expect((await context.controller.listPendingQuestions(session.id))[0]).toMatchObject({ status: "rejected", error: "목록에서 골라 주세요" });
    expect(confirmCard).toMatchObject({ question: "Overwrite?\nnotes.md exists", options: [{ label: "예" }, { label: "아니요" }] });
    await context.controller.answerQuestion(session.id, confirmCard!.id, { selected: ["예"] });
    await context.controller.answerQuestion(session.id, inputCard!.id, { selected: [], custom: "feat/x" });
    await settle();
    expect(uiResponses(child)).toEqual([
      { type: "extension_ui_response", id: "c", confirmed: true },
      { type: "extension_ui_response", id: "i", value: "feat/x" },
    ]);
    const notice = (await context.controller.getTranscript(session.id)).find((item) => item.kind === "notice");
    expect(notice).toMatchObject({ title: "omp", content: "Indexed 3 files", tone: "neutral" });
  });

  it("closes the open cards when omp ends", async () => {
    const context = setup();
    const { session, child } = await working(context);
    child.emitFrames({ type: "extension_ui_request", id: "i", method: "input", title: "Branch name" });
    await settle();
    child.exit(1);
    await settle();
    expect(context.events).toContainEqual(expect.objectContaining({ type: "question.updated", question: expect.objectContaining({ status: "closed", answerable: false }) }));
    expect(await context.controller.listPendingQuestions(session.id)).toEqual([]);
  });
});

describe("OmpRpcController model, commands, compaction, queue and side questions (P4)", () => {
  it("offers omp's model picker and thinking levels to the composer, and changes them", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    for (let tries = 0; tries < 20 && !context.events.some((event) => event.type === "session.config" && event.options[0]?.scopes); tries += 1) await settle();
    const config = context.events.filter((event) => event.type === "session.config").at(-1);
    expect(config).toMatchObject({
      sessionId: session.id,
      options: [
        { id: "model", category: "model", currentValue: "opencodex/deepseek-flash", options: [{ value: "opencodex/deepseek-flash", name: "DeepSeek Flash", group: "opencodex", kind: "model" }, { value: "anthropic/claude-x" }] },
        { id: "thinking", category: "thought_level", currentValue: "low", options: [{ value: "off" }, { value: "auto" }, { value: "low" }, { value: "high" }] },
      ],
    });
    const model = config?.type === "session.config" ? config.options.find((option) => option.id === "model") : undefined;
    expect(model?.options?.map((choice) => choice.catalog)).toEqual([
      { provider: "opencodex", recent: true, tokensPerSecond: 132, contextWindow: 950000, cost: { input: 0, output: 0 } },
      { provider: "anthropic", roles: [{ role: "smol", label: "SMOL" }], intelligence: 61.5, contextWindow: 200000, cost: { input: 3, output: 15 } },
    ]);
    expect(model?.scopes).toEqual([
      { id: "default", name: "메인", enabled: true, current: "DeepSeek Flash" },
      { id: "smol", name: "smol", enabled: false, current: "Claude X" },
    ]);
    await context.controller.setSessionConfig(session.id, "model", "opencodex/opengateway/deepseek/flash");
    await context.controller.setSessionConfig(session.id, "thinking", "auto");
    await expect(context.controller.cycleThinking(session.id)).resolves.toBe("high");
    const child = context.processes[0]!.child;
    expect(child.sent("set_model")[0]).toMatchObject({ provider: "opencodex", modelId: "opengateway/deepseek/flash" });
    expect(child.sent("set_thinking_level")[0]).toMatchObject({ level: "auto" });
    await expect(context.controller.setSessionConfig(session.id, "model", "bad")).rejects.toThrow("provider/id");
  });

  it("follows omp's command list, compaction and retries on the row", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    const child = context.processes[0]!.child;
    child.emitFrames(
      { type: "available_commands_update", commands: [{ name: "btw", description: "Side question", source: "builtin" }, { description: "nameless" }] },
      { type: "manual_compaction_start" },
      { type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: "overloaded" },
    );
    await settle();
    const goalCommand = { name: "goal", description: "목표 모드: 목표 정하기, pause, resume, drop", hint: "[set] <목표>" };
    const shellCommand = { name: "!", description: "셸 명령 실행 (!!: 모델 컨텍스트에 넣지 않음)", hint: "<명령>" };
    expect(context.events).toContainEqual({ type: "session.commands", sessionId: session.id, commands: [{ name: "btw", description: "Side question" }, shellCommand, goalCommand] });
    expect(context.events).toContainEqual({
      type: "session.commands",
      sessionId: session.id,
      commands: [
        { name: "compact", description: "Compact the context", hint: "[instructions]" },
        { name: "btw", description: "대화에 남기지 않고 묻는 사이드 질문", hint: "<질문>" },
        shellCommand,
        goalCommand,
      ],
    });
    const row = (await context.controller.listSessions())[0]!;
    expect(row).toMatchObject({ phase: "compacting", retry: { attempt: 1, maxAttempts: 3, error: "overloaded" } });
    child.emitFrames({ type: "manual_compaction_end", aborted: false }, { type: "auto_retry_end", success: true, attempt: 1 });
    await settle();
    const settled = (await context.controller.listSessions())[0]!;
    expect(settled.phase).toBeUndefined();
    expect(settled.retry).toBeUndefined();
    await context.controller.compactSession(session.id);
    expect(child.sent("compact")).toHaveLength(1);
  });

  it("lists omp's queue and delivers it now, and steers or queues a running turn", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.sendMessage(session.id, { text: "first", images: [], files: [] });
    const child = context.processes[0]!.child;
    child.emitFrames({ type: "queue_update", steering: ["a"], followUp: ["b"], liveSteered: 0 });
    await settle();
    expect(await context.controller.listQueuedMessages(session.id)).toEqual([
      { id: "steer-0", text: "a", mode: "steer", label: "a" },
      { id: "follow-0", text: "b", mode: "followUp", label: "b" },
    ]);
    await expect(context.controller.flushQueuedNow(session.id)).resolves.toBe(true);
    await context.controller.steerSession(session.id, { text: "steer it", images: [], files: [] });
    await context.controller.queueFollowUp(session.id, { text: "later", images: [], files: [] });
    expect(child.sent("steer").at(-1)).toMatchObject({ message: "steer it" });
    expect(child.sent("follow_up").at(-1)).toMatchObject({ message: "later" });
  });

  it("answers a side question from omp's btw record", async () => {
    const context = setup();
    const session = await newChat(context);
    const answer = context.controller.askSideQuestion(session.id, "what is this repo?");
    await settle();
    const child = context.processes[0]!.child;
    expect(child.sent("btw")[0]).toMatchObject({ question: "what is this repo?" });
    child.emitFrames(
      { type: "btw_delta", recordId: "btw-1", delta: "A desk" },
      { type: "btw_record", record: { id: "btw-1", leafId: null, question: "q", answer: "A desktop app.", status: "complete", createdAt: 1, updatedAt: 2 } },
    );
    await expect(answer).resolves.toBe("A desktop app.");
  });

  it("predicts the next input with GJC's request and strict JSON reply", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    const child = context.processes[0]!.child;
    const suggestion = context.controller.suggestNextInput(session.id);
    await settle();
    expect(child.sent("btw")[0]).toMatchObject({ type: "btw", question: PROMPT_SUGGESTION_REQUEST });
    child.emitFrames({
      type: "btw_record",
      record: { id: "btw-1", status: "complete", answer: '```json\n{"suggestion":" add a test for it "}\n```', question: "q" },
    });
    await expect(suggestion).resolves.toBe("add a test for it");
  });

  it("treats a reply outside the JSON contract as no suggestion", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    const child = context.processes[0]!.child;
    const suggestion = context.controller.suggestNextInput(session.id);
    await settle();
    child.emitFrames({
      type: "btw_record",
      record: { id: "btw-1", status: "complete", answer: "add a test for it", question: "q" },
    });
    await expect(suggestion).resolves.toBeNull();
  });

  it("asks omp nothing while the suggestion setting is off", async () => {
    const context = setup({ promptSuggestions: false });
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    const child = context.processes[0]!.child;
    await expect(context.controller.suggestNextInput(session.id)).resolves.toBeNull();
    expect(child.sent("btw")).toEqual([]);
  });

  it("does not ask for a suggestion while a turn is working", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.sendMessage(session.id, { text: "go", images: [], files: [] });
    const child = context.processes[0]!.child;
    await expect(context.controller.suggestNextInput(session.id)).resolves.toBeNull();
    expect(child.sent("btw")).toEqual([]);
  });

  it("asks for the away recap once a finished turn stays idle, without a label", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const context = setup({ recapIdleMs: 5 });
      const session = await newChat(context);
      await context.controller.refreshSessionContext(session.id);
      await context.controller.sendMessage(session.id, { text: "go", images: [], files: [] });
      const child = context.processes[0]!.child;
      child.emitFrames({ type: "prompt_result", id: child.sent("prompt")[0]!.id, agentInvoked: true, status: "completed", sessionSettled: true });
      await settle();
      vi.advanceTimersByTime(5);
      await settle();
      expect(child.sent("btw")).toHaveLength(1);
      child.emitFrames({
        type: "btw_record",
        record: { id: "btw-1", status: "complete", answer: "- finished the review\n- next: ship it", question: "q" },
      });
      await settle();
      expect(context.events).toContainEqual({
        type: "transcript.appended",
        item: expect.objectContaining({ kind: "notice", title: "", content: "- finished the review\n- next: ship it", tone: "neutral", hideTitle: true }),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes the away recap away when the next turn starts", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const context = setup({ recapIdleMs: 5 });
      const session = await newChat(context);
      await context.controller.refreshSessionContext(session.id);
      await context.controller.sendMessage(session.id, { text: "go", images: [], files: [] });
      const child = context.processes[0]!.child;
      child.emitFrames(
        { type: "message_start", messageId: "m1", message: { role: "user", content: [{ type: "text", text: "go" }] } },
        { type: "message_end", messageId: "m1", message: { role: "user", content: [{ type: "text", text: "go" }] } },
      );
      child.emitFrames({ type: "prompt_result", id: child.sent("prompt")[0]!.id, agentInvoked: true, status: "completed", sessionSettled: true });
      await settle();
      vi.advanceTimersByTime(5);
      await settle();
      child.emitFrames({ type: "btw_record", record: { id: "btw-1", status: "complete", answer: "- finished", question: "q" } });
      await settle();
      const recap = context.events.find((event) => event.type === "transcript.appended" && event.item.kind === "notice" && event.item.hideTitle === true);
      expect(recap).toBeDefined();
      const recapId = (recap as Extract<AgentEvent, { type: "transcript.appended" }>).item.id;
      await context.controller.getTranscriptChanges(session.id);
      const before = context.events.length;
      await context.controller.sendMessage(session.id, { text: "next", images: [], files: [] });
      const removed = context.events.slice(before).flatMap((event) => (event.type === "transcript.removed" ? [event] : []));
      expect(removed).toHaveLength(1);
      expect(removed[0]!.itemId).toBe(recapId);
      const after = await context.controller.getTranscriptChanges(session.id);
      expect(after.items.some((item) => item.id === recapId)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("OmpRpcController status line and subagents (P6)", () => {
  it("tells the status line how long the turn runs, what it does, its todo progress and context", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.sendMessage(session.id, { text: "go", images: [], files: [] });
    const child = context.processes[0]!.child;
    child.emitFrames({ type: "agent_start" }, { type: "tool_execution_start", toolCallId: "c1", toolName: "bash", args: { command: "npm test" } });
    await settle();
    const row = (await context.controller.listSessions())[0]!;
    expect(row.liveStatus).toMatchObject({ activity: "bash · npm test", contextPercent: 1.5 });
    expect(row.liveStatus?.turnStartedAtMs).toEqual(expect.any(Number));
  });

  it("lists the subagents omp reports, with what their progress says", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    const child = context.processes[0]!.child;
    expect(child.sent("set_subagent_subscription")[0]).toMatchObject({ level: "progress" });
    child.emitFrames(
      { type: "subagent_lifecycle", payload: { id: "sa-1", agent: "scout", status: "started", description: "find the parser", sessionFile: "/tmp/sa-1.jsonl" } },
      { type: "subagent_progress", payload: { id: "sa-1", progress: { status: "running", model: "deepseek-flash", toolCount: 3, contextTokens: 5000, contextWindow: 100000, cost: 0.0123, lastActivity: "grep parser" } } },
    );
    await settle();
    expect(await context.controller.listSubagents(session.id)).toEqual([
      {
        id: "sa-1",
        label: "scout",
        status: "running",
        objective: "find the parser",
        model: "deepseek-flash",
        costUsd: 0.0123,
        contextTokens: 5000,
        contextWindow: 100000,
        toolCount: 3,
        recent: "grep parser",
        sessionFile: "/tmp/sa-1.jsonl",
      },
    ]);
  });
});

describe("OmpRpcController subagents on the status line", () => {
  it("shows the subagents that run, and those this turn finished, until the turn ends", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.sendMessage(session.id, { text: "go", images: [], files: [] });
    const child = context.processes[0]!.child;
    child.emitFrames(
      { type: "agent_start" },
      { type: "subagent_lifecycle", payload: { id: "sa-1", agent: "scout", agentSource: "bundled", status: "started", description: "find the parser", index: 0 } },
      {
        type: "subagent_progress",
        payload: { index: 0, agent: "scout", agentSource: "bundled", task: "find the parser", progress: { id: "sa-1", status: "running", toolCount: 2, durationMs: 4000, recentTools: [{ name: "grep" }] } },
      },
      { type: "subagent_lifecycle", payload: { id: "sa-2", agent: "reviewer", agentSource: "bundled", status: "completed", index: 1 } },
    );
    await settle();
    const during = (await context.controller.listSessions())[0]!.liveStatus?.subagents;
    expect(during).toEqual([
      expect.objectContaining({ id: "sa-1", label: "scout", status: "running", objective: "find the parser", toolCount: 2, recent: "grep", startedAtMs: expect.any(Number) }),
      expect.objectContaining({ id: "sa-2", label: "reviewer", status: "completed" }),
    ]);
    expect(during![1]).not.toHaveProperty("startedAtMs");
    child.emitFrames({ type: "prompt_result", id: child.sent("prompt")[0]!.id, agentInvoked: true, status: "completed", sessionSettled: true });
    await settle();
    expect((await context.controller.listSessions())[0]!.liveStatus?.subagents).toEqual([expect.objectContaining({ id: "sa-1", status: "running" })]);
  });

  it("tells the app when a subagent moves, without waiting for the panel", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const context = setup();
      const session = await newChat(context);
      await context.controller.refreshSessionContext(session.id);
      const child = context.processes[0]!.child;
      const updates = () => context.events.filter((event) => event.type === "session.updated").length;
      await settle();
      const before = updates();
      child.emitFrames(
        { type: "subagent_lifecycle", payload: { id: "sa-1", agent: "scout", agentSource: "bundled", status: "started", index: 0 } },
        { type: "subagent_progress", payload: { index: 0, agent: "scout", agentSource: "bundled", task: "t", progress: { id: "sa-1", status: "running", toolCount: 1 } } },
      );
      await settle();
      expect(updates()).toBe(before);
      vi.advanceTimersByTime(250);
      await settle();
      expect(updates()).toBe(before + 1);
      expect(context.events.filter((event) => event.type === "session.updated").at(-1)).toMatchObject({
        session: { id: session.id, liveStatus: { subagents: [expect.objectContaining({ id: "sa-1", toolCount: 1 })] } },
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("OmpRpcController background subagents", () => {
  const started = (id: string, parentToolCallId = "call-task") => ({
    type: "subagent_lifecycle",
    payload: { id, agent: "task", agentSource: "bundled", status: "started", index: 0, parentToolCallId, detached: true },
  });
  const progress = (id: string, status: string) => ({
    type: "subagent_progress",
    payload: { index: 0, agent: "task", agentSource: "bundled", task: "t", detached: true, progress: { id, status, toolCount: 1 } },
  });

  it("keeps a session whose task spawned background agents working after the turn ends, and points at the task card", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.sendMessage(session.id, { text: "go", images: [], files: [] });
    const child = context.processes[0]!.child;
    child.emitFrames({ type: "agent_start" }, started("RustCore"), progress("RustCore", "running"));
    child.emitFrames({ type: "prompt_result", id: child.sent("prompt")[0]!.id, agentInvoked: true, status: "completed", sessionSettled: true });
    await settle();
    const row = (await context.controller.listSessions())[0]!;
    expect(row).toMatchObject({ status: "idle", phase: "background" });
    expect(row.liveStatus?.subagents).toEqual([
      expect.objectContaining({ id: "RustCore", status: "running", toolItemId: `${session.id}:call-task` }),
    ]);
  });

  it("takes an ended lifecycle over the last progress, and a restart over the old end", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    const child = context.processes[0]!.child;
    child.emitFrames(started("RustCore"), progress("RustCore", "running"), { type: "subagent_lifecycle", payload: { id: "RustCore", agent: "task", agentSource: "bundled", status: "completed", index: 0 } });
    child.emitFrames(progress("RustCore", "running"));
    await settle();
    expect((await context.controller.listSubagents(session.id)).map((agent) => agent.status)).toEqual(["completed"]);
    const row = (await context.controller.listSessions())[0]!;
    expect(row.phase).toBeUndefined();
    expect(row.liveStatus?.subagents).toBeUndefined();
    child.emitFrames(started("RustCore"));
    await settle();
    expect((await context.controller.listSubagents(session.id)).map((agent) => agent.status)).toEqual(["running"]);
  });

  it("ends a subagent omp no longer lists, once its events have gone quiet", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let running: Record<string, unknown>[] = [{ id: "RustCore", status: "running", progress: { id: "RustCore", status: "running" } }];
      const context = setup({ runningSubagents: () => running });
      const session = await newChat(context);
      await context.controller.refreshSessionContext(session.id);
      const child = context.processes[0]!.child;
      child.emitFrames(started("RustCore"), progress("RustCore", "running"));
      await settle();
      running = [];
      expect((await context.controller.listSubagents(session.id)).map((agent) => agent.status)).toEqual(["running"]);
      vi.setSystemTime(Date.now() + 6_000);
      expect((await context.controller.listSubagents(session.id)).map((agent) => agent.status)).toEqual(["completed"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("OmpRpcController background jobs", () => {
  const RUNNING = ["Background Jobs", "Running: 1", "", "```text", "[bg-1] bash (running) \u2014 2m 3s", "  npm run dev", "```"].join("\n");

  it("reads /jobs while omp says async work is pending, shows the running jobs, and stops once none are left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let report = RUNNING;
      const context = setup({ pendingAsync: () => true, jobsReport: () => report });
      const session = await newChat(context);
      await context.controller.refreshSessionContext(session.id);
      const child = context.processes[0]!.child;
      await settle();
      vi.advanceTimersByTime(300);
      await settle();
      expect(child.sent("prompt").filter((frame) => frame.message === "/jobs")).toHaveLength(1);
      const row = (await context.controller.listSessions())[0]!;
      expect(row.phase).toBe("background");
      expect(row.liveStatus?.jobs).toEqual([expect.objectContaining({ id: "bg-1", type: "bash", status: "running", detail: "npm run dev" })]);
      expect(context.events.some((event) => event.type === "session.notice")).toBe(false);
      report = "No background jobs running.";
      vi.advanceTimersByTime(5_000);
      await settle();
      expect(child.sent("prompt").filter((frame) => frame.message === "/jobs")).toHaveLength(2);
      const after = (await context.controller.listSessions())[0]!;
      expect(after.phase).toBeUndefined();
      expect(after.liveStatus?.jobs).toBeUndefined();
      vi.advanceTimersByTime(20_000);
      await settle();
      expect(child.sent("prompt").filter((frame) => frame.message === "/jobs")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not read /jobs while a turn runs, nor when omp has no async work", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let pending = false;
      const context = setup({ pendingAsync: () => pending, jobsReport: () => RUNNING });
      const session = await newChat(context);
      await context.controller.refreshSessionContext(session.id);
      const child = context.processes[0]!.child;
      vi.advanceTimersByTime(10_000);
      await settle();
      expect(child.sent("prompt").filter((frame) => frame.message === "/jobs")).toHaveLength(0);
      pending = true;
      await context.controller.sendMessage(session.id, { text: "go", images: [], files: [] });
      child.emitFrames({ type: "agent_start" });
      await context.controller.refreshSessionContext(session.id);
      vi.advanceTimersByTime(10_000);
      await settle();
      expect(child.sent("prompt").filter((frame) => frame.message === "/jobs")).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("OmpRpcController context breakdown", () => {
  it("reads omp's /context report with no model call or row, with the model and where auto-compaction starts", async () => {
    const context = setup();
    const session = await newChat(context);
    const before = context.events.length;
    const breakdown = await context.controller.getContextBreakdown(session.id);
    const child = context.processes[0]!.child;
    expect(child.sent("prompt").map((frame) => frame.message)).toEqual(["/context"]);
    expect(context.prompts()).toBe(0);
    expect(breakdown).toMatchObject({
      model: "DeepSeek Flash",
      contextWindow: 950000,
      usedTokens: 14350,
      autoCompactBufferTokens: 142500,
      freeTokens: 793150,
      autoCompactAtTokens: 807500,
    });
    expect(breakdown!.categories.map((category) => [category.id, category.tokens])).toEqual([
      ["systemPrompt", 1861],
      ["systemTools", 5743],
      ["systemContext", 0],
      ["instructionFiles", 0],
      ["skills", 0],
      ["messages", 6746],
    ]);
    expect(context.events.slice(before).filter((event) => event.type.startsWith("transcript"))).toEqual([]);
    const row = (await context.controller.listSessions())[0]!;
    expect(row.liveStatus).toMatchObject({ contextPercent: 1.5, contextTokens: 14350, contextWindow: 950000 });
  });
});

describe("OmpRpcController slash commands omp answers itself", () => {
  it("leaves the chat idle and shows what the command printed", async () => {
    const context = setup();
    const session = await newChat(context);
    await expect(context.controller.sendMessage(session.id, { text: "/session", images: [], files: [] })).resolves.toBe("prompt");
    await settle();
    expect((await context.controller.listSessions())[0]!.status).toBe("idle");
    const notice = context.events.find((event) => event.type === "transcript.appended" && event.item.kind === "notice");
    expect(notice).toMatchObject({ item: { kind: "notice", title: "omp", content: "Session\n  Messages: 4", tone: "neutral" } });
  });

  it("shows no notice for the report the context dialog reads", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.getContextBreakdown(session.id);
    expect(context.events.some((event) => event.type === "transcript.appended" && event.item.kind === "notice")).toBe(false);
  });
});

describe("OmpRpcController goal mode", () => {
  it("sets a goal from /goal, shows it on the goal row with omp's operations, and pauses, resumes and drops it", async () => {
    const context = setup();
    const session = await newChat(context);
    await expect(context.controller.getGoal(session.id)).resolves.toMatchObject({ enabled: false });
    await expect(context.controller.sendMessage(session.id, { text: "/goal ship the parser", images: [], files: [] })).resolves.toBe("prompt");
    const child = context.processes[0]!.child;
    expect(child.sent("goal").at(-1)).toMatchObject({ op: "create", objective: "ship the parser" });
    expect(child.sent("prompt")).toEqual([]);
    await expect(context.controller.getGoal(session.id)).resolves.toEqual({
      enabled: true,
      mode: "active",
      objective: "ship the parser",
      completed: 0,
      total: 0,
      operations: ["pause", "resume", "drop"],
    });
    await expect(context.controller.operateGoal(session.id, "pause")).resolves.toMatchObject({ mode: "paused" });
    await context.controller.sendMessage(session.id, { text: "/goal resume", images: [], files: [] });
    await expect(context.controller.getGoal(session.id)).resolves.toMatchObject({ mode: "active" });
    await expect(context.controller.operateGoal(session.id, "complete")).rejects.toMatchObject({ code: "unsupported" });
    await expect(context.controller.sendMessage(session.id, { text: "/goal budget 5000", images: [], files: [] })).resolves.toMatchObject({ kind: "not_executed" });
    await expect(context.controller.operateGoal(session.id, "drop")).resolves.toMatchObject({ enabled: false });
    expect(context.prompts()).toBe(0);
  });
});

describe("OmpRpcController subagent control", () => {
  it("stops a subagent, tells it more, and reads its conversation as the panel's rows", async () => {
    const context = setup();
    const session = await newChat(context);
    await expect(context.controller.cancelSubagent(session.id, "sa-1")).resolves.toBe(false);
    await expect(context.controller.steerSubagent(session.id, "sa-1", "x")).rejects.toThrow("not running");
    await context.controller.refreshSessionContext(session.id);
    const child = context.processes[0]!.child;
    await expect(context.controller.cancelSubagent(session.id, "sa-1")).resolves.toBe(true);
    await expect(context.controller.cancelSubagent(session.id, "sa-2")).resolves.toBe(false);
    await context.controller.steerSubagent(session.id, "sa-1", "  also check tests  ");
    expect(child.sent("steer_subagent")[0]).toMatchObject({ subagentId: "sa-1", message: "also check tests" });
    await expect(context.controller.getSubagentMessages(session.id, "sa-1")).resolves.toEqual([
      { role: "user", text: "find the parser" },
      { role: "assistant", text: "Looking." },
      { role: "tool", tool: "grep", text: "parse" },
      { role: "tool", tool: "grep", text: "src/parse.ts" },
      { role: "tool", tool: "read", text: "ENOENT", error: true },
    ]);
    expect(child.sent("get_subagent_messages")[0]).toMatchObject({ subagentId: "sa-1" });
  });
});

describe("OmpRpcController queue editing", () => {
  it("lists omp's queue on the row and sends a follow-up now or takes a message out", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    const child = context.processes[0]!.child;
    child.emitFrames({ type: "queue_update", steering: ["now"], followUp: ["later"] });
    await settle();
    const updated = context.events.filter((event) => event.type === "session.updated").at(-1);
    expect(updated).toMatchObject({
      session: {
        liveStatus: {
          queued: [
            { id: "steer-0", text: "now", mode: "steer", label: "now" },
            { id: "follow-0", text: "later", mode: "followUp", label: "later" },
          ],
        },
      },
    });
    await expect(context.controller.promoteQueuedMessage(session.id, "later")).resolves.toBe(true);
    await expect(context.controller.removeQueuedMessage(session.id, "now", "steer")).resolves.toBe(true);
    expect(child.sent("remove_queued_message")[0]).toMatchObject({ message: "now", queue: "steering" });
    await expect(context.controller.removeQueuedMessage(session.id, "later", "followUp")).resolves.toBe(false);
  });
});

describe("OmpRpcController switches", () => {
  it("shows omp's switches from its state and flips them", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    await settle();
    let row = (await context.controller.listSessions())[0]!;
    expect(row.liveStatus?.modes).toEqual([
      { id: "fast", enabled: false },
      { id: "autoCompaction", enabled: true },
      { id: "autoRetry", enabled: true, assumed: true },
    ]);
    await context.controller.setRuntimeMode(session.id, "fast", true);
    await context.controller.setRuntimeMode(session.id, "autoCompaction", false);
    await context.controller.setRuntimeMode(session.id, "autoRetry", false);
    const child = context.processes[0]!.child;
    expect(child.sent("set_fast_mode")[0]).toMatchObject({ enabled: true });
    expect(child.sent("set_auto_retry")[0]).toMatchObject({ enabled: false });
    row = (await context.controller.listSessions())[0]!;
    expect(row.liveStatus?.modes).toEqual([
      { id: "fast", enabled: true, inactive: true },
      { id: "autoCompaction", enabled: false },
      { id: "autoRetry", enabled: false },
    ]);
  });
});

describe("OmpRpcController session statistics", () => {
  it("reads cost, tokens and requests from get_session_stats", async () => {
    const context = setup();
    const session = await newChat(context);
    await expect(context.controller.getSessionStats(session.id)).resolves.toEqual({
      costUsd: 0.0123,
      tokens: { input: 724, output: 52, reasoning: 3, cacheRead: 43520, cacheWrite: 0, total: 44296 },
      requests: 3,
      userMessages: 2,
      toolCalls: 1,
      premiumRequests: 0,
    });
    expect(context.prompts()).toBe(0);
  });
});

describe("OmpRpcController model settings", () => {
  const ROLES = { default: "opencodex/deepseek-flash:low", smol: "anthropic/claude-x" };
  const row = (provider: string, id: string, name: string, roles: { role: string; auto?: boolean }[] = [], current = false) => ({
    provider,
    id,
    name,
    ...(roles.length > 0 ? { roles } : {}),
    ...(current ? { current: true } : {}),
  });
  const picked = {
    rows: [row("opencodex", "deepseek-flash", "DeepSeek Flash", [{ role: "default" }], true), row("anthropic", "claude-x", "Claude X", [{ role: "smol" }])],
    recent: 1,
    total: 2,
  };
  const rolesOf = (snapshot: { models: { value: string; roles?: { role: string }[] }[] }, value: string) => snapshot.models.find((model) => model.value === value)?.roles?.map((role) => role.role);

  it("answers the dialog from this chat's omp (picker, catalog, sign-ins) and omp's own settings", async () => {
    const config = fakeOmpConfig({ modelRoles: ROLES, "retry.fallbackChains": { default: ["anthropic/claude-x"] } });
    const context = setup({ configRunner: config.run });
    const session = await newChat(context);
    const snapshot = await context.controller.getModelSettings(session.id);
    expect(context.configInputs).toEqual([{ binary: "/bin/omp", cwd: context.workspace, env: { PATH: "/usr/bin", HOME: "/Users/me" } }]);
    expect(config.calls).toEqual([["list", "--json"]]);
    expect(snapshot.models.map((model) => [model.value, model.name, model.current, model.recent])).toEqual([
      ["opencodex/deepseek-flash", "DeepSeek Flash", true, true],
      ["anthropic/claude-x", "Claude X", undefined, undefined],
    ]);
    expect(snapshot.models[1]).toMatchObject({ intelligence: 61.5, contextWindow: 200000, cost: { input: 3, output: 15 } });
    expect(snapshot.currentModel).toBe("opencodex/deepseek-flash");
    expect(snapshot.roles.find((role) => role.id === "default")).toMatchObject({ model: "opencodex/deepseek-flash", thinking: "low", fallbacks: ["anthropic/claude-x"], cycle: 2 });
    expect(snapshot.roles.find((role) => role.id === "smol")).toMatchObject({ model: "anthropic/claude-x", cycle: 1 });
    expect(snapshot.providers).toEqual([{ id: "opencodex", models: 1, signedIn: true }, { id: "anthropic", models: 1 }]);
    const child = context.processes[0]!.child;
    expect(child.sent("get_login_providers")).toHaveLength(1);
    expect(child.sent("get_model_picker")[0]).toMatchObject({ limit: 1000 });
  });

  it("starts omp for a chat that has none yet, and reads the dialog twice from the one process", async () => {
    const context = setup({ configRunner: fakeOmpConfig({ modelRoles: ROLES }).run });
    const session = await newChat(context);
    expect(context.spawn).not.toHaveBeenCalled();
    await context.controller.getModelSettings(session.id);
    await context.controller.getModelSettings(session.id);
    expect(context.spawn).toHaveBeenCalledTimes(1);
  });

  it("writes a change through omp config, waits for the picker to show the new role, and refreshes the composer's models and state", async () => {
    const config = fakeOmpConfig({ modelRoles: ROLES });
    let pickerCalls = 0;
    const fresh = { rows: [row("opencodex", "deepseek-flash", "DeepSeek Flash", [{ role: "default" }, { role: "slow" }], true), row("anthropic", "claude-x", "Claude X", [{ role: "smol" }])], recent: 1, total: 2 };
    const context = setup({ configRunner: config.run, picker: () => (++pickerCalls <= 2 ? picked : fresh) });
    const session = await newChat(context);
    const snapshot = await context.controller.updateModelSettings(session.id, { type: "role", role: "slow", model: "opencodex/deepseek-flash", thinking: "high" });
    expect(config.store.modelRoles).toEqual({ ...ROLES, slow: "opencodex/deepseek-flash:high" });
    expect(config.writes()).toEqual([["set", "modelRoles", expect.any(String)]]);
    const child = context.processes[0]!.child;
    expect(child.sent("get_model_picker")).toHaveLength(3);
    expect(rolesOf(snapshot, "opencodex/deepseek-flash")).toEqual(["default", "slow"]);
    expect(snapshot.roles.find((role) => role.id === "slow")).toMatchObject({ model: "opencodex/deepseek-flash", thinking: "high" });
    expect(child.sent("get_available_models")).toHaveLength(1);
    expect(child.sent("get_state").length).toBeGreaterThanOrEqual(2);
    const configEvent = context.events.filter((event) => event.type === "session.config").at(-1);
    expect(JSON.stringify(configEvent)).toContain('"role":"slow"');
  });

  it("does not wait for the picker when a change leaves the roles alone", async () => {
    const config = fakeOmpConfig({ modelRoles: ROLES });
    const context = setup({ configRunner: config.run });
    const session = await newChat(context);
    const snapshot = await context.controller.updateModelSettings(session.id, { type: "cycle", order: ["default", "slow"] });
    expect(context.processes[0]!.child.sent("get_model_picker")).toHaveLength(1);
    expect(config.store.cycleOrder).toEqual(["default", "slow"]);
    expect(snapshot.roles.find((role) => role.id === "slow")).toMatchObject({ cycle: 2 });
  });

  it("gives up waiting for a role the picker never shows and still answers", async () => {
    const config = fakeOmpConfig({ modelRoles: ROLES });
    const context = setup({ configRunner: config.run, picker: () => picked });
    const session = await newChat(context);
    const snapshot = await context.controller.updateModelSettings(session.id, { type: "role", role: "slow", model: "opencodex/deepseek-flash" });
    expect(snapshot.roles.find((role) => role.id === "slow")).toMatchObject({ model: "opencodex/deepseek-flash" });
    expect(context.processes[0]!.child.sent("get_model_picker").length).toBeGreaterThan(5);
  });

  it("applies changes one at a time, each from the settings the one before left", async () => {
    const config = fakeOmpConfig({ modelRoles: ROLES }, { delayMs: 5 });
    const context = setup({ configRunner: config.run });
    const session = await newChat(context);
    await Promise.all([
      context.controller.updateModelSettings(session.id, { type: "role", role: "vision", model: "anthropic/claude-x" }),
      context.controller.updateModelSettings(session.id, { type: "role", role: "tiny", model: "opencodex/deepseek-flash" }),
      context.controller.updateModelSettings(session.id, { type: "fallbacks", role: "default", chain: ["anthropic/claude-x"] }),
    ]);
    expect(config.store.modelRoles).toMatchObject({ ...ROLES, vision: "anthropic/claude-x", tiny: "opencodex/deepseek-flash" });
    expect(config.store["retry.fallbackChains"]).toEqual({ default: ["anthropic/claude-x"] });
  });

  it("fails with omp's reason, leaves the composer's models alone, and takes the next change", async () => {
    const config = fakeOmpConfig({ modelRoles: ROLES }, { failSet: "cycleOrder" });
    const context = setup({ configRunner: config.run });
    const session = await newChat(context);
    await expect(context.controller.updateModelSettings(session.id, { type: "cycle", order: ["default"] })).rejects.toThrow("omp config set cycleOrder failed");
    expect(context.processes[0]!.child.sent("get_model_picker")).toHaveLength(0);
    await expect(context.controller.updateModelSettings(session.id, { type: "compaction", model: "anthropic/claude-x", tokens: 90000 })).resolves.toMatchObject({
      compaction: { modelThresholds: { "anthropic/claude-x": 90000 } },
    });
  });

  it("refuses a chat that does not exist", async () => {
    const context = setup({ configRunner: fakeOmpConfig().run });
    await expect(context.controller.getModelSettings("omp-00000000-0000-0000-0000-000000000000")).rejects.toThrow("omp chat not found");
  });
});

describe("OmpRpcController session name", () => {
  it("names omp's session when the chat is renamed, now or when its omp starts", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.renameSession(session.id, "before start");
    await context.controller.refreshSessionContext(session.id);
    const child = context.processes[0]!.child;
    expect(child.sent("set_session_name")).toMatchObject([{ name: "before start" }]);
    await context.controller.renameSession(session.id, "while running");
    expect(child.sent("set_session_name").at(-1)).toMatchObject({ name: "while running" });
    expect(context.controller.sessionTitle(session.id)).toBe("while running");
  });
});

describe("OmpRpcController HTML export", () => {
  it("asks omp to write the page where the save dialog chose", async () => {
    const context = setup();
    const session = await newChat(context);
    await expect(context.controller.exportSessionHtml(session.id, "/tmp/out/chat.html")).resolves.toBe("/tmp/out/chat.html");
    expect(context.processes[0]!.child.sent("export_html")[0]).toMatchObject({ outputPath: "/tmp/out/chat.html" });
  });
});

describe("OmpRpcController tree, fork and branch", () => {
  it("flattens omp's tree with the current branch first and marked", async () => {
    const context = setup();
    const session = await newChat(context);
    await expect(context.controller.getSessionTree(session.id)).resolves.toEqual([
      { id: "u1", role: "user", text: "first question", depth: 0, onPath: true, current: false, rewritable: true },
      { id: "a2", role: "tool", text: "bash", depth: 0, onPath: true, current: true, label: "retry", leafId: "c2" },
      { id: "a1", role: "assistant", text: "old answer", depth: 1, onPath: false, current: false },
    ]);
  });

  it("forks into a new chat with an omp of its own, and rewrites from a message in place", async () => {
    const context = setup();
    const source = await newChat(context, "source");
    await context.controller.refreshSessionContext(source.id);
    writeFileSync(context.sessionFile, "{}\n");
    const fork = await context.controller.forkSession({ sourceSessionId: source.id, entryId: "u1" });
    expect(fork).toMatchObject({ title: "source (포크)", parentId: source.id, runtime: "omp-rpc" });
    expect(context.processes).toHaveLength(2);
    expect(context.processes[1]!.args).toContain("--resume");
    expect(context.processes[1]!.child.sent("fork")[0]).toMatchObject({ entryId: "u1" });
    expect(context.store.get(fork.id)?.sessionFile).toBe(path.join(context.workspace, "fork-u1.jsonl"));
    expect(context.store.get(source.id)?.sessionFile).toBe(context.sessionFile);
    expect(context.events).toContainEqual({ type: "session.created", session: expect.objectContaining({ id: fork.id }) });
    await expect(context.controller.navigateSessionTree(source.id, "u1")).resolves.toBe("first question");
    expect(context.processes[0]!.child.sent("navigate_tree").at(-1)).toMatchObject({ entryId: "u1" });
    expect(context.store.get(source.id)?.sessionFile).toBe(context.sessionFile);
    await expect(context.controller.navigateSessionTree(source.id, "a1")).resolves.toBe("");
  });

  it("drops the new chat when omp cannot fork", async () => {
    const context = setup();
    const source = await newChat(context, "source");
    await expect(context.controller.forkSession({ sourceSessionId: source.id })).rejects.toThrow("nothing to fork");
    expect(context.store.list()).toHaveLength(1);
  });
});

describe("OmpRpcController user shell", () => {
  it("runs !command in omp's shell as a stoppable card, and !!command out of the model's context", async () => {
    const context = setup();
    const session = await newChat(context);
    await expect(context.controller.sendMessage(session.id, { text: "!echo hi", images: [], files: [] })).resolves.toBe("prompt");
    await settle();
    const child = context.processes[0]!.child;
    expect(child.sent("bash")[0]).toMatchObject({ command: "echo hi" });
    expect(child.sent("bash")[0]).not.toHaveProperty("excludeFromContext");
    expect(child.sent("prompt")).toEqual([]);
    const running = context.events.filter((event) => event.type === "transcript.appended").map((event) => (event as { item: TranscriptItem }).item).find((item) => item.kind === "tool");
    expect(running).toMatchObject({ name: "bash", status: "running", stoppable: true, userShell: {} });
    await expect(context.controller.sendMessage(session.id, { text: "!ls", images: [], files: [] })).rejects.toThrow("이미 실행 중");
    await context.controller.abortUserShell(session.id);
    expect(child.sent("abort_bash")).toHaveLength(1);
    context.answerBash({ output: "", cancelled: true, truncated: false, totalLines: 0, totalBytes: 0, outputLines: 0, outputBytes: 0 });
    await settle();
    const stopped = context.events.filter((event) => event.type === "tool.updated").map((event) => (event as { tool: TranscriptItem }).tool).at(-1);
    expect(stopped).toMatchObject({ status: "cancelled" });
    expect(stopped).not.toHaveProperty("stoppable");
    await context.controller.sendMessage(session.id, { text: "!!git status", images: [], files: [] });
    await settle();
    expect(child.sent("bash")[1]).toMatchObject({ command: "git status", excludeFromContext: true });
    context.answerBash({ output: "clean\n", exitCode: 0, cancelled: false, truncated: false, totalLines: 1, totalBytes: 6, outputLines: 1, outputBytes: 6 });
    await settle();
    const done = context.events.filter((event) => event.type === "tool.updated").map((event) => (event as { tool: TranscriptItem }).tool).at(-1);
    expect(done).toMatchObject({ status: "completed", output: "clean\n", userShell: { excludedFromContext: true } });
  });

  it("keeps a ! card until the session file holds its record, then shows the file's", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.sendMessage(session.id, { text: "!echo hi", images: [], files: [] });
    await settle();
    context.answerBash({ output: "hi\n", exitCode: 0, cancelled: false, truncated: false, totalLines: 1, totalBytes: 3, outputLines: 1, outputBytes: 3 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    let rows = await context.controller.getTranscript(session.id);
    expect(rows.filter((item) => item.kind === "tool").map((item) => item.id.includes(":ui:shell-"))).toEqual([true]);
    writeFileSync(
      context.sessionFile,
      JSON.stringify({ type: "message", id: "b1", parentId: null, timestamp: "2026-11-25T00:00:00Z", message: { role: "bashExecution", command: "echo hi", output: "hi\n", exitCode: 0, cancelled: false, truncated: false, timestamp: 1 } }) + "\n",
    );
    await context.controller.sendMessage(session.id, { text: "!true", images: [], files: [] });
    await settle();
    context.answerBash({ output: "", exitCode: 0, cancelled: false, truncated: false, totalLines: 0, totalBytes: 0, outputLines: 0, outputBytes: 0 });
    await new Promise((resolve) => setTimeout(resolve, 30));
    rows = await context.controller.getTranscript(session.id);
    expect(rows.filter((item) => item.kind === "tool").map((item) => [item.id.replace(session.id, ""), item.status])).toEqual([
      [":b1", "completed"],
      [rows.find((item) => item.kind === "tool" && item.id.includes(":ui:shell-"))!.id.replace(session.id, ""), "completed"],
    ]);
  });

  it("lists ! so the composer sends it at once", async () => {
    const context = setup();
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    await settle();
    const commands = context.events.filter((event) => event.type === "session.commands").at(-1) as { commands: { name: string }[] };
    expect(commands.commands.some((command) => command.name === "!")).toBe(true);
  });
});

describe("OmpRpcController tree navigation in one file", () => {
  it("shows the branch omp moved to, without the one it left, and goes back", async () => {
    const context = setup();
    const at = "2026-11-25T00:00:00Z";
    const entry = (id: string, parentId: string, message: Record<string, unknown>) => JSON.stringify({ type: "message", id, parentId, timestamp: at, message: { timestamp: 1, ...message } });
    writeFileSync(
      context.sessionFile,
      [
        JSON.stringify({ type: "session", version: 3, id: "x", timestamp: at, cwd: context.workspace }),
        JSON.stringify({ type: "custom", customType: "date-cwd-reminder", data: {}, id: "c0", parentId: null, timestamp: at }),
        entry("u1", "c0", { role: "user", content: [{ type: "text", text: "first question" }] }),
        entry("a1", "u1", { role: "assistant", content: [{ type: "text", text: "old answer" }], stopReason: "stop" }),
        entry("u2", "c0", { role: "user", content: [{ type: "text", text: "second question" }] }),
        entry("a2", "u2", { role: "assistant", content: [{ type: "text", text: "new answer" }], stopReason: "stop" }),
      ].join("\n") + "\n",
    );
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    const texts = async () => (await context.controller.getTranscript(session.id)).flatMap((item) => (item.kind === "message" ? [item.content] : []));
    expect(await texts()).toEqual(["second question", "new answer"]);
    await context.controller.navigateSessionTree(session.id, "a1");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await texts()).toEqual(["first question", "old answer"]);
    const ids = (await context.controller.getTranscript(session.id)).map((item) => item.id.slice(session.id.length + 1));
    expect(ids).toEqual(["u1", "a1:0"]);
    await expect(context.controller.navigateSessionTree(session.id, "u1")).resolves.toBe("first question");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(await texts()).toEqual([]);
  });
});

describe("OmpRpcController chats in a worktree", () => {
  function repository(): string {
    const parent = realpathSync(mkdtempSync(path.join(tmpdir(), "gajae-omp-repo-")));
    const repo = path.join(parent, "repo");
    mkdirSync(repo);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(repo, "README"), "seed");
    git("add", "README");
    git("commit", "-q", "-m", "seed");
    return repo;
  }
  const worktreeChat = (context: ReturnType<typeof setup>, workspace: string, extra: { worktreeBranch?: string } = {}) =>
    context.controller.createSession({ runtime: "omp-rpc", workspace, isolation: "worktree", agentKind: "omp", title: "wt", ...extra });

  it("starts omp in a new worktree on a branch of its own, and shows it on the row", async () => {
    const repo = repository();
    const prepare = vi.fn<PrepareWorktree>(async () => ({ problems: { copy: [] } }));
    const context = setup({ prepareWorktree: prepare });
    const session = await worktreeChat(context, repo);
    const worktree = session.worktree!;
    expect(worktree).toMatchObject({ sourceWorkspace: repo, managed: true });
    expect(worktree.branch).toMatch(/^peacock\//u);
    expect(session.workspace).toBe(worktree.path);
    expect(existsSync(path.join(worktree.path, "README"))).toBe(true);
    expect(prepare).toHaveBeenCalledWith(worktree);
    expect(context.store.get(session.id)).toMatchObject({ workspace: worktree.path, worktree });
    expect(context.events[0]).toEqual({ type: "session.created", session });
    await context.controller.refreshSessionContext(session.id);
    expect(context.spawn.mock.calls[0]![2].cwd).toBe(worktree.path);
    expect(context.processes[0]!.args).toEqual(expect.arrayContaining(["--cwd", worktree.path]));
  });

  it("records that it made the branch it started, and that it did not make one that was there", async () => {
    const repo = repository();
    execFileSync("git", ["-C", repo, "branch", "theirs"]);
    const context = setup();
    const own = await worktreeChat(context, repo);
    expect(own.worktree?.createdBranch).toBe(true);
    expect(context.store.get(own.id)?.worktree?.createdBranch).toBe(true);
    const theirs = await worktreeChat(context, repo, { worktreeBranch: "theirs" });
    expect(theirs.worktree).toMatchObject({ branch: "theirs", createdBranch: false });
    expect(context.store.get(theirs.id)?.worktree?.createdBranch).toBe(false);
  });

  it("reports what the setup did not manage on the answer only", async () => {
    const repo = repository();
    const context = setup({
      prepareWorktree: async () => ({ problems: { copy: [{ path: "big.bin", reason: "too-large" }] } }),
    });
    const session = await worktreeChat(context, repo);
    expect(session.worktreeSetup).toEqual({ copyProblems: [{ path: "big.bin", reason: "too-large" }] });
    expect(context.events[0]).toMatchObject({ session: expect.not.objectContaining({ worktreeSetup: expect.anything() }) });
    expect((await context.controller.listSessions())[0]).not.toHaveProperty("worktreeSetup");
  });

  it("makes no worktree when omp is not installed", async () => {
    const repo = repository();
    const context = setup({ installed: false });
    await expect(worktreeChat(context, repo)).rejects.toThrow("설치되어 있지 않습니다");
    expect(existsSync(path.join(path.dirname(repo), "repo.gajae-worktrees"))).toBe(false);
  });

  it("takes the worktree back when the chat cannot be recorded", async () => {
    const repo = repository();
    const context = setup();
    vi.spyOn(context.store, "create").mockImplementation(() => {
      throw new Error("disk full");
    });
    await expect(worktreeChat(context, repo, { worktreeBranch: "feat/omp" })).rejects.toThrow("disk full");
    expect(execFileSync("git", ["-C", repo, "worktree", "list", "--porcelain"], { encoding: "utf8" })).not.toContain("gajae-worktrees");
    expect(execFileSync("git", ["-C", repo, "branch", "--list", "feat/omp"], { encoding: "utf8" }).trim()).toBe("");
    expect(context.claim).not.toHaveBeenCalled();
  });

  it("lets the git panel stage and commit in the chat's worktree, which it refuses outside one", async () => {
    for (const key of ["GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"]) vi.stubEnv(key, "t");
    for (const key of ["GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"]) vi.stubEnv(key, "t@t");
    const repo = repository();
    const context = setup();
    const session = await worktreeChat(context, repo);
    writeFileSync(path.join(session.workspace, "note.txt"), "hi\n");
    expect((await context.controller.getGitStatus(session.id)).files.map((file) => file.path)).toContain("note.txt");
    const staged = await context.controller.stageFiles(session.id, ["note.txt"]);
    expect(staged.files.find((file) => file.path === "note.txt")?.index).toBe("A");
    const committed = await context.controller.commitChanges(session.id, "add note");
    expect(committed.files).toEqual([]);
    expect(execFileSync("git", ["-C", repo, "log", "-1", "--format=%s", session.worktree!.branch], { encoding: "utf8" }).trim()).toBe("add note");
    vi.unstubAllEnvs();
  });

  it("puts a fork in its source's worktree", async () => {
    const repo = repository();
    const context = setup();
    const source = await worktreeChat(context, repo);
    await context.controller.refreshSessionContext(source.id);
    writeFileSync(context.sessionFile, "{}\n");
    const fork = await context.controller.forkSession({ sourceSessionId: source.id, entryId: "u1" });
    expect(fork.worktree).toEqual(source.worktree);
    expect(fork.workspace).toBe(source.workspace);
    expect(context.store.get(fork.id)?.worktree).toEqual(source.worktree);
  });

  it("opens a chat that runs in its folder as it is without a worktree", async () => {
    const context = setup();
    const session = await newChat(context);
    expect(session.worktree).toBeUndefined();
    expect(session.workspace).toBe(context.workspace);
  });
});

describe("OmpRpcController folder git panel", () => {
  it("reads the chat folder's git status and changes, and refuses git writes outside a managed worktree", async () => {
    const context = setup();
    const session = await newChat(context);
    const git = (...args: string[]) => execFileSync("git", ["-C", context.workspace, ...args], { stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("-c", "user.email=t@example.invalid", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
    writeFileSync(path.join(context.workspace, "note.txt"), "hi\n");
    const status = await context.controller.getGitStatus(session.id);
    expect(status).toMatchObject({ branch: "main", files: expect.arrayContaining([expect.objectContaining({ path: expect.stringMatching(/note\.txt$/u) })]) });
    const diff = await context.controller.getDiff(session.id);
    expect(diff.files.map((file) => file.path)).toContain("note.txt");
    await expect(context.controller.stageFiles(session.id, ["note.txt"])).rejects.toThrow("managed Peacock worktree");
  });
});

describe("OmpRpcController todo reminder", () => {
  const OPEN_TODO = [{ name: "작업", tasks: [{ content: "읽기", status: "completed" }, { content: "고치기", status: "in_progress" }, { content: "확인", status: "pending" }] }];
  const DONE_TODO = [{ name: "작업", tasks: [{ content: "읽기", status: "completed" }, { content: "고치기", status: "abandoned" }] }];

  const step = (index: number, name = "bash") => ({
    type: "turn_end",
    message: { role: "assistant", content: [{ type: "toolCall", id: `call-${index}`, name, arguments: {} }], stopReason: "toolUse" },
    toolResults: [],
  });
  const answer = { type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }, toolResults: [] };
  const reminders = (child: FakeRpcProcess) => child.sent("steer").filter((frame) => frame.message === TODO_REMINDER_MESSAGE);

  async function startRun(context: ReturnType<typeof setup>) {
    const session = await newChat(context);
    await context.controller.refreshSessionContext(session.id);
    await context.controller.sendMessage(session.id, { text: "go", images: [], files: [] });
    const child = context.processes[0]!.child;
    child.emitFrames({ type: "agent_start" });
    await settle();
    return { session, child };
  }

  it("steers once when five steps in a row call tools and leave an unfinished todo list alone", async () => {
    const context = setup({ todoPhases: OPEN_TODO });
    const { child } = await startRun(context);
    child.emitFrames(step(1), step(2), step(3), step(4));
    await settle();
    expect(child.sent("steer")).toEqual([]);
    child.emitFrames(step(5));
    await settle();
    expect(child.sent("steer")).toHaveLength(1);
    expect(reminders(child)).toHaveLength(1);
    child.emitFrames(step(6), step(7), step(8), step(9), step(10), step(11), step(12));
    await settle();
    expect(child.sent("steer")).toHaveLength(1);
  });

  it("does not count a reminder it could not send as given, so the stretch is not left without one", async () => {
    const context = setup({ todoPhases: OPEN_TODO });
    const { session, child } = await startRun(context);
    const state = () => (context.controller as unknown as { chat(id: string): { todoReminder: unknown } }).chat(session.id).todoReminder;
    child.emitFrames({ type: "prompt_result", status: "completed", agentInvoked: true });
    await settle();
    child.emitFrames(step(1), step(2), step(3), step(4), step(5));
    await settle();
    expect(child.sent("steer")).toEqual([]);
    expect(state()).toEqual({ stale: 5, reminded: false });
  });

  it("owes the reminder again when omp refuses the steer, and sends it with the next stale step", async () => {
    let refuse = true;
    const context = setup({ todoPhases: OPEN_TODO, refuseSteer: () => refuse });
    const { child } = await startRun(context);
    child.emitFrames(step(1), step(2), step(3), step(4), step(5));
    await settle(10);
    expect(reminders(child)).toHaveLength(1);
    refuse = false;
    child.emitFrames(step(6));
    await settle(10);
    expect(reminders(child)).toHaveLength(2);
    child.emitFrames(step(7), step(8), step(9));
    await settle(10);
    expect(reminders(child)).toHaveLength(2);
  });

  it("starts counting again when the todo tool is called, and reminds again in the next stale stretch", async () => {
    const context = setup({ todoPhases: OPEN_TODO });
    const { child } = await startRun(context);
    child.emitFrames(step(1), step(2), step(3), step(4), step(5, "todo"), step(6), step(7), step(8), step(9));
    await settle();
    expect(child.sent("steer")).toEqual([]);
    child.emitFrames(step(10));
    await settle();
    expect(reminders(child)).toHaveLength(1);
    child.emitFrames(step(11, "todo"), step(12), step(13), step(14), step(15), step(16));
    await settle();
    expect(reminders(child)).toHaveLength(2);
  });

  it("does not count a step that only answers, and a new run starts from zero", async () => {
    const context = setup({ todoPhases: OPEN_TODO });
    const { session, child } = await startRun(context);
    child.emitFrames(step(1), step(2), step(3), answer, answer);
    await settle();
    child.emitFrames(step(4));
    await settle();
    expect(child.sent("steer")).toEqual([]);
    child.emitFrames({ type: "prompt_result", status: "completed", agentInvoked: true });
    await settle();
    await context.controller.sendMessage(session.id, { text: "again", images: [], files: [] });
    child.emitFrames({ type: "agent_start" }, step(5), step(6), step(7));
    await settle();
    expect(child.sent("steer")).toEqual([]);
  });

  it("stays quiet with nothing left to do, with no todo list, and with the switch off", async () => {
    const done = setup({ todoPhases: DONE_TODO });
    const first = await startRun(done);
    first.child.emitFrames(...Array.from({ length: 8 }, (_, index) => step(index)));
    await settle();
    expect(first.child.sent("steer")).toEqual([]);

    const none = setup();
    const second = await startRun(none);
    second.child.emitFrames(...Array.from({ length: 8 }, (_, index) => step(index)));
    await settle();
    expect(second.child.sent("steer")).toEqual([]);

    const off = setup({ todoPhases: OPEN_TODO, todoReminder: false });
    const third = await startRun(off);
    third.child.emitFrames(...Array.from({ length: 8 }, (_, index) => step(index)));
    await settle();
    expect(third.child.sent("steer")).toEqual([]);
  });

  it("reads the list omp reports after the todo tool ran, so a finished list ends the reminders", async () => {
    const context = setup({ todoPhases: OPEN_TODO });
    const { child } = await startRun(context);
    context.setTodoPhases(DONE_TODO);
    child.emitFrames({ type: "tool_execution_end", toolCallId: "t1", toolName: "todo", result: { content: [] }, isError: false }, step(1, "todo"));
    await new Promise((resolve) => setTimeout(resolve, 120));
    child.emitFrames(...Array.from({ length: 8 }, (_, index) => step(index + 2)));
    await settle();
    expect(child.sent("steer")).toEqual([]);
  });

  it("ignores a step cut short by Stop or an error", async () => {
    const context = setup({ todoPhases: OPEN_TODO });
    const { child } = await startRun(context);
    const cut = (stopReason: string) => ({ ...step(0), message: { ...step(0).message, stopReason } });
    child.emitFrames(step(1), step(2), step(3), step(4), cut("aborted"), cut("error"));
    await settle();
    expect(child.sent("steer")).toEqual([]);
    child.emitFrames(step(5));
    await settle();
    expect(reminders(child)).toHaveLength(1);
  });

  it("keeps the reminder out of the queue the composer lists, but not what the person queued", async () => {
    const context = setup({ todoPhases: OPEN_TODO });
    const { session, child } = await startRun(context);
    child.emitFrames({ type: "queue_update", steering: [TODO_REMINDER_MESSAGE, "mine"], followUp: ["later"] });
    await settle();
    expect((await context.controller.listQueuedMessages(session.id)).map((message) => message.text)).toEqual(["mine", "later"]);
  });

  it("draws the reminder omp records as a user message as a notice, not as the person's words", async () => {
    const context = setup({ todoPhases: OPEN_TODO });
    const { session, child } = await startRun(context);
    child.emitFrames({ type: "message_start", messageId: "msg-1", message: { role: "user", content: [{ type: "text", text: "go" }], attribution: "user", timestamp: Date.parse("2026-11-25T00:59:00Z") } });
    child.emitFrames({
      type: "message_start",
      messageId: "msg-9",
      message: { role: "user", content: [{ type: "text", text: TODO_REMINDER_MESSAGE }], attribution: "user", timestamp: Date.parse("2026-11-25T01:00:00Z") },
    });
    await settle();
    const live = await context.controller.getTranscript(session.id);
    expect(live.filter((item) => item.kind === "message" && item.role === "user")).toEqual([expect.objectContaining({ content: "go" })]);
    expect(live).toContainEqual(expect.objectContaining({ kind: "notice", title: TODO_REMINDER_TITLE, content: TODO_REMINDER_BODY, tone: "neutral" }));
  });
});
