import type { TranscriptRequestSummary } from "../../shared/agent-contract";
import { isDelegationWakeSummary } from "../../shared/delegation";
import type { TranscriptItem } from "../backend/types";
import { copyableMessageText } from "../transcript-utils";

/**
 * The turns of a conversation, for the rail beside it: where each starts, and the words its
 * preview shows.
 *
 * Reading rules (a turn starts where the person sends something; which turn is being read is
 * the last to start above a line a third of the way down the view, or the last turn at the
 * end of the conversation) adapted from OpenBot (MIT, CopilotKit/openbot):
 * app/src/components/channels/transcript-turns.ts and transcript-rail.tsx. See
 * THIRD_PARTY_NOTICES.md.
 */

export interface TranscriptTurn {
  id: string;
  blockIndex: number;
  prompt: string;
  reply: string;
}

export interface TurnRow {
  kind: string;
  id: string;
  item?: TranscriptItem;
}

const PROMPT_CHARS = 160;
const REPLY_CHARS = 260;

const plainCache = new Map<string, string>();
const PLAIN_CACHE_SIZE = 500;

export function plainPreview(markdown: string, limit: number): string {
  const head = markdown.slice(0, limit * 3);
  const key = `${limit}:${head}`;
  const cached = plainCache.get(key);
  if (cached !== undefined) return cached;
  if (plainCache.size >= PLAIN_CACHE_SIZE) plainCache.clear();
  const plain = head
    .replace(/```[^\n]*\n?/gu, " ")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+\.)\s+/gmu, "")
    .replace(/[*_~`]+/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  const cut = plain.length > limit ? `${plain.slice(0, limit).trimEnd()}…` : plain;
  plainCache.set(key, cut);
  return cut;
}

export function transcriptTurns(rows: readonly TurnRow[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  let current: TranscriptTurn | null = null;
  rows.forEach((row, blockIndex) => {
    const item = row.kind === "item" ? row.item : undefined;
    if (!item || item.kind !== "message") return;
    if (item.role === "user") {
      current = {
        id: item.id,
        blockIndex,
        prompt: plainPreview(copyableMessageText(item.content), PROMPT_CHARS),
        reply: "",
      };
      turns.push(current);
      return;
    }
    if (item.role === "assistant" && current && current.reply === "" && item.content) {
      current.reply = plainPreview(item.content, REPLY_CHARS);
    }
  });
  return turns;
}

export function railTurns(
  loaded: readonly TranscriptTurn[],
  summaries: readonly TranscriptRequestSummary[] | undefined,
): TranscriptTurn[] {
  const shown = summaries?.filter((summary) => !isDelegationWakeSummary(summary.text)) ?? [];
  if (shown.length === 0) return [...loaded];
  const byId = new Map(loaded.map((turn) => [turn.id, turn]));
  const listed = new Set(shown.map((summary) => summary.id));
  const turns: TranscriptTurn[] = shown.map(
    (summary) =>
      byId.get(summary.id) ?? {
        id: summary.id,
        blockIndex: -1,
        prompt: plainPreview(summary.text, PROMPT_CHARS),
        reply: "",
      },
  );
  let after = -1;
  for (const turn of loaded) {
    if (listed.has(turn.id)) {
      after = turns.findIndex((candidate) => candidate.id === turn.id);
      continue;
    }
    turns.splice(after + 1, 0, turn);
    after += 1;
  }
  return turns;
}

export function sameTurns(a: readonly TranscriptTurn[], b: readonly TranscriptTurn[]): boolean {
  return (
    a.length === b.length &&
    a.every((turn, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        turn.id === other.id &&
        turn.prompt === other.prompt &&
        turn.reply === other.reply
      );
    })
  );
}

export interface TurnStart {
  id: string;
  start: number;
}

export function activeTurnId(
  starts: readonly TurnStart[],
  line: number,
  atEnd: boolean,
): string | null {
  if (atEnd) return starts.at(-1)?.id ?? null;
  let current: string | null = null;
  for (const turn of starts) {
    if (current !== null && turn.start > line) break;
    current = turn.id;
  }
  return current;
}

export const TRANSCRIPT_RAIL_MIN_PANE_PX = 880;

export function transcriptRailFits(paneWidth: number): boolean {
  return paneWidth >= TRANSCRIPT_RAIL_MIN_PANE_PX;
}

export const TRANSCRIPT_RAIL_MIN_TURNS = 2;

export function railKeyTarget(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowUp":
      return Math.max(0, index - 1);
    case "ArrowDown":
      return Math.min(count - 1, index + 1);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

export function scrollTopToShow(
  current: number,
  viewHeight: number,
  markTop: number,
  markHeight: number,
): number {
  if (markTop < current) return markTop;
  if (markTop + markHeight > current + viewHeight) return markTop + markHeight - viewHeight;
  return current;
}
