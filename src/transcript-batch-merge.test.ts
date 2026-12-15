import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "./backend/types";
import {
  applyTranscriptPatch,
  cacheTranscript,
  estimateTranscriptBytes,
  mergeTranscriptItem,
  mergeTranscriptItems,
} from "./transcript-utils";

type Role = "user" | "assistant";

function message(
  id: string,
  role: Role,
  content: string,
  extra: Partial<Extract<TranscriptItem, { kind: "message" }>> = {},
): TranscriptItem {
  return { kind: "message", id, sessionId: "s", role, content, createdAt: "10:00", ...extra };
}

function tool(id: string, status: string, output?: string): TranscriptItem {
  return {
    kind: "tool",
    id,
    sessionId: "s",
    name: "bash",
    description: "bash",
    status,
    createdAt: "10:00",
    ...(output === undefined ? {} : { output }),
  } as TranscriptItem;
}

function notice(id: string, title: string): TranscriptItem {
  return { kind: "notice", id, sessionId: "s", title, content: "", tone: "neutral", createdAt: "10:00" };
}

function sequential(items: TranscriptItem[], incoming: readonly TranscriptItem[]): TranscriptItem[] {
  return incoming.reduce<TranscriptItem[]>(mergeTranscriptItem, items);
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

const TEXTS = [
  "hello",
  "  hello \n",
  "fix the bug",
  "",
  '<local-images>\n- "/tmp/shot.png"\n</local-images>',
  'look\n\n<local-images>\n- "/tmp/shot.png"\n</local-images>',
  "run tests",
];
const MESSAGE_PREFIXES = [
  "msg-",
  "gjc-message-",
  "local-prompt-",
  "local-prompt-renderer-",
  "s:live:",
];
const IMAGE = { id: "img", name: "shot.png", mimeType: "image/png", data: "AAAA" };

function randomItem(next: () => number): TranscriptItem {
  const pick = <T,>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
  const id = String(Math.floor(next() * 6));
  const roll = next();
  if (roll < 0.6) {
    const role: Role = next() < 0.7 ? "user" : "assistant";
    const extra = next() < 0.2 ? { images: [IMAGE] } : next() < 0.1 ? { imageCount: 1 } : {};
    return message(`${pick(MESSAGE_PREFIXES)}${id}`, role, pick(TEXTS), extra);
  }
  if (roll < 0.85)
    return tool(
      `tool-${id}`,
      pick(["running", "pending", "cancelled", "completed"]),
      next() < 0.3 ? "out" : undefined,
    );
  return notice(`${pick(["gjc-cancelled-", "shared-cancelled-", "notice-"])}${id}`, pick(["Stopped", "Cancelled"]));
}

function expectSameMerge(items: TranscriptItem[], incoming: readonly TranscriptItem[]): void {
  const expected = sequential(items, incoming);
  const actual = mergeTranscriptItems(items, incoming);
  expect(actual).toEqual(expected);
  const known = new Set<TranscriptItem>([...items, ...incoming]);
  expected.forEach((item, index) => {
    if (known.has(item)) expect(actual[index]).toBe(item);
  });
}

describe("mergeTranscriptItems", () => {
  it("matches merging one item at a time over random histories and batches", () => {
    const next = random(20261214);
    for (let round = 0; round < 1500; round += 1) {
      const base: TranscriptItem[] = [];
      const length = Math.floor(next() * 24);
      for (let index = 0; index < length; index += 1) base.push(randomItem(next));
      const items = next() < 0.85 ? sequential([], base) : base;
      const incoming = Array.from({ length: 2 + Math.floor(next() * 14) }, () => randomItem(next));
      expectSameMerge(items, incoming);
    }
  });

  it("matches the single-item rules for every special echo case in one batch", () => {
    const renderer = message("local-prompt-renderer-1", "user", "look", { images: [IMAGE] });
    const live = message("s:live:1", "user", "fix the bug");
    const local = message("local-prompt-2", "user", "run tests");
    const gjcAnswer = message("gjc-message-3", "assistant", "done");
    const running = tool("tool-1", "running");
    const localCancel = notice("gjc-cancelled-1", "Stopped");
    const items = [renderer, live, local, gjcAnswer, running, localCancel];
    const incoming = [
      message("msg-1", "user", "look"),
      message("local-prompt-renderer-9", "user", "fix the bug"),
      message("gjc-message-4", "user", "run  tests"),
      message("msg-3", "assistant", "done"),
      tool("tool-1", "cancelled"),
      notice("shared-cancelled-1", "Stopped"),
      message("msg-2", "user", "run tests"),
      tool("tool-2", "running"),
      tool("tool-2", "completed", "ok"),
    ];
    expectSameMerge(items, incoming);
    const merged = mergeTranscriptItems(items, incoming);
    expect(merged.map((item) => item.id)).toEqual([
      "msg-1",
      "s:live:1",
      "msg-2",
      "msg-3",
      "tool-1",
      "shared-cancelled-1",
      "tool-2",
    ]);
    expect(merged[0]).toMatchObject({ images: [IMAGE] });
    expect(merged[4]).toBe(running);
  });

  it("keeps every untouched item and returns the same list when nothing changes", () => {
    const items = Array.from({ length: 50 }, (_, index) => tool(`tool-${index}`, "completed", "ok"));
    const updated = tool("tool-10", "failed");
    const merged = mergeTranscriptItems(items, [updated, tool("tool-new", "running")]);
    expect(merged).not.toBe(items);
    expect(merged[10]).toBe(updated);
    merged.forEach((item, index) => {
      if (index !== 10 && index < items.length) expect(item).toBe(items[index]);
    });
    const running = [tool("tool-a", "running"), tool("tool-b", "running")];
    expect(mergeTranscriptItems(running, [tool("tool-a", "cancelled"), running[1]!])).toBe(running);
    expect(mergeTranscriptItems(running, [])).toBe(running);
  });

  it("falls back to one-at-a-time merging when the history already repeats an id", () => {
    const items = [message("msg-1", "assistant", "a"), message("msg-1", "assistant", "b")];
    const incoming = [message("msg-1", "assistant", "c"), message("msg-2", "assistant", "d")];
    expectSameMerge(items, incoming);
  });

  it("reads each history row a bounded number of times instead of once per update", () => {
    const size = 2000;
    const updates = 500;
    const items = Array.from({ length: size }, (_, index) => tool(`tool-${index}`, "running"));
    const incoming = Array.from({ length: updates }, (_, index) =>
      index % 5 === 0
        ? tool(`tool-new-${index}`, "running")
        : tool(`tool-${size - 1 - index}`, "completed", "ok"),
    );
    let reads = 0;
    const counted = new Proxy(items, {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/u.test(property)) reads += 1;
        return Reflect.get(target, property, receiver);
      },
    });
    const merged = mergeTranscriptItems(counted, incoming);
    expect(merged).toHaveLength(size + updates / 5);
    expect(reads).toBeLessThanOrEqual(3 * size + 2 * updates);
  });
});

