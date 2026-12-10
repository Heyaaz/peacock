import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../backend/types";
import {
  detectRepeatedCalls,
  POLLING_REPEAT_THRESHOLD,
  REPEAT_THRESHOLD,
} from "./repeated-calls";

type ToolItem = Extract<TranscriptItem, { kind: "tool" }>;

let serial = 0;
const user = (): TranscriptItem => ({
  id: `u${++serial}`, sessionId: "s-1", kind: "message", role: "user", content: "go", createdAt: "10:00",
});
const words = (): TranscriptItem => ({
  id: `a${++serial}`, sessionId: "s-1", kind: "message", role: "assistant", content: "trying again", createdAt: "10:01",
});
const thought = (): TranscriptItem => ({
  id: `t${++serial}`, sessionId: "s-1", kind: "thought", content: "hm", createdAt: "10:01", streaming: false,
});
const call = (over: Partial<ToolItem> = {}): ToolItem => ({
  id: `c${++serial}`,
  sessionId: "s-1",
  kind: "tool",
  name: "Bash",
  description: "Run the tests",
  command: JSON.stringify({ command: "npm test", description: "Run the tests" }),
  status: "completed",
  createdAt: "10:01",
  output: "1 failing",
  ...over,
});
const repeat = (count: number, over: Partial<ToolItem> = {}): ToolItem[] =>
  Array.from({ length: count }, () => call(over));

