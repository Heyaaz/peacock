import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../backend/types";
import {
  errorDetails,
  errorSummary,
  firstLine,
  itemFailureText,
  itemKindLabel,
  sameResetKeys,
  toolFailureLine,
} from "./render-failure";

type Tool = Extract<TranscriptItem, { kind: "tool" }>;

function tool(overrides: Partial<Tool> = {}): Tool {
  return {
    id: "tool-1",
    kind: "tool",
    sessionId: "s",
    name: "bash",
    description: "Run the tests",
    status: "completed",
    createdAt: "10:00",
    ...overrides,
  };
}

describe("sameResetKeys", () => {
  it("treats the same values as unchanged and any different value as new input", () => {
    const item = { id: "a" };
    expect(sameResetKeys([item, true], [item, true])).toBe(true);
    expect(sameResetKeys([item, true], [{ id: "a" }, true])).toBe(false);
    expect(sameResetKeys([item], [item, true])).toBe(false);
    expect(sameResetKeys(undefined, undefined)).toBe(true);
    expect(sameResetKeys(undefined, [])).toBe(false);
    expect(sameResetKeys([Number.NaN], [Number.NaN])).toBe(true);
  });
});

describe("firstLine", () => {
  it("takes the first line with something on it and cuts a long one", () => {
    expect(firstLine("\n  \n  ok: 12 passed  \nnext")).toBe("ok: 12 passed");
    expect(firstLine("")).toBe("");
    expect(firstLine("x".repeat(20), 10)).toBe(`${"x".repeat(9)}…`);
  });
});

describe("toolFailureLine", () => {
  it("names the call, where it stands and the first line of its result", () => {
    expect(toolFailureLine(tool({ output: "\n3 passed\nall done" }))).toEqual({
      name: "Bash",
      status: "완료",
      result: "3 passed",
    });
  });

  it("falls back to what the call was asked to do while it has no result", () => {
    expect(toolFailureLine(tool({ status: "running", output: undefined }))).toEqual({
      name: "Bash",
      status: "작업 중",
      result: "Run the tests",
    });
  });

  it("survives fields of the wrong shape", () => {
    const broken = tool({ output: { text: "x" } as never, description: 5 as never, name: undefined as never });
    expect(toolFailureLine(broken)).toEqual({ name: "", status: "완료", result: "" });
  });
});

describe("itemFailureText", () => {
  it("keeps the words of a row, and nothing for a row that has none", () => {
    const message = { id: "m", kind: "message", role: "assistant", content: "hello **world**" } as unknown as TranscriptItem;
    expect(itemFailureText(message)).toBe("hello **world**");
    const notice = { id: "n", kind: "notice", title: "Heads up", content: "disk is full", tone: "info" } as unknown as TranscriptItem;
    expect(itemFailureText(notice)).toBe("Heads up\n\ndisk is full");
    expect(itemFailureText(tool())).toBe("");
  });

  it("cuts a very long message", () => {
    const message = { id: "m", kind: "message", role: "assistant", content: "a".repeat(5000) } as unknown as TranscriptItem;
    const text = itemFailureText(message);
    expect(text.length).toBe(4001);
    expect(text.endsWith("…")).toBe(true);
  });
});

describe("itemKindLabel", () => {
  it("names a row the way the transcript does", () => {
    expect(itemKindLabel({ kind: "message" } as TranscriptItem)).toBe("메시지");
    expect(itemKindLabel({ kind: "thought" } as TranscriptItem)).toBe("추론");
    expect(itemKindLabel({ kind: "compaction" } as TranscriptItem)).toBe("항목");
  });
});

describe("errorSummary", () => {
  it("reads an Error, a plain value and a value that cannot be printed", () => {
    expect(errorSummary(new TypeError("nope"))).toBe("TypeError: nope");
    expect(errorSummary("just text")).toBe("just text");
    const hostile = {
      toString() {
        throw new Error("no");
      },
    };
    expect(errorSummary(hostile)).toBe("(unprintable error)");
  });
});

describe("errorDetails", () => {
  const at = new Date("2026-12-11T01:02:03.000Z");

  it("lists when, where, what and the stacks, in a fixed order", () => {
    const error = new RangeError("boom");
    error.stack = "RangeError: boom\n    at a (a.js:1:1)\n    at b (b.js:2:2)";
    const text = errorDetails(error, {
      at,
      app: "Peacock 0.4.0",
      path: "/index.html",
      userAgent: "UA/1",
      componentStack: "\n    at Card\n    at Shell",
    });
    expect(text.split("\n")).toEqual([
      "time: 2026-12-11T01:02:03.000Z",
      "app: Peacock 0.4.0",
      "screen: /index.html",
      "agent: UA/1",
      "error: RangeError: boom",
      "stack:",
      "RangeError: boom",
      "    at a (a.js:1:1)",
      "    at b (b.js:2:2)",
      "components:",
      "    at Card",
      "    at Shell",
    ]);
  });

  it("leaves out what it was not given and cuts a stack to its first lines", () => {
    const error = new Error("deep");
    error.stack = Array.from({ length: 60 }, (_, index) => `line ${index}`).join("\n");
    const text = errorDetails(error, { at });
    expect(text).not.toContain("app:");
    expect(text).not.toContain("components:");
    expect(text).toContain("line 23");
    expect(text).not.toContain("line 24");
  });

  it("describes a thrown string without a stack", () => {
    expect(errorDetails("plain", { at })).toBe("time: 2026-12-11T01:02:03.000Z\nerror: plain");
  });
});
