import { describe, expect, it } from "vitest";
import { parseClaudeTranscript } from "./native-claude-transcript";

describe("parseClaudeTranscript", () => {
  it("keeps the user and assistant text and skips tool results, meta and side chains", () => {
    const lines = [
      { type: "user", uuid: "u1", timestamp: "2026-12-15T01:00:00Z", message: { role: "user", content: "fix the parser" } },
      { type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "tool_use", name: "Edit", input: {} }] } },
      { type: "user", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } },
      { type: "user", uuid: "u3", isMeta: true, message: { role: "user", content: "meta" } },
      { type: "assistant", uuid: "a2", isSidechain: true, message: { content: [{ type: "text", text: "side" }] } },
      { type: "user", uuid: "u4", message: { content: "<command-name>/clear</command-name>" } },
      { type: "summary", summary: "s" },
    ].map((line) => JSON.stringify(line));
    const items = parseClaudeTranscript([...lines, "not json", ""].join("\n"), "t1");
    expect(items.map((item) => [item.id, item.role, item.content])).toEqual([
      ["t1:claude-u1", "user", "fix the parser"],
      ["t1:claude-a1", "assistant", "Looking."],
    ]);
  });
});
