import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../backend/types";
import {
  foldTranscriptBlocks,
  turnFolds,
  turnStartBlockIds,
} from "../transcript-utils";
import {
  TranscriptLayoutCache,
  nextRowKeys,
  rowIdsChanged,
  type TranscriptLayoutOptions,
} from "./transcript-layout";
import { transcriptTurns } from "./transcript-turns";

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

let serial = 0;

function user(content = "do it"): TranscriptItem {
  serial += 1;
  return { kind: "message", id: `u${serial}`, sessionId: "s", role: "user", content, createdAt: "10:00" };
}

function reply(content: string, streaming = false): TranscriptItem {
  serial += 1;
  return {
    kind: "message",
    id: `a${serial}`,
    sessionId: "s",
    role: "assistant",
    content,
    createdAt: "10:05",
    streaming,
    usage: { tokens: 10, costUsd: 0.01 },
  };
}

function tool(status = "completed"): TranscriptItem {
  serial += 1;
  return {
    kind: "tool",
    id: `t${serial}`,
    sessionId: "s",
    name: "bash",
    description: "bash",
    status,
    createdAt: "10:01",
  } as TranscriptItem;
}

function thought(): TranscriptItem {
  serial += 1;
  return { kind: "thought", id: `h${serial}`, sessionId: "s", content: "hmm", createdAt: "10:02", streaming: false };
}

function randomItem(next: () => number): TranscriptItem {
  const roll = next();
  if (roll < 0.18) return user(next() < 0.2 ? "```\n" : "please fix it");
  if (roll < 0.4) return reply(next() < 0.15 ? "" : "done", next() < 0.2);
  if (roll < 0.8)
    return tool(["completed", "failed", "denied", "running", "approval-required"][Math.floor(next() * 5)]);
  return thought();
}

function reference(items: readonly TranscriptItem[], options: TranscriptLayoutOptions) {
  const folds = options.folds ? turnFolds(items, options.newestSettled) : [];
  const blocks = foldTranscriptBlocks(items, folds, options.openFolds);
  return { folds, blocks, turnStarts: [...turnStartBlockIds(blocks)], turns: transcriptTurns(blocks) };
}

function expectSameLayout(cache: TranscriptLayoutCache, items: readonly TranscriptItem[], options: TranscriptLayoutOptions): void {
  const built = cache.build(items, options);
  const expected = reference(items, options);
  expect(built.folds).toEqual(expected.folds);
  expect(built.blocks).toEqual(expected.blocks);
  expect([...built.turnStarts]).toEqual(expected.turnStarts);
  expect(built.turns).toEqual(expected.turns);
}

function conversation(turns: number, toolsPerTurn: number): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    items.push(user(), thought());
    for (let index = 0; index < toolsPerTurn; index += 1) items.push(tool());
    items.push(reply("done"));
  }
  return items;
}

describe("TranscriptLayoutCache", () => {
  it("lays out the same rows, folds and turns as the full pipeline through random edits", () => {
    const next = random(1214);
    for (let round = 0; round < 60; round += 1) {
      const cache = new TranscriptLayoutCache();
      let items = Array.from({ length: Math.floor(next() * 40) }, () => randomItem(next));
      let open = new Set<string>();
      for (let step = 0; step < 40; step += 1) {
        const roll = next();
        if (roll < 0.3 && items.length > 0) {
          const last = items.at(-1)!;
          items = [
            ...items.slice(0, -1),
            last.kind === "message"
              ? { ...last, content: `${last.content} more`, streaming: next() < 0.5 }
              : { ...last },
          ];
        } else if (roll < 0.55) {
          items = [...items, randomItem(next)];
        } else if (roll < 0.65) {
          items = [...Array.from({ length: 1 + Math.floor(next() * 4) }, () => randomItem(next)), ...items];
        } else if (roll < 0.75 && items.length > 0) {
          const at = Math.floor(next() * items.length);
          items = items.filter((_, index) => index !== at);
        } else if (roll < 0.85 && items.length > 0) {
          const at = Math.floor(next() * items.length);
          items = items.map((item, index) => (index === at ? { ...item } : item));
        } else {
          const prompts = items.filter((item) => item.kind === "message" && item.role === "user");
          open = new Set(prompts.filter(() => next() < 0.4).map((item) => item.id));
        }
        expectSameLayout(cache, items, {
          folds: next() < 0.85,
          newestSettled: next() < 0.5,
          openFolds: open,
        });
      }
    }
  });

  it("rebuilds only the turn that changed and keeps the rest of the layout as it was", () => {
    const cache = new TranscriptLayoutCache();
    const items = conversation(30, 4);
    const options = { folds: true, newestSettled: false, openFolds: new Set<string>() };
    const first = cache.build(items, options);
    const streaming = reply("partial", true);
    const running = tool("running");
    const growing = [...items, user(), running, streaming];
    const second = cache.build(growing, options);
    const settledTurns = first.turns.at(-1)!.blockIndex;
    expect(second.folds.slice(0, -1)).toEqual(first.folds);
    second.folds.slice(0, -1).forEach((fold, index) => expect(fold).toBe(first.folds[index]));
    first.blocks.slice(0, settledTurns).forEach((block, index) => expect(second.blocks[index]).toBe(block));
    const third = cache.build(
      growing.map((item) => (item === running ? ({ ...running, status: "completed" } as TranscriptItem) : item)),
      options,
    );
    expect(third.folds).toBe(second.folds);
    expect(third.turns).toBe(second.turns);
    expect(third.turnStarts).toBe(second.turnStarts);
    const newestTurn = second.turns.at(-1)!.blockIndex;
    second.blocks.slice(0, newestTurn).forEach((block, index) => expect(third.blocks[index]).toBe(block));
    expect(third.blocks[newestTurn]).toBe(second.blocks[newestTurn]);
    const fourth = cache.build(
      [...growing.slice(0, -1), { ...streaming, content: "partial and more" } as TranscriptItem],
      options,
    );
    expect(fourth.turns.slice(0, -1)).toEqual(third.turns.slice(0, -1));
    fourth.turns.slice(0, -1).forEach((turn, index) => expect(turn).toBe(third.turns[index]));
    expect(fourth.turns.at(-1)).toMatchObject({ reply: "partial and more" });
  });

  it("moves folds and turn positions when earlier history arrives", () => {
    const cache = new TranscriptLayoutCache();
    const items = conversation(3, 2);
    const options = { folds: true, newestSettled: true, openFolds: new Set<string>() };
    cache.build(items, options);
    expectSameLayout(cache, [...conversation(2, 3), ...items], options);
    expectSameLayout(cache, items, { ...options, openFolds: new Set([items[0]!.id]) });
  });
});

