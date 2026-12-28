import { describe, expect, it } from "vitest";
import type { ToolActivity, TranscriptItem } from "../../../shared/agent-contract.js";
import { createCodexTranscriptParser } from "./codex-transcript.js";

const SID = "terminal-test";
const AT = "2026-11-24T06:23:32.153Z";
const line = (type: string, payload: unknown): string => `${JSON.stringify({ timestamp: AT, type, payload })}\n`;
const event = (payload: unknown) => line("event_msg", payload);
const response = (payload: unknown) => line("response_item", payload);
const item = (value: unknown) => event({ type: "item_completed", item: value });
const said = (role: string, text: string, extra: Record<string, unknown> = {}) =>
  response({ type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }], ...extra });
const userItem = (id: string, text: string) => item({ type: "UserMessage", id, content: [{ type: "text", text, text_elements: [] }] });
const call = (callId: string, name: string, args: unknown) =>
  response({ type: "function_call", call_id: callId, name, arguments: JSON.stringify(args) });
const output = (callId: string, value: unknown) => response({ type: "function_call_output", call_id: callId, output: value });
const custom = (callId: string, name: string, input: string) => response({ type: "custom_tool_call", call_id: callId, name, input });
const customOutput = (callId: string, text: string) =>
  response({ type: "custom_tool_call_output", call_id: callId, output: [{ type: "input_text", text }] });
const command = (id: string, script: string, status: string, out: string) =>
  item({ type: "CommandExecution", id, command: ["/bin/zsh", "-lc", script], aggregated_output: out, exit_code: status === "completed" ? 0 : 1, status });

const TURN = [
  line("session_meta", { id: "thread-1", cwd: "/work/demo", base_instructions: { text: "SYSTEM-SECRET" } }),
  event({ type: "task_started", turn_id: "turn-1" }),
  said("developer", "DEVELOPER-SECRET"),
  said("user", "# AGENTS.md instructions for /work/demo\nAGENTS-SECRET"),
  said("user", "<environment_context>ENV-SECRET</environment_context>"),
  line("turn_context", { turn_id: "turn-1", cwd: "/work/demo" }),
  line("world_state", { full: true, state: { note: "STATE-SECRET" } }),
  said("user", "List the files"),
  userItem("u1", "List the files"),
  response({ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "Plan the listing." }], encrypted_content: "CIPHER-SECRET" }),
  item({ type: "Reasoning", id: "rs_1", summary_text: ["Plan the listing."], raw_content: [] }),
  said("assistant", "Running ls.", { id: "msg_1", phase: "commentary" }),
  item({ type: "AgentMessage", id: "msg_1", content: [{ type: "Text", text: "Running ls." }] }),
  custom("call_1", "exec", 'const r = await tools.exec_command({ cmd: "ls" })'),
  command("exec-1", "ls", "completed", "a.txt\n"),
  customOutput("call_1", "Script completed\nOutput:\na.txt"),
  custom("call_2", "exec", "text(1 + 1)"),
  customOutput("call_2", "2"),
  call("call_3", "exec_command", { cmd: "cat a.txt" }),
  output("call_3", "hello"),
  item({ type: "FileChange", id: "exec-2", changes: { "/work/demo/a.txt": { type: "update" } }, status: "completed" }),
  item({ type: "McpToolCall", id: "exec-3", server: "docs", tool: "search", arguments: { q: "x" }, result: { content: [{ type: "text", text: "found" }] }, status: "completed" }),
  said("assistant", "Two files.", { id: "msg_2", phase: "final_answer" }),
  event({ type: "token_count", info: { last_token_usage: { total_tokens: 41234 } } }),
  event({ type: "task_complete", turn_id: "turn-1", last_agent_message: "Two files." }),
  line("compacted", { message: "Summary of work", replacement_history: [{ type: "message", role: "user", content: [{ type: "input_text", text: "HISTORY-SECRET" }] }] }),
  event({ type: "task_started", turn_id: "turn-2" }),
  userItem("u2", "Delete it"),
  call("call_4", "exec_command", { cmd: "rm a.txt" }),
  event({ type: "turn_aborted", turn_id: "turn-2", reason: "interrupted" }),
].join("");

const parse = (text: string): TranscriptItem[] => {
  const parser = createCodexTranscriptParser(SID);
  parser.write(text);
  return parser.items();
};

