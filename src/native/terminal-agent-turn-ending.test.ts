import { describe, expect, it } from "vitest";
import { claudeCompletedAnswer, claudeMayLeaveWork, transcriptTurnState, turnEnding } from "./terminal-agent-answers";

const START = Date.parse("2026-12-28T00:00:00.000Z");
const at = (offset: number) => new Date(START + offset).toISOString();
const lines = (...rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n");

const event = (payload: Record<string, unknown>, offset = 10) => ({ timestamp: at(offset), type: "event_msg", payload });
const failed = (info: unknown, message = "stream disconnected") =>
  event({ type: "task_complete", turn_id: "t2", last_agent_message: null, error: { message, codex_error_info: info } });

const claudeUser = (content: unknown, offset = 10) => ({ type: "user", timestamp: at(offset), message: { role: "user", content } });
const claudeError = (text: string, extra: Record<string, unknown> = {}, offset = 20) => ({
  type: "assistant",
  timestamp: at(offset),
  isApiErrorMessage: true,
  message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "stop_sequence" },
  ...extra,
});

describe("turnEnding for codex", () => {
  it("does not carry an earlier turn's ending into a turn that has started since", () => {
    const tail = lines(
      event({ type: "task_complete", turn_id: "t1", last_agent_message: "old" }),
      event({ type: "task_started", turn_id: "t2" }, 20),
    );
    expect(turnEnding("codex", tail, { since: START })).toBeUndefined();
  });

  it("reads a connection failure as a failed turn", () => {
    const tail = lines(event({ type: "task_started", turn_id: "t2" }), failed({ response_stream_disconnected: { http_status_code: null } }));
    expect(turnEnding("codex", tail, { turnId: "t2", since: START })).toEqual({ outcome: "failed", detail: "stream disconnected" });
    expect(turnEnding("codex", lines(failed("http_connection_failed")), { turnId: "t2", since: START })?.outcome).toBe("failed");
  });

  it("reads usage and rate limits as a limit", () => {
    for (const info of ["usage_limit_exceeded", "rate_limit_exceeded", "session_budget_exceeded", "context_window_exceeded"])
      expect(turnEnding("codex", lines(failed(info)), { turnId: "t2", since: START })?.outcome).toBe("limit");
  });

  it("reads completion and interruption of the asked turn only", () => {
    const tail = lines(
      event({ type: "task_complete", turn_id: "t1", last_agent_message: "old" }),
      event({ type: "turn_aborted", turn_id: "t2", reason: "interrupted" }),
    );
    expect(turnEnding("codex", tail, { turnId: "t2", since: START })).toEqual({ outcome: "cancelled" });
    expect(turnEnding("codex", tail, { turnId: "t1", since: START })).toEqual({ outcome: "completed", answer: "old" });
    expect(turnEnding("codex", tail, { turnId: "t3", since: START })).toBeUndefined();
  });

  it("ignores endings written before the turn began when no turn id is known", () => {
    const tail = lines(failed("unauthorized"));
    expect(turnEnding("codex", tail, { since: START + 60_000 })).toBeUndefined();
    expect(turnEnding("codex", tail, { since: START })?.outcome).toBe("failed");
  });
});

describe("turnEnding for claude", () => {
  it("reads an API error that ends the turn", () => {
    const tail = lines(claudeUser("do it"), claudeError("API Error: Connection error."));
    expect(turnEnding("claude", tail, { since: START })).toEqual({ outcome: "failed", detail: "API Error: Connection error." });
    expect(turnEnding("claude", lines(claudeUser("go"), claudeError("Claude AI usage limit reached|123")), { since: START })?.outcome).toBe(
      "limit",
    );
    expect(turnEnding("claude", lines(claudeUser("go"), claudeError("x", { error: "rate_limit" })), { since: START })?.outcome).toBe(
      "limit",
    );
  });

  it("reads a user interrupt", () => {
    const tail = lines(claudeUser("go"), claudeUser([{ type: "text", text: "[Request interrupted by user]" }], 30));
    expect(turnEnding("claude", tail, { since: START })).toEqual({ outcome: "cancelled" });
  });

  it("forgets an ending once the turn goes on, and never calls end_turn completion by itself", () => {
    const retried = lines(
      claudeUser("go"),
      claudeError("API Error: 529"),
      { type: "assistant", timestamp: at(40), message: { role: "assistant", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" } },
    );
    expect(turnEnding("claude", retried, { since: START })).toBeUndefined();
    expect(turnEnding("claude", lines(claudeUser("go"), claudeError("API Error")), { since: START + 60_000 })).toBeUndefined();
  });
});

const claudeSaid = (text: string, extra: unknown[] = [], stop = "end_turn") => ({
  type: "assistant",
  timestamp: at(20),
  message: { role: "assistant", content: [{ type: "text", text }, ...extra], stop_reason: stop },
});
const launch = (name: string, input: Record<string, unknown>, result: Record<string, unknown>) => [
  { type: "assistant", timestamp: at(12), message: { role: "assistant", content: [{ type: "tool_use", id: "t", name, input }], stop_reason: "tool_use" } },
  { type: "user", timestamp: at(14), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "ok" }] }, toolUseResult: result },
];
const notification = (id: string, status = "completed") =>
  `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>`;
