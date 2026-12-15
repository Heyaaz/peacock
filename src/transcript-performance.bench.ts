import { bench, describe } from "vitest";
import type { TranscriptItem } from "./backend/types";
import {
  appendProgressBlock,
  foldTranscriptBlocks,
  mergeTranscriptItem,
  mergeTranscriptItems,
  turnFolds,
  turnStartBlockIds,
  type ProgressBlock,
} from "./transcript-utils";
import { TranscriptLayoutCache, nextRowKeys, type RowKeys } from "./app/transcript-layout";
import { transcriptTurns } from "./app/transcript-turns";

const N = 2000;
const M = 500;

function message(id: string, role: "user" | "assistant", content: string): TranscriptItem {
  return { kind: "message", id, sessionId: "s", role, content, createdAt: "10:00" };
}

function tool(id: string, status: string): TranscriptItem {
  return { kind: "tool", id, sessionId: "s", name: "bash", description: "bash", status, createdAt: "10:01" } as TranscriptItem;
}

function history(size: number): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  for (let index = 0; items.length < size; index += 1) {
    items.push(message(`gjc-message-u${index}`, "user", `request ${index}`));
    for (let step = 0; step < 7 && items.length < size; step += 1) items.push(tool(`tool-${index}-${step}`, "completed"));
    if (items.length < size) items.push(message(`gjc-message-a${index}`, "assistant", `answer ${index}`));
  }
  return items;
}

const items = history(N);
const toolIds = items.filter((item) => item.kind === "tool").map((item) => item.id);
const updates: TranscriptItem[] = Array.from({ length: M }, (_, index) => {
  if (index % 25 === 0) return message(`msg-new-${index}`, "user", `request ${index}`);
  if (index % 5 === 0) return tool(`tool-new-${index}`, "running");
  return tool(toolIds[(index * 7919) % toolIds.length]!, "failed");
});

describe(`merge ${M} updates into ${N} items`, () => {
  bench("before: one item at a time", () => {
    let next = items;
    for (const item of updates) next = mergeTranscriptItem(next, item);
  });
  bench("after: one batch", () => {
    mergeTranscriptItems(items, updates);
  });
});

const progress: ProgressBlock = {
  kind: "progress",
  id: "gajae-progress:s:turn",
  work: { kind: "tool" },
  clock: { startedAt: 0, ran: true },
  activityAt: 0,
  queuedMessage: false,
} as unknown as ProgressBlock;
const open = new Set<string>();
const streamed = [...items, message("gjc-message-live", "user", "live"), message("gjc-message-reply", "assistant", "")];
const frames = Array.from({ length: 60 }, (_, index) => {
  const next = streamed.slice();
  next[next.length - 1] = { ...next[next.length - 1]!, content: "x".repeat(index + 1) } as TranscriptItem;
  return next;
});

describe(`lay out ${frames.length} streamed updates of a ${N}-item transcript`, () => {
  bench("before: full pipeline and joined row ids", () => {
    for (const visible of frames) {
      const folds = turnFolds(visible, false);
      const grouped = foldTranscriptBlocks(visible, folds, open);
      turnStartBlockIds(grouped);
      const rows = appendProgressBlock(grouped, progress);
      transcriptTurns(rows);
      rows.map((row) => row.id).join("\u0000");
    }
  });
  const cache = new TranscriptLayoutCache();
  let keys: RowKeys | null = null;
  bench("after: per-turn layout cache and row keys", () => {
    for (const visible of frames) {
      const layout = cache.build(visible, { folds: true, newestSettled: false, openFolds: open });
      const rows = appendProgressBlock(layout.blocks, progress);
      keys = nextRowKeys(keys, rows);
    }
  });
});
