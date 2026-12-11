import type { TranscriptRequestSummary } from "../../shared/agent-contract";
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

/** One mark on the rail. */
export interface TranscriptTurn {
  /** The id of the person's request, which is also the id the transcript can reveal. */
  id: string;
  /** The request's row in the transcript's blocks, so its place can be read from the virtualizer. */
  blockIndex: number;
  /** What the request said, as plain words; empty for one that only carried files. */
  prompt: string;
  /** The start of the first answer, as plain words; empty while there is none. */
  reply: string;
}

/** A row of the transcript, as far as the turns need to know it. */
export interface TurnRow {
  kind: string;
  id: string;
  item?: TranscriptItem;
}

const PROMPT_CHARS = 160;
const REPLY_CHARS = 260;

// Every streamed chunk rebuilds the turns; only the reply still growing is new. Each text is
// read once. Cleared whole when it grows large, which only a very long session reaches.
const plainCache = new Map<string, string>();
const PLAIN_CACHE_SIZE = 500;

/** Markdown read as the words a preview shows: no headings, emphasis, code marks or link targets. */
export function plainPreview(markdown: string, limit: number): string {
  // Only the start is ever shown, so only the start is read, with room for the marks stripped.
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

/**
 * The conversation's turns, oldest first, read from its rows. A turn starts at the person's
 * request and runs until they send the next one. The reply is the first thing the assistant
 * said in it.
 */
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

/**
 * The rail's turns over the whole conversation. The loaded rows hold only some pages of it;
 * the request summaries list every request the session has, so the rail can reach one that
 * is not loaded yet. A loaded turn keeps its row and its reply; one that is not loaded has no
 * row (`blockIndex` -1) and only its words. A loaded request the summaries do not list yet
 * (one just sent) stays where the rows put it, after the ones before it.
 */
export function railTurns(
  loaded: readonly TranscriptTurn[],
  summaries: readonly TranscriptRequestSummary[] | undefined,
): TranscriptTurn[] {
  if (!summaries || summaries.length === 0) return [...loaded];
  const byId = new Map(loaded.map((turn) => [turn.id, turn]));
  const listed = new Set(summaries.map((summary) => summary.id));
  const turns: TranscriptTurn[] = summaries.map(
    (summary) =>
      byId.get(summary.id) ?? {
        id: summary.id,
        blockIndex: -1,
        prompt: plainPreview(summary.text, PROMPT_CHARS),
        reply: "",
      },
  );
  // Unlisted loaded turns go right after the listed turn loaded before them.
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

/** Whether two sets of turns draw the same rail: positions in the transcript are not drawn. */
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

/** Where a turn's request starts, from the top of the transcript's rows. */
export interface TurnStart {
  id: string;
  start: number;
}

/**
 * Which turn is being read: the last to start above `line`, or the first when none has. At the
 * end of the conversation it is the last turn, which may be too short to reach the line: opened
 * at the bottom, a short last answer starts low on the screen and the turn before it would win.
 */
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

/**
 * The widest pane the rail still has no room in. It sits in the margin beside the reading
 * column (760px wide, 48px of breathing room), so it is drawn only where that margin holds the
 * marks clear of the messages.
 */
export const TRANSCRIPT_RAIL_MIN_PANE_PX = 880;

export function transcriptRailFits(paneWidth: number): boolean {
  return paneWidth >= TRANSCRIPT_RAIL_MIN_PANE_PX;
}

/** Fewer turns than this have nothing to move between. */
export const TRANSCRIPT_RAIL_MIN_TURNS = 2;

/** The mark a key moves focus to along the rail, or null for a key it does not use. */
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

/**
 * The scroll position that brings a mark into a list's view with the least movement, or the
 * current one when it is already in view.
 */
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