const notified = (id: string) => ({ type: "user", timestamp: at(30), origin: { kind: "task-notification" }, message: { role: "user", content: notification(id) } });

const claudeAwaitingBackground = (tail: string) => transcriptTurnState("claude", tail) === "background";

describe("claude answers while background work goes on", () => {
  const waits = (tail: string) => {
    expect(claudeCompletedAnswer(tail)).toBeUndefined();
    expect(claudeAwaitingBackground(tail)).toBe(true);
  };

  it("holds the answer until a background command or agent reports back", () => {
    const shell = [claudeUser("go"), ...launch("Bash", { run_in_background: true }, { backgroundTaskId: "b1" }), claudeSaid("started")];
    waits(lines(...shell));
    expect(claudeAwaitingBackground(lines(...shell, notified("b1")))).toBe(false);
    expect(claudeCompletedAnswer(lines(...shell, notified("b1")))).toBeUndefined();
    expect(claudeCompletedAnswer(lines(...shell, notified("b1"), claudeSaid("3 failed")))).toEqual({ text: "3 failed" });

    const agent = [claudeUser("go"), ...launch("Agent", {}, { status: "async_launched", isAsync: true, agentId: "a1" }), claudeSaid("started")];
    waits(lines(...agent));
    const queued = { type: "attachment", timestamp: at(30), attachment: { type: "queued_command", prompt: notification("a1", "failed") } };
    expect(claudeCompletedAnswer(lines(...agent, queued, claudeSaid("gave up")))).toEqual({ text: "started\n\ngave up" });
  });

  it("counts a stopped task as over and keeps waiting on what the CLI counts as pending", () => {
    const stopped = [
      claudeUser("go"),
      ...launch("Bash", { run_in_background: true }, { backgroundTaskId: "b1" }),
      ...launch("TaskStop", { task_id: "b1" }, {}),
      claudeSaid("stopped it"),
    ];
    expect(claudeCompletedAnswer(lines(...stopped))).toEqual({ text: "stopped it" });
    const counted = { type: "system", subtype: "turn_duration", timestamp: at(40), isMeta: false, pendingBackgroundAgentCount: 1 };
    waits(lines(claudeUser("go"), claudeSaid("waiting"), counted));
    expect(claudeAwaitingBackground(lines(claudeUser("go"), claudeSaid("fine"), { ...counted, pendingBackgroundAgentCount: 0 }))).toBe(false);
  });

  it("waits for a scheduled wake-up and never treats a turn still running as waiting", () => {
    waits(lines(claudeUser("go"), ...launch("ScheduleWakeup", { delaySeconds: 60 }, {}), claudeSaid("later")));
    waits(lines(claudeUser("go"), ...launch("CronCreate", { cron: "* * * * *" }, {}), claudeSaid("later")));
    expect(claudeAwaitingBackground(lines(claudeUser("go"), ...launch("Bash", {}, { backgroundTaskId: "b1" })))).toBe(false);
  });
});

describe("claude work a cancelled turn could leave behind", () => {
  const tool = (name: string, input: Record<string, unknown>) => ({
    type: "assistant",
    timestamp: at(12),
    message: { role: "assistant", content: [{ type: "tool_use", id: "t", name, input }], stop_reason: "tool_use" },
  });

  it("sees what the current turn started, before any result is written", () => {
    expect(claudeMayLeaveWork(lines(claudeUser("go")))).toBe(false);
    expect(claudeMayLeaveWork(lines(claudeUser("go"), tool("Bash", { command: "ls" })))).toBe(false);
    for (const started of [tool("Agent", {}), tool("Task", {}), tool("Monitor", {}), tool("Workflow", {}), tool("Bash", { run_in_background: true })])
      expect(claudeMayLeaveWork(lines(claudeUser("go"), started))).toBe(true);
    expect(claudeMayLeaveWork(lines(claudeUser("go"), tool("ScheduleWakeup", { delaySeconds: 60 })))).toBe(true);
  });

  it("forgets what an earlier turn finished and keeps what it left running", () => {
    const agent = [claudeUser("go"), ...launch("Agent", {}, { status: "async_launched", agentId: "a1" }), claudeSaid("started")];
    expect(claudeMayLeaveWork(lines(...agent, claudeUser("next")))).toBe(true);
    expect(claudeMayLeaveWork(lines(...agent, notified("a1"), claudeSaid("done"), claudeUser("next")))).toBe(false);
  });
});
