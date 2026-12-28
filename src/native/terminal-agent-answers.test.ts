import { describe, expect, it, vi } from "vitest";
import { completedAnswerOf, createTranscriptTailCache, transcriptReading } from "./terminal-agent-answers";
import type { TranscriptReader } from "./terminal-agent-transcripts";

const location = {} as Parameters<TranscriptReader>[0];

function source(initial: string) {
  const file = { text: initial, identity: "1:1", missing: false };
  const read = vi.fn<TranscriptReader>(async (_location, offset, limit) => {
    if (file.missing) return undefined;
    const text = file.text.slice(offset, offset + limit);
    return { path: "/t.jsonl", size: file.text.length, identity: file.identity, text, consumed: text.length, read: text.length };
  });
  const contentReads = () => read.mock.calls.filter(([, , limit]) => limit > 0).length;
  return { file, read, contentReads };
}

describe("transcript tail cache", () => {
  it("reads and parses again only when the file changes, shrinks or is replaced", async () => {
    const { file, read, contentReads } = source("one\n");
    const cache = createTranscriptTailCache(read);
    const parse = vi.fn((tail: string) => tail);
    const derive = () => cache.derive("a", "state", location, parse);

    await expect(derive()).resolves.toBe("one\n");
    await expect(derive()).resolves.toBe("one\n");
    expect([parse.mock.calls.length, contentReads()]).toEqual([1, 1]);

    file.text = "one\ntwo\n";
    await expect(derive()).resolves.toBe("one\ntwo\n");
    file.text = "x\n";
    await expect(derive()).resolves.toBe("x\n");
    file.identity = "1:2";
    await expect(derive()).resolves.toBe("x\n");
    expect([parse.mock.calls.length, contentReads()]).toEqual([4, 4]);
  });

  it("keeps sessions, slots and variants apart and forgets a session", async () => {
    const { file, read } = source("one\n");
    const cache = createTranscriptTailCache(read);
    const parse = vi.fn((tail: string) => tail);

    await cache.derive("a", "state", location, parse);
    await cache.derive("b", "state", location, parse);
    await cache.derive("a", "ending", location, parse);
    await cache.derive("a", "state", location, parse, { variant: "turn-2" });
    cache.forget("b");
    await cache.derive("b", "state", location, parse);
    expect(parse).toHaveBeenCalledTimes(5);

    file.missing = true;
    await expect(cache.derive("a", "state", location, parse)).resolves.toBeUndefined();
  });
});

describe("transcript reading", () => {
  const lines = (...rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

  it("derives the turn state and the completed answer from one text", () => {
    const text = lines(
      { type: "event_msg", payload: { type: "task_started", turn_id: "t1" } },
      { type: "event_msg", payload: { type: "task_complete", turn_id: "t1", last_agent_message: "done" } },
    );
    const parse = vi.spyOn(JSON, "parse");

    expect(transcriptReading("codex", text)).toEqual({ turn: "completed", answer: { text: "done", turnId: "t1" } });
    expect(parse).toHaveBeenCalledTimes(2);
    parse.mockRestore();
  });

  it("prefers the hook's answer and refuses a stale one", () => {
    const found = { text: "old", turnId: "t1" };
    expect(completedAnswerOf(undefined, found)).toEqual(found);
    expect(completedAnswerOf({ sequence: 1, state: "completed", answer: "new" }, found)).toEqual({ text: "new" });
    expect(completedAnswerOf({ sequence: 1, state: "interrupted" }, found)).toBeUndefined();
    expect(completedAnswerOf({ sequence: 1, state: "running" }, found)).toBeUndefined();
    expect(completedAnswerOf({ sequence: 2, state: "running", turnId: "t2" }, found)).toBeUndefined();
  });
});
