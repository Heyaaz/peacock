import { isDelegationWake } from "../../shared/delegation";
import type { TranscriptItem } from "../backend/types";
import {
  groupTranscriptItems,
  turnFolds,
  type TranscriptBlock,
  type TurnFold,
} from "../transcript-utils";
import { transcriptTurns, type TranscriptTurn } from "./transcript-turns";

export interface TranscriptLayoutOptions {
  folds: boolean;
  newestSettled: boolean;
  openFolds: ReadonlySet<string>;
}

export interface TranscriptLayout {
  folds: TurnFold[];
  blocks: TranscriptBlock[];
  turnStarts: ReadonlySet<string>;
  turns: TranscriptTurn[];
}

interface TurnPart {
  start: number;
  items: readonly TranscriptItem[];
  folds: boolean;
  settled: boolean;
  open: boolean;
  fold: TurnFold | undefined;
  blocks: TranscriptBlock[];
  blockStart: number;
  turn: TranscriptTurn | undefined;
}

function isPrompt(item: TranscriptItem): boolean {
  return item.kind === "message" && item.role === "user";
}

function sameRun(
  cached: readonly TranscriptItem[],
  items: readonly TranscriptItem[],
  start: number,
  end: number,
): boolean {
  if (cached.length !== end - start) return false;
  for (let index = start; index < end; index += 1) {
    if (cached[index - start] !== items[index]) return false;
  }
  return true;
}

function sameList<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function sameTurn(left: TranscriptTurn, right: TranscriptTurn): boolean {
  return (
    left.id === right.id &&
    left.blockIndex === right.blockIndex &&
    left.prompt === right.prompt &&
    left.reply === right.reply
  );
}

function foldAt(fold: TurnFold, start: number): TurnFold {
  return { ...fold, start: fold.start + start, end: fold.end + start };
}

function partBlocks(
  items: readonly TranscriptItem[],
  fold: TurnFold | undefined,
  absolute: TurnFold | undefined,
  open: boolean,
): TranscriptBlock[] {
  if (!fold || !absolute) return groupTranscriptItems(items);
  return [
    ...groupTranscriptItems(items.slice(0, fold.start)),
    { kind: "fold", id: `fold-${fold.id}`, fold: absolute, open },
    ...(open ? groupTranscriptItems(items.slice(fold.start, fold.end)) : []),
    ...groupTranscriptItems(items.slice(fold.end)),
  ];
}

function reuseBlocks(
  blocks: TranscriptBlock[],
  previous: readonly TranscriptBlock[],
): TranscriptBlock[] {
  const byId = new Map(previous.map((block) => [block.id, block]));
  return blocks.map((block) => {
    const earlier = byId.get(block.id);
    if (block.kind === "item" && earlier?.kind === "item" && earlier.item === block.item)
      return earlier;
    if (block.kind === "tools" && earlier?.kind === "tools" && sameList(earlier.items, block.items))
      return earlier;
    return block;
  });
}

function buildPart(
  items: readonly TranscriptItem[],
  start: number,
  prompted: boolean,
  folds: boolean,
  settled: boolean,
  openFolds: ReadonlySet<string>,
  previous: TurnPart | undefined,
): TurnPart {
  const fold = folds && prompted ? turnFolds(items, settled)[0] : undefined;
  const open = fold ? openFolds.has(fold.id) : false;
  const absolute = fold ? foldAt(fold, start) : undefined;
  const hidden = prompted && isDelegationWake(items[0]!);
  const parted = partBlocks(items, fold, absolute, open);
  const laid = hidden ? parted.slice(1) : parted;
  const blocks = previous ? reuseBlocks(laid, previous.blocks) : laid;
  return {
    start,
    items,
    folds,
    settled,
    open,
    fold: absolute,
    blocks,
    blockStart: 0,
    turn: prompted && !hidden ? transcriptTurns(blocks)[0] : undefined,
  };
}

function movePart(part: TurnPart, start: number): TurnPart {
  if (part.start === start) return part;
  const fold = part.fold ? foldAt(part.fold, start - part.start) : undefined;
  return {
    ...part,
    start,
    fold,
    blocks: fold
      ? part.blocks.map((block) => (block.kind === "fold" ? { ...block, fold } : block))
      : part.blocks,
  };
}

export class TranscriptLayoutCache {
  private parts = new Map<string, TurnPart>();
  private last: TranscriptLayout | undefined;

  build(items: readonly TranscriptItem[], options: TranscriptLayoutOptions): TranscriptLayout {
    const starts: number[] = [];
    for (let index = 0; index < items.length; index += 1) {
      if (index === 0 || isPrompt(items[index]!)) starts.push(index);
    }
    const parts = new Map<string, TurnPart>();
    const folds: TurnFold[] = [];
    const blocks: TranscriptBlock[] = [];
    const turns: TranscriptTurn[] = [];
    const prompts: string[] = [];
    starts.forEach((start, at) => {
      const end = starts[at + 1] ?? items.length;
      const first = items[start]!;
      const prompted = isPrompt(first);
      const settled = end < items.length || options.newestSettled;
      const key = prompted ? `turn:${first.id}` : `lead:${first.id}`;
      const cached = this.parts.get(key);
      const reusable =
        cached !== undefined &&
        cached.folds === options.folds &&
        cached.settled === settled &&
        sameRun(cached.items, items, start, end) &&
        (cached.fold === undefined || cached.open === options.openFolds.has(cached.fold.id));
      let part = reusable
        ? movePart(cached, start)
        : buildPart(
            items.slice(start, end),
            start,
            prompted,
            options.folds,
            settled,
            options.openFolds,
            cached,
          );
      if (part.turn && part.blockStart !== blocks.length)
        part = { ...part, blockStart: blocks.length, turn: { ...part.turn, blockIndex: blocks.length } };
      if (part !== cached && part.turn && cached?.turn && sameTurn(part.turn, cached.turn))
        part = { ...part, turn: cached.turn };
      parts.set(key, part);
      if (part.fold) folds.push(part.fold);
      if (part.turn) turns.push(part.turn);
      if (prompted) prompts.push(first.id);
      for (const block of part.blocks) blocks.push(block);
    });
    this.parts = parts;
    const last = this.last;
    const layout: TranscriptLayout = {
      folds: last && sameList(last.folds, folds) ? last.folds : folds,
      blocks,
      turnStarts:
        last && sameList([...last.turnStarts], prompts) ? last.turnStarts : new Set(prompts),
      turns: last && sameList(last.turns, turns) ? last.turns : turns,
    };
    this.last = layout;
    return layout;
  }
}

export interface RowKeys {
  version: number;
  rows: readonly { id: string }[];
  keyOf: (index: number) => string | number;
}

export function rowIdsChanged(
  previous: readonly { id: string }[],
  next: readonly { id: string }[],
): boolean {
  if (previous === next) return false;
  if (previous.length !== next.length) return true;
  for (let index = next.length - 1; index >= 0; index -= 1) {
    if (previous[index]!.id !== next[index]!.id) return true;
  }
  return false;
}

export function nextRowKeys(previous: RowKeys | null, rows: readonly { id: string }[]): RowKeys {
  if (previous && previous.rows === rows) return previous;
  if (previous && !rowIdsChanged(previous.rows, rows)) return { ...previous, rows };
  return {
    version: (previous?.version ?? 0) + 1,
    rows,
    keyOf: (index) => rows[index]?.id ?? index,
  };
}