describe("row keys", () => {
  const row = (id: string) => ({ id });

  it("notices any change in the row ids, wherever it is", () => {
    const rows = [row("a"), row("b"), row("c")];
    expect(rowIdsChanged(rows, [row("a"), row("b"), row("c")])).toBe(false);
    expect(rowIdsChanged(rows, [row("a"), row("x"), row("c")])).toBe(true);
    expect(rowIdsChanged(rows, [row("a"), row("b")])).toBe(true);
    expect(rowIdsChanged(rows, [row("b"), row("a"), row("c")])).toBe(true);
  });

  it("keeps one key function while the ids stay the same", () => {
    const first = nextRowKeys(null, [row("a"), row("b")]);
    const same = nextRowKeys(first, [row("a"), row("b")]);
    expect(same.version).toBe(first.version);
    expect(same.keyOf).toBe(first.keyOf);
    const changed = nextRowKeys(same, [row("a"), row("c")]);
    expect(changed.version).toBe(first.version + 1);
    expect(changed.keyOf).not.toBe(first.keyOf);
    expect([changed.keyOf(0), changed.keyOf(1), changed.keyOf(2)]).toEqual(["a", "c", 2]);
  });
});

describe("the message that wakes a conductor", () => {
  const wake = "[Themis] 맡긴 위임이 끝났습니다: dlg-1 (completed). wait 도구로 결과를 받으세요.";

  it("is not shown and leaves its turn's work and answer in place", () => {
    const asked = user();
    const first = reply("맡겼습니다");
    const woken = user(wake);
    const work = [tool(), tool()];
    const last = reply("정리했습니다");
    const items = [asked, first, woken, ...work, last];
    for (const folds of [true, false]) {
      const layout = new TranscriptLayoutCache().build(items, { folds, newestSettled: true, openFolds: new Set() });
      expect(layout.blocks.some((block) => block.kind === "item" && block.item.id === woken.id)).toBe(false);
      expect(layout.blocks.map((block) => block.id)).toEqual(expect.arrayContaining([asked.id, first.id, last.id]));
      expect(layout.blocks).toHaveLength(4);
      expect(layout.turns.map((turn) => turn.id)).toEqual([asked.id]);
    }
  });

  it("stays visible when a person sends it with an image", () => {
    const pictured = { ...user(wake), images: [{ id: "i1", name: "a.png", mimeType: "image/png", data: "" }] } as TranscriptItem;
    const layout = new TranscriptLayoutCache().build([pictured], { folds: true, newestSettled: true, openFolds: new Set() });
    expect(layout.blocks.map((block) => block.id)).toEqual([pictured.id]);
  });

  it("stays visible when a person quotes it", () => {
    const quoted = user(`${wake} 이거 안 뜨게 할 수 있나?`);
    const layout = new TranscriptLayoutCache().build([quoted], { folds: true, newestSettled: true, openFolds: new Set() });
    expect(layout.blocks.map((block) => block.id)).toEqual([quoted.id]);
  });
});