describe("applyTranscriptPatch", () => {
  it("merges a whole patch in one pass with the same result as one item at a time", () => {
    const local = message("local-prompt-renderer-1", "user", "hello");
    const answer = message("msg-2", "assistant", "hi");
    const patch = [message("msg-1", "user", "hello"), message("msg-2", "assistant", "hi there"), tool("tool-1", "running")];
    const next = applyTranscriptPatch({ s: [local, answer] }, "s", patch);
    expect(next.s).toEqual(sequential([local, answer], patch));
  });
});

describe("cacheTranscript size budget", () => {
  const heavy = (session: string, count: number): TranscriptItem[] =>
    Array.from({ length: count }, (_, index) => message(`${session}-${index}`, "assistant", "x".repeat(1000)));

  it("estimates the payload of a transcript from its text", () => {
    const items = heavy("a", 10);
    const bytes = estimateTranscriptBytes(items);
    expect(bytes).toBeGreaterThan(10 * 2000);
    expect(bytes).toBeLessThan(10 * 3000);
    expect(estimateTranscriptBytes(items)).toBe(bytes);
  });

  it("drops the oldest sessions when a newly opened one pushes the cache over its budget", () => {
    const a = heavy("a", 10);
    const b = heavy("b", 10);
    const c = heavy("c", 10);
    const budget = estimateTranscriptBytes(a) * 2 + 100;
    let cached = cacheTranscript({}, "a", a, 3, budget);
    cached = cacheTranscript(cached, "b", b, 3, budget);
    expect(Object.keys(cached)).toEqual(["a", "b"]);
    cached = cacheTranscript(cached, "c", c, 3, budget);
    expect(Object.keys(cached)).toEqual(["b", "c"]);
  });

  it("keeps the session being opened even when it alone is over the budget", () => {
    const small = heavy("a", 1);
    const big = heavy("b", 20);
    const cached = cacheTranscript({ a: small }, "b", big, 3, estimateTranscriptBytes(big) - 1);
    expect(Object.keys(cached)).toEqual(["b"]);
    expect(cached.b).toBe(big);
  });

  it("never evicts by size while an already cached session grows", () => {
    const a = heavy("a", 10);
    const b = heavy("b", 10);
    const budget = estimateTranscriptBytes(a) * 2 + 100;
    const cached = cacheTranscript({ a, b }, "a", [...a, ...heavy("a-more", 5)], 3, budget);
    expect(Object.keys(cached)).toEqual(["b", "a"]);
  });

  it("still keeps no more sessions than the count limit", () => {
    let cached: Record<string, TranscriptItem[]> = {};
    for (const id of ["a", "b", "c", "d"]) cached = cacheTranscript(cached, id, heavy(id, 1));
    expect(Object.keys(cached)).toEqual(["b", "c", "d"]);
  });
});