describe("detectRepeatedCalls", () => {
  it("is quiet until the same call has come back with the same result three times", () => {
    expect(REPEAT_THRESHOLD).toBe(3);
    expect(detectRepeatedCalls([user(), ...repeat(2)])).toBeNull();
    expect(detectRepeatedCalls([user(), ...repeat(3)])).toMatchObject({
      tool: "Bash",
      count: 3,
      summary: "Run the tests",
      polling: false,
    });
    expect(detectRepeatedCalls([user(), ...repeat(5)])?.count).toBe(5);
  });

  it("counts only the newest turn", () => {
    expect(detectRepeatedCalls([...repeat(4), user(), ...repeat(1)])).toBeNull();
    expect(detectRepeatedCalls([user(), ...repeat(2), user(), ...repeat(2)])).toBeNull();
  });

  it("resets when the result changes", () => {
    const items = [user(), ...repeat(2), call({ output: "all passing" }), ...repeat(2)];
    expect(detectRepeatedCalls(items)).toBeNull();
    expect(detectRepeatedCalls([...items, ...repeat(1)])?.count).toBe(3);
  });

  it("resets when the status or the arguments change", () => {
    expect(detectRepeatedCalls([user(), ...repeat(2), call({ status: "failed" }), ...repeat(1)])).toBeNull();
    const other = call({ command: JSON.stringify({ command: "npm run lint" }), description: "Lint" });
    expect(detectRepeatedCalls([user(), ...repeat(2), other, ...repeat(1)])).toBeNull();
    expect(detectRepeatedCalls([user(), ...repeat(3), other])).toBeNull();
  });

  it("reads the same arguments written in another key order or whitespace", () => {
    const items = [
      user(),
      call({ name: "Read", command: JSON.stringify({ file_path: "/a.ts", limit: 20 }) }),
      call({ name: "Read", command: '{\n  "limit": 20,\n  "file_path": "/a.ts"\n}' }),
      call({ name: "Read", command: JSON.stringify({ limit: 20, file_path: "/a.ts" }) }),
    ];
    expect(detectRepeatedCalls(items)).toMatchObject({ tool: "Read", count: 3 });
  });

  it("ignores how a shell call words its description, and the whitespace of a plain command", () => {
    const items = [
      user(),
      call({ command: JSON.stringify({ command: "npm test", description: "Run tests" }) }),
      call({ command: JSON.stringify({ command: "npm test", description: "Run the tests again" }) }),
      call({ command: JSON.stringify({ command: "npm test", description: "Retry" }) }),
    ];
    expect(detectRepeatedCalls(items)?.count).toBe(3);
    const plain = [user(), ...["npm  test", "npm test\n", " npm test"].map((command) => call({ command }))];
    expect(detectRepeatedCalls(plain)?.count).toBe(3);
  });

  it("falls back to the title and the target when the runtime kept no arguments", () => {
    const bare = (over: Partial<ToolItem>) => {
      const { command: _command, ...rest } = call(over);
      return rest as ToolItem;
    };
    expect(detectRepeatedCalls([user(), bare({}), bare({}), bare({})])?.count).toBe(3);
    expect(
      detectRepeatedCalls([user(), bare({ targetPath: "/a" }), bare({ targetPath: "/b" }), bare({ targetPath: "/a" })]),
    ).toBeNull();
  });

  it("keeps the run across what the agent says and thinks between calls", () => {
    const items = [user(), call(), words(), call(), thought(), call()];
    expect(detectRepeatedCalls(items)?.count).toBe(3);
  });

  it("does not count a call the user ran themselves", () => {
    const items = [user(), call(), call({ userShell: {} }), call(), call()];
    expect(detectRepeatedCalls(items)?.count).toBe(3);
  });

  it("lets a call under way continue the run but not break it away from it", () => {
    expect(detectRepeatedCalls([user(), ...repeat(3), call({ status: "running", output: undefined })])?.count).toBe(3);
    expect(
      detectRepeatedCalls([
        user(),
        ...repeat(3),
        call({ status: "running", output: undefined, command: JSON.stringify({ command: "git status" }) }),
      ]),
    ).toBeNull();
    // An unanswered approval is not a result to compare.
    expect(detectRepeatedCalls([user(), ...repeat(2), call({ status: "approval-required", output: undefined })])).toBeNull();
  });

  it("cannot compare an output the runtime kept only as an artifact", () => {
    const kept = (id: string) => call({ output: undefined, outputArtifactId: id });
    expect(detectRepeatedCalls([user(), kept("a"), kept("b"), kept("c")])).toBeNull();
    expect(detectRepeatedCalls([user(), kept("a"), kept("a"), kept("a")])?.count).toBe(3);
  });

  it("holds waits and status checks to the higher threshold", () => {
    const wait = (count: number) =>
      repeat(count, { command: JSON.stringify({ command: "sleep 30 && gh run view 12" }), output: "in_progress" });
    expect(detectRepeatedCalls([user(), ...wait(POLLING_REPEAT_THRESHOLD - 1)])).toBeNull();
    expect(detectRepeatedCalls([user(), ...wait(POLLING_REPEAT_THRESHOLD)])).toMatchObject({
      count: POLLING_REPEAT_THRESHOLD,
      polling: true,
    });
    const output = (count: number) => repeat(count, { name: "BashOutput", command: JSON.stringify({ bash_id: "1" }), output: "" });
    expect(detectRepeatedCalls([user(), ...output(POLLING_REPEAT_THRESHOLD - 1)])).toBeNull();
    expect(detectRepeatedCalls([user(), ...output(POLLING_REPEAT_THRESHOLD)])?.polling).toBe(true);
  });

  it("does not take a file named like a wait for one", () => {
    const items = repeat(3, { command: JSON.stringify({ command: "cat watch.js" }) });
    expect(detectRepeatedCalls([user(), ...items])?.polling).toBe(false);
  });

  it("takes the thresholds from its options", () => {
    expect(detectRepeatedCalls([user(), ...repeat(2)], { threshold: 2 })?.count).toBe(2);
    expect(detectRepeatedCalls([user(), ...repeat(4)], { threshold: 5 })).toBeNull();
  });

  it("shortens a long summary to one line", () => {
    const long = "x".repeat(300);
    const found = detectRepeatedCalls([user(), ...repeat(3, { description: `first\n${long}` })]);
    expect(found?.summary).toHaveLength(120);
    expect(found?.summary.includes("\n")).toBe(false);
  });

  it("finds nothing in a transcript with no calls", () => {
    expect(detectRepeatedCalls([])).toBeNull();
    expect(detectRepeatedCalls([user(), words()])).toBeNull();
  });
});