describe("Codex rollout", () => {
  it("reads turns into rows whose ids are the record's own, once each", () => {
    const items = parse(TURN);
    expect(items.map((row) => [row.id, row.kind])).toEqual([
      [`${SID}:u1`, "message"],
      [`${SID}:rs_1`, "thought"],
      [`${SID}:msg_1`, "message"],
      [`${SID}:exec-1`, "tool"],
      [`${SID}:call_2`, "tool"],
      [`${SID}:call_3`, "tool"],
      [`${SID}:exec-2`, "tool"],
      [`${SID}:exec-3`, "tool"],
      [`${SID}:msg_2`, "message"],
      [`${SID}:compact-${AT}`, "compaction"],
      [`${SID}:u2`, "message"],
      [`${SID}:call_4`, "tool"],
      [`${SID}:abort-turn-2`, "notice"],
    ]);
    expect(items[0]).toMatchObject({ role: "user", content: "List the files", sessionId: SID, streaming: false });
    expect(items[1]).toMatchObject({ content: "Plan the listing." });
    expect(items[2]).toMatchObject({ role: "assistant", content: "Running ls." });
    expect(items[3]).toMatchObject({ name: "bash", description: "ls", status: "completed", output: "a.txt\n" });
    expect(JSON.parse((items[3] as ToolActivity).command!)).toEqual({ command: "ls" });
    expect(items[4]).toMatchObject({ name: "exec", status: "completed", output: "2" });
    expect(items[5]).toMatchObject({ name: "bash", description: "cat a.txt", status: "completed", output: "hello" });
    expect(items[6]).toMatchObject({ name: "edit", status: "completed", targetPath: "/work/demo/a.txt" });
    expect(items[7]).toMatchObject({ name: "mcp__docs__search", status: "completed", output: "found" });
    expect(items[9]).toMatchObject({ kind: "compaction", tokensBefore: 41234, summary: "Summary of work" });
    expect(items[11]).toMatchObject({ name: "bash", status: "cancelled" });
    expect(items[12]).toMatchObject({ title: "작업 취소됨", content: "[Request interrupted by user]", tone: "warning" });
    expect(JSON.stringify(items)).not.toContain("SECRET");
  });

  it("keeps the same ids when the file is read again, a line at a time, or from inside it", () => {
    const whole = parse(TURN);
    const parser = createCodexTranscriptParser(SID);
    for (const part of TURN.split(/(?<=\n)/u)) parser.write(part);
    expect(parser.items()).toEqual(whole);
    const window = TURN.slice(TURN.indexOf(userItem("u2", "Delete it")));
    expect(parse(window).map((row) => row.id)).toEqual(whole.slice(10).map((row) => row.id));
  });

  it("reads the plain user events older rollouts keep, and drops the turns a rollback removed", () => {
    const items = parse(
      said("user", "<environment_context>ENV-SECRET</environment_context>") +
        event({ type: "user_message", message: "first" }) +
        said("assistant", "one", { id: "m1" }) +
        event({ type: "user_message", message: "second" }) +
        said("assistant", "two", { id: "m2" }) +
        event({ type: "thread_rolled_back", num_turns: 1 }) +
        event({ type: "error", message: "usage limit reached" }),
    );
    expect(items).toMatchObject([
      { kind: "message", role: "user", content: "first" },
      { id: `${SID}:m1`, content: "one" },
      { kind: "notice", title: "Codex 오류", content: "usage limit reached", tone: "warning" },
    ]);
  });

  it("marks a command the user turned down and one that failed", () => {
    const items = parse(command("exec-9", "rm x", "declined", "") + command("exec-10", "false", "failed", "boom"));
    expect(items).toMatchObject([
      { id: `${SID}:exec-9`, status: "denied" },
      { id: `${SID}:exec-10`, status: "failed", output: "boom" },
    ]);
  });

  it("shows pictures without their data and ignores a torn last line", () => {
    const pictures = item({ type: "UserMessage", id: "p1", content: [{ type: "local_image", path: "/tmp/a.png" }] });
    expect(parse(pictures)).toMatchObject([{ content: "[image]" }]);
    const torn = TURN + said("assistant", "next", { id: "m9" }).slice(0, 40);
    expect(parse(torn).map((row) => row.id)).toEqual(parse(TURN).map((row) => row.id));
  });
});
