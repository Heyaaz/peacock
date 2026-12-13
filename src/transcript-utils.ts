import type { SessionStatus, ToolActivity, ToolViewMode, TranscriptItem } from "./backend/types";
import { approveChoice, rejectChoice } from "./app/approval-choice";
import { t } from "./i18n";
import { isDefaultSessionTitle } from "../shared/session-title";
import { summarizeTool } from "./app/tool-summary";
import {
  transcriptDelivery,
  transcriptItemEqual,
  transcriptItemsEqual,
} from "../shared/transcript-item-equal.js";

export { transcriptDelivery, transcriptItemEqual, transcriptItemsEqual };


export const MAX_CACHED_TRANSCRIPTS = 3;

/**
 * What the turn at the bottom of the conversation is doing.
 *
 * `thinking` and `tool` share the working emoticon; the row rotates its own
 * phrases. `waiting` is the session asking the user for input, distinct from
 * the agent still working. `done` is a finished turn — the view only draws it
 * once a clock was actually started, so an old session does not invent a
 * completion row. Assistant text that is still streaming is not a kind: the text is
 * the progress signal, and `currentTurnWork` returns null so the row steps aside.
 */
export type TurnActivityKind =
  | "thinking"
  | "tool"
  | "waiting"
  | "approval"
  | "done"
  | "error";

export interface TurnWork {
  kind: TurnActivityKind;
  /** Fixed phrase. Absent on plain working states, which the composer's status line names. */
  label?: string;
}

export interface TurnSessionHint {
  status?: SessionStatus;
  phase?: string;
  /** GJC is waiting to retry a model call that failed. */
  retrying?: boolean;
}

/** The poses the progress row's mark takes. */
export const GAJAE_EMOTICONS = [
  "coding",
  "sleepy",
  "surprised",
  "celebrate",
  "crying",
] as const;

export type GajaeEmoticon = (typeof GAJAE_EMOTICONS)[number];

const EMOTICON_BY_KIND: Record<TurnActivityKind, GajaeEmoticon> = {
  thinking: "coding",
  tool: "coding",
  waiting: "sleepy",
  approval: "surprised",
  done: "celebrate",
  error: "crying",
};

export function gajaeEmoticonFor(kind: TurnActivityKind): GajaeEmoticon {
  return EMOTICON_BY_KIND[kind];
}


/**
 * Reserved height of the progress virtual row.
 *
 * Every kind uses the same height, including the collapsed summary. The row
 * fades inside this box, so a kind change does not change the estimate the
 * virtualizer reserved and the scroll position does not jump.
 */
export const GAJAE_PROGRESS_ROW_HEIGHT = 44;

/** Default estimate for a message or tool-run row. */
export const TRANSCRIPT_ROW_ESTIMATE = 140;

export function transcriptRowEstimate(
  kind: "item" | "tools" | "progress",
): number {
  return kind === "progress" ? GAJAE_PROGRESS_ROW_HEIGHT : TRANSCRIPT_ROW_ESTIMATE;
}

export interface TurnClock {
  zeroAt: number;
  pausedMs: number;
  /** When set, elapsed stops at this instant. */
  heldAt?: number;
  /** Set once the clock has actually advanced. A paused row we only observed does not become a summary. */
  ran: boolean;
}

export function elapsedTurnMs(
  clock: Pick<TurnClock, "zeroAt" | "pausedMs" | "heldAt">,
  now: number,
): number {
  const end = clock.heldAt ?? now;
  return Math.max(0, end - clock.zeroAt - clock.pausedMs);
}

/**
 * Steps the elapsed clock.
 *
 * Returns the same object when the mode did not change, so a memoised progress
 * row does not re-render just because another transcript row did.
 */
export function stepTurnClock(
  previous: TurnClock | undefined,
  now: number,
  run: boolean,
): TurnClock {
  if (!previous)
    return run
      ? { zeroAt: now, pausedMs: 0, ran: true }
      : { zeroAt: now, pausedMs: 0, heldAt: now, ran: false };
  if (run) {
    if (previous.heldAt === undefined)
      return previous.ran ? previous : { ...previous, ran: true };
    return {
      zeroAt: previous.zeroAt,
      pausedMs: previous.pausedMs + Math.max(0, now - previous.heldAt),
      ran: true,
    };
  }
  if (previous.heldAt !== undefined) return previous;
  return { ...previous, heldAt: now };
}

export interface TurnApprovalAction {
  optionId: string;
  name: string;
}

export interface TurnApproval {
  toolId: string;
  deny?: TurnApprovalAction;
  allow?: TurnApprovalAction;
}

type TailSignal =
  | { kind: "approval" }
  | { kind: "question" }
  | { kind: "tool" }
  | { kind: "thinking" }
  | { kind: "answering" }
  | { kind: "idle" };

/** Live signal in the items after the latest user message. Approval wins. */
function tailSignal(items: readonly TranscriptItem[]): TailSignal {
  let latest: TailSignal | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "message" && item.role === "user") break;
    if (
      item.kind === "question" &&
      item.answerable &&
      (item.status === "pending" || item.status === "rejected")
    )
      return { kind: "question" };
    if (item.kind === "tool" && item.status === "approval-required")
      return { kind: "approval" };
    if (latest) continue;
    if (item.kind === "tool" && (item.status === "running" || item.status === "pending"))
      latest = { kind: "tool" };
    else if (item.kind === "thought" && item.streaming) latest = { kind: "thinking" };
    else if (item.kind === "message" && item.role === "assistant" && item.streaming)
      latest = { kind: "answering" };
  }
  return latest ?? { kind: "idle" };
}

function hasUserTurn(items: readonly TranscriptItem[]): boolean {
  return items.some((item) => item.kind === "message" && item.role === "user");
}

export function latestUserMessageId(
  items: readonly TranscriptItem[],
): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "message" && item.role === "user") return item.id;
  }
  return undefined;
}

function currentTurnApproval(
  items: readonly TranscriptItem[],
): TurnApproval | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "message" && item.role === "user") break;
    if (item.kind !== "tool" || item.status !== "approval-required") continue;
    const options = item.permissionOptions ?? [];
    // The same answers the keyboard gives: "이번만 허용" and "거절", not the first of each kind listed.
    const denyIndex = rejectChoice(options);
    const allowIndex = approveChoice(options);
    const deny = denyIndex === undefined ? undefined : options[denyIndex];
    const allow = allowIndex === undefined ? undefined : options[allowIndex];
    return {
      toolId: item.id,
      ...(deny ? { deny: { optionId: deny.optionId, name: deny.name } } : {}),
      ...(allow ? { allow: { optionId: allow.optionId, name: allow.name } } : {}),
    };
  }
  return undefined;
}

/**
 * Kind and fixed wording for the progress row.
 *
 * Null while an assistant message is streaming. A failed session wins over a
 * stale streaming flag: those flags outlive the turn, and treating them as
 * "still answering" would hide the error row.
 */
export function currentTurnWork(
  items: readonly TranscriptItem[],
  session?: TurnSessionHint | null,
): TurnWork | null {
  if (session?.phase === "compacting")
    return { kind: "thinking", label: t("세션 context 압축 중") };
  if (session?.status === "running" && session.retrying)
    return { kind: "thinking", label: t("모델 오류") };

  const signal = tailSignal(items);
  if (signal.kind === "question")
    return { kind: "waiting", label: t("답변을 기다리고 있어요") };
  if (signal.kind === "approval")
    return { kind: "approval", label: t("승인이 필요해요") };
  if (session?.status === "failed")
    return { kind: "error", label: t("오류가 났어요") };
  if (session?.status === "unknown")
    return { kind: "waiting", label: t("백그라운드 작업 상태를 확인할 수 없습니다") };
  if (signal.kind === "answering") return null;
  if (signal.kind === "tool") return { kind: "tool" };
  if (signal.kind === "thinking") return { kind: "thinking" };
  if (session?.status === "waiting")
    return { kind: "waiting", label: t("입력을 기다리고 있어요") };
  if (session?.status === "running") return { kind: "thinking" };
  if (
    (session == null || session.status === undefined || session.status === "idle") &&
    hasUserTurn(items)
  )
    return { kind: "done" };
  return null;
}

/**
 * Whether the elapsed clock should advance.
 *
 * `null` means there is nothing to track. Answering is hidden but still runs so
 * the row knows a turn was watched when its completion arrives.
 */
export function turnClockRuns(
  items: readonly TranscriptItem[],
  session?: TurnSessionHint | null,
): boolean | null {
  if (session?.phase === "compacting") return true;
  const signal = tailSignal(items);
  if (signal.kind === "approval") return false;
  if (session?.status === "failed") return false;
  if (signal.kind === "answering") return true;
  if (signal.kind === "tool" || signal.kind === "thinking") return true;
  if (session?.status === "waiting") return false;
  if (session?.status === "running") return true;
  if (
    (session == null || session.status === undefined || session.status === "idle") &&
    hasUserTurn(items)
  )
    return false;
  return null;
}

export function progressBlockId(sessionId: string, turnId: string): string {
  return `gajae-progress:${sessionId}:${turnId}`;
}

/** Silence after which the working row also says when the turn last produced anything. */
export const QUIET_AFTER_MS = 30_000;

export interface ProgressBlock {
  kind: "progress";
  id: string;
  work: TurnWork;
  clock: TurnClock;
  /** When the transcript's tail last changed, streamed text included. */
  activityAt: number;
  /**
   * The newest row is a message sent into the running turn. GJC reads it only when
   * its current step, often a long model call that streams nothing, finishes.
   */
  queuedMessage: boolean;
  approval?: TurnApproval;
}

export interface StoredTurnClock {
  turnId: string;
  clock: TurnClock;
  /** User messages seen, which tells a steer apart from a prompt echo being replaced. */
  userCount: number;
  steered: boolean;
  activity: { signature: string; at: number };
}

/** Changes whenever the tail grows, streams more text, or changes status. */
function activitySignature(items: readonly TranscriptItem[]): string {
  const last = items.at(-1);
  if (!last) return "";
  const detail =
    last.kind === "message" || last.kind === "thought"
      ? last.content.length
      : last.kind === "tool"
        ? `${last.status}:${last.output?.length ?? 0}`
        : "";
  return `${items.length}:${last.id}:${detail}`;
}

/**
 * Progress row for this render, and the clock to keep for the next one.
 *
 * A finished session that was never watched returns neither: the view does not
 * invent a completion row. A streaming answer returns no row but keeps the clock.
 */
export function resolveTurnProgress(
  items: readonly TranscriptItem[],
  session: TurnSessionHint | null | undefined,
  sessionId: string,
  previous: StoredTurnClock | undefined,
  now: number,
): { progress: ProgressBlock | null; stored: StoredTurnClock | undefined } {
  const turnId = latestUserMessageId(items) ?? "";
  const userCount = items.filter((item) => item.kind === "message" && item.role === "user").length;
  // The confirmed row replacing a prompt's local echo changes the id but not the count.
  const sameTurn = previous !== undefined &&
    (previous.turnId === turnId || previous.userCount === userCount);
  // A message sent while the clock runs joins the turn GJC is still working on.
  const steer = previous !== undefined && !sameTurn &&
    userCount > previous.userCount && previous.clock.heldAt === undefined;
  const prior = sameTurn || steer ? previous.clock : undefined;
  const tail = items.at(-1);
  const steered = tail?.kind === "message" && tail.role === "user" &&
    (steer || (sameTurn && previous.steered));
  const signature = activitySignature(items);
  const activity = prior && previous?.activity.signature === signature
    ? previous.activity
    : { signature, at: now };
  const mode = turnClockRuns(items, session);
  const work = currentTurnWork(items, session);
  if (mode === null) return { progress: null, stored: undefined };
  // Done without a clock we started would show a completion row for every old
  // session. Waiting, approval, and error may be the first thing we see, and
  // a stopped clock at zero is honest for those.
  if (mode === false && !prior && (work == null || work.kind === "done"))
    return { progress: null, stored: undefined };

  const clock = stepTurnClock(prior, now, mode);
  const stored: StoredTurnClock = { turnId, clock, userCount, steered, activity };
  if (!work) return { progress: null, stored };
  // A finished turn we never saw running is not a completion row we witnessed.
  // The held clock from an approval or a waiting row we opened mid-way is not one.
  if (work.kind === "done" && !clock.ran)
    return { progress: null, stored: undefined };
  return {
    progress: {
      kind: "progress",
      id: progressBlockId(sessionId, turnId || "session"),
      work,
      clock,
      activityAt: activity.at,
      queuedMessage: steered,
      ...(work.kind === "approval"
        ? { approval: currentTurnApproval(items) }
        : {}),
    },
    stored,
  };
}

export function appendProgressBlock(
  blocks: readonly TranscriptBlock[],
  progress: ProgressBlock | null,
): readonly (TranscriptBlock | ProgressBlock)[] {
  if (!progress) return blocks;
  return [...blocks, progress];
}

/**
 * The progress row to show at the end of the conversation. Plain work (no fixed
 * phrase) belongs to the status line above the composer and never gets a row
 * here; a fixed phrase (compaction, a model retry), a queued message, and the
 * terminal states keep their row.
 */
export function withoutStatusLineWork(progress: ProgressBlock | null): ProgressBlock | null {
  if (!progress || progress.queuedMessage) return progress;
  const { kind, label } = progress.work;
  return (kind === "thinking" || kind === "tool") && label === undefined ? null : progress;
}

/**
 * How close to the content bottom still counts as having arrived, in layout pixels.
 *
 * Fractional scrollTop and a zoomed layout can stop a real landing this far short.
 * The follow latch and the resize settle both read this one value.
 */
export const TRANSCRIPT_BOTTOM_EPSILON_PX = 3;

/**
 * Closed markdown blocks, and the index where the uncommitted tail begins.
 *
 * A blank line commits only outside a fence. A fence commits on its closing
 * marker. Blocks are append-only: an earlier block's text does not change when
 * a later one closes, which is what lets a streaming row parse only the new one.
 */
export function commitMarkdownBlocks(content: string): {
  boundary: number;
  blocks: readonly string[];
} {
  let fence: { marker: string; length: number } | undefined;
  let offset = 0;
  let boundary = 0;
  let blockStart = 0;
  const blocks: string[] = [];
  const commit = (next: number): void => {
    boundary = next;
    blocks.push(content.slice(blockStart, next));
    blockStart = next;
  };
  for (const line of content.split(/(?<=\n)/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/u.exec(line);
    if (marker) {
      if (!fence) fence = { marker: marker[1][0], length: marker[1].length };
      else if (marker[1][0] === fence.marker && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
        if (line.endsWith("\n")) commit(offset + line.length);
      }
    }
    offset += line.length;
    if (!fence && /^\s*\n$/u.test(line)) commit(offset);
  }
  return { boundary, blocks };
}

/** Commit blank-line-delimited Markdown blocks only outside fenced code. */
export function streamingMarkdownParts(content: string): { complete: string; pending: string } {
  const { boundary } = commitMarkdownBlocks(content);
  return { complete: content.slice(0, boundary), pending: content.slice(boundary) };
}

/** Closed blocks inside an already-committed prefix. Joining them reproduces it. */
export function completeMarkdownBlocks(complete: string): readonly string[] {
  return commitMarkdownBlocks(complete).blocks;
}

export interface StreamingMarkdownState {
  content: string;
  boundary: number;
  blocks: readonly string[];
  pending: string;
}

/**
 * Splits a growing streaming reply without rescanning its committed prefix.
 *
 * The previous boundary is always outside a fence and at a line start, so only
 * the appended suffix needs the block scanner. A replaced or shortened stream
 * falls back to a full scan.
 */
export function streamingMarkdownState(
  content: string,
  previous?: StreamingMarkdownState,
): StreamingMarkdownState {
  if (previous?.content === content) return previous;
  let boundary = 0;
  let blocks: string[] = [];
  if (
    previous &&
    content.startsWith(previous.content) &&
    previous.boundary <= content.length
  ) {
    boundary = previous.boundary;
    blocks = [...previous.blocks];
    const appended = commitMarkdownBlocks(content.slice(boundary));
    boundary += appended.boundary;
    blocks.push(...appended.blocks);
  } else {
    const whole = commitMarkdownBlocks(content);
    boundary = whole.boundary;
    blocks = [...whole.blocks];
  }
  return { content, boundary, blocks, pending: content.slice(boundary) };
}

export function parseSkillInvocation(text: string): { name: string; args: string } | undefined {
  const match = /^\/skill:([\p{L}\p{N}][\p{L}\p{N}_.-]*)(?:\s+([\s\S]*))?$/u.exec(text.trim());
  if (!match) return undefined;
  return { name: match[1], args: match[2]?.trim() ?? "" };
}

export interface RecentUserRequest {
  id: string;
  text: string;
  createdAt: string;
}

// A user row is immutable once it lands, so its compact text is derived once even
// while assistant deltas keep replacing the array around it.
const recentRequestCache = new WeakMap<TranscriptItem, RecentUserRequest | null>();

function recentUserRequest(
  item: Extract<TranscriptItem, { kind: "message" }>,
): RecentUserRequest | undefined {
  const cached = recentRequestCache.get(item);
  if (cached !== undefined) return cached ?? undefined;
  const paths = [...item.content.matchAll(/^\s*-\s+"([^"]+)"\s*$/gmu)].map(
    (match) => match[1]!.split("/").at(-1)!,
  );
  const body = item.content
    .replace(
      /<local-(?:attachments|files|images)>[\s\S]*?<\/local-(?:attachments|files|images)>/gu,
      "",
    )
    .replace(
      /Use the read tool on these local (?:paths|files) when their contents are needed\./gu,
      "",
    )
    .replace(
      /The user attached these images\. You MUST inspect every image with the read tool before responding\./gu,
      "",
    )
    .replace(/\s+/gu, " ")
    .trim();
  const text =
    body || (paths.length > 0 ? t`첨부: ${paths.join(", ")}` : t("첨부 요청"));
  const request = text.length > 0 ? { id: item.id, text, createdAt: item.createdAt } : null;
  recentRequestCache.set(item, request);
  return request ?? undefined;
}

/**
 * Compact user-only history for quickly recovering a session's recent intent.
 *
 * Reads backwards and stops once `limit` requests are found. The previous
 * filter/map walked and parsed every user row in the conversation on each
 * streamed chunk, which made the strip's cost grow with the session length.
 */
export function recentUserRequests(
  items: readonly TranscriptItem[],
  limit = 3,
): RecentUserRequest[] {
  const wanted = Math.max(0, limit);
  if (wanted === 0) return [];
  const requests: RecentUserRequest[] = [];
  for (let index = items.length - 1; index >= 0 && requests.length < wanted; index -= 1) {
    const item = items[index];
    if (item.kind !== "message" || item.role !== "user") continue;
    const request = recentUserRequest(item);
    if (request) requests.push(request);
  }
  return requests;
}

/**
 * The selection once the first session list answers. That list can arrive after the user already
 * opened a session it does not hold (one made while GJC was still connecting): the choice stands.
 */
export function selectionAfterFirstList(
  listed: ReadonlyArray<{ id: string; unread: boolean; title?: string }>,
  selected: string | null,
  known: ReadonlyArray<{ id: string }>,
): string | null {
  if (selected !== null && !listed.some((session) => session.id === selected) && known.some((session) => session.id === selected))
    return selected;
  return initialSessionId(listed, selected);
}

export function initialSessionId(
  sessions: ReadonlyArray<{ id: string; unread: boolean; title?: string }>,
  current: string | null,
): string | null {
  const selected = sessions.find((session) => session.id === current);
  const selectedIsEmptyDraft = isDefaultSessionTitle(selected?.title);
  return (
    sessions.find((session) => session.unread)?.id ??
    (!selectedIsEmptyDraft ? selected?.id : undefined) ??
    sessions.find((session) => !isDefaultSessionTitle(session.title))?.id ??
    selected?.id ??
    sessions[0]?.id ??
    null
  );
}

export type TranscriptBlock =
  | { kind: "item"; id: string; item: TranscriptItem }
  | {
      kind: "tools";
      id: string;
      items: Extract<TranscriptItem, { kind: "tool" }>[];
    }
  | { kind: "fold"; id: string; fold: TurnFold; open: boolean };

/**
 * The most tool cards one virtual row may render.
 *
 * Collapsing a run into a single block saved card overhead but made a long run one
 * row: the virtualizer rendered every call inside it, so the number of mounted cards
 * no longer followed the viewport. A bounded chunk keeps the grouping and restores
 * that bound; a run of hundreds of calls becomes several measurable rows.
 */
export const TOOL_GROUP_LIMIT = 20;

/**
 * Consecutive tool calls collapse into blocks of at most TOOL_GROUP_LIMIT so a long
 * bash/read run costs one row per chunk instead of one row per call. Any other item
 * (message, thought, plan, notice) closes the run, which keeps reasoning boundaries
 * visible.
 */
export function groupTranscriptItems(
  items: readonly TranscriptItem[],
): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  for (const item of items) {
    if (item.kind !== "tool") {
      blocks.push({ kind: "item", id: item.id, item });
      continue;
    }
    const last = blocks.at(-1);
    if (last?.kind === "tools" && last.items.length < TOOL_GROUP_LIMIT)
      last.items.push(item);
    else blocks.push({ kind: "tools", id: `tools-${item.id}`, items: [item] });
  }
  return blocks;
}

/** The items a finished turn folds into its one-line work row; `end` is exclusive. */
export interface TurnFold {
  /** The prompt's id. The row is opened and closed by it. */
  id: string;
  start: number;
  end: number;
  /**
   * Minutes from the prompt to the final answer. Live and restored rows carry only
   * a clock label (`13:22`), so this is minute precision, and null when the two
   * times do not parse.
   */
  minutes: number | null;
  /** Failed calls inside the fold, so folding does not hide them. */
  failedCount: number;
  /**
   * Calls inside the fold that were refused. Counted apart from the failures: a refusal is a
   * decision, not a breakage, and the card says "거절함" where the row would say "실패".
   */
  deniedCount: number;
  /** Tokens the folded calls used, summed from the runtime's per-call usage. */
  tokens?: number;
  /** What the priced calls cost, summed when the runtime includes a price. */
  costUsd?: number;
}

function clockMinutes(label: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(label.trim());
  if (!match) return null;
  return (Number(match[1]) % 24) * 60 + Number(match[2]);
}

function minutesBetween(from: string, to: string): number | null {
  const start = clockMinutes(from);
  const end = clockMinutes(to);
  if (start !== null && end !== null) return (end - start + 1440) % 1440;
  const startMs = Date.parse(from);
  const endMs = Date.parse(to);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return Math.max(0, Math.floor((endMs - startMs) / 60_000));
}

function needsAnswer(item: TranscriptItem): boolean {
  return (
    (item.kind === "tool" && item.status === "approval-required") ||
    (item.kind === "question" &&
      item.answerable &&
      (item.status === "pending" || item.status === "rejected"))
  );
}

/** True once the newest turn has ended, whether it finished or failed. */
export function lastTurnSettled(
  items: readonly TranscriptItem[],
  session?: TurnSessionHint | null,
): boolean {
  const kind = currentTurnWork(items, session)?.kind;
  return kind === "done" || kind === "error";
}

/**
 * Where a turn's answer starts: its last assistant message, and the assistant messages that
 * run straight into it. Words with no step between them were one reply, so a table or diagram
 * the model wrote in the earlier message is as much the answer as the last one is. A thought
 * between two of them stays beside them; one before the first of them is work and folds.
 */
function answerRunStart(
  items: readonly TranscriptItem[],
  prompt: number,
  answer: number,
): number {
  let first = answer;
  for (let index = answer - 1; index > prompt; index -= 1) {
    const item = items[index]!;
    if (item.kind === "message" && item.role === "assistant") first = index;
    else if (item.kind !== "thought") break;
  }
  return first;
}

/**
 * Finished turns whose work folds between the prompt and the final answer.
 *
 * A turn is a user message and everything up to the next one, and its final answer
 * is its last assistant message together with the assistant messages that run into
 * it with no step between (`answerRunStart`). What folds is the work before that:
 * tool lines, command, file and subagent cards, thoughts, plans and what the agent
 * said on the way. A fold is one unbroken range, so a card that waits on the person
 * cannot be left out of it: a question or approval still waiting keeps the whole turn
 * open. The newest turn folds only once it has settled, so a turn still running is
 * never folded, and the line that may be its answer arriving never is either. A turn
 * with no answer, a still-streaming answer or nothing before the answer stays open.
 */
export function turnFolds(
  items: readonly TranscriptItem[],
  newestSettled: boolean,
): TurnFold[] {
  const prompts: number[] = [];
  items.forEach((item, index) => {
    if (item.kind === "message" && item.role === "user") prompts.push(index);
  });
  const folds: TurnFold[] = [];
  prompts.forEach((start, at) => {
    const next = prompts[at + 1] ?? items.length;
    if (next === items.length && !newestSettled) return;
    let answer = -1;
    for (let index = next - 1; index > start; index -= 1) {
      const item = items[index]!;
      if (item.kind === "message" && item.role === "assistant") {
        if (!item.streaming) answer = index;
        break;
      }
    }
    if (answer < start + 2) return;
    const answerStart = answerRunStart(items, start, answer);
    if (answerStart < start + 2) return;
    const inner = items.slice(start + 1, answerStart);
    if (inner.some(needsAnswer)) return;
    const used = items.slice(start + 1, answer + 1);
    const tokens = used.reduce((sum, item) => sum + (item.usage?.tokens ?? 0), 0);
    const cost = used.reduce((sum, item) => sum + (item.usage?.costUsd ?? 0), 0);
    folds.push({
      id: items[start]!.id,
      start: start + 1,
      end: answerStart,
      minutes: minutesBetween(items[start]!.createdAt, items[answer]!.createdAt),
      failedCount: inner.filter((item) => item.kind === "tool" && item.status === "failed").length,
      deniedCount: inner.filter((item) => item.kind === "tool" && item.status === "denied").length,
      ...(tokens > 0 ? { tokens } : {}),
      ...(cost > 0 ? { costUsd: cost } : {}),
    });
  });
  return folds;
}

/** The fold an item sits inside, if any. */
export function turnFoldContaining(
  items: readonly TranscriptItem[],
  folds: readonly TurnFold[],
  itemId: string,
): TurnFold | undefined {
  const index = items.findIndex((item) => item.id === itemId);
  return folds.find((fold) => index >= fold.start && index < fold.end);
}

/**
 * Whether folding this turn would collapse the row the reader's viewport sits on.
 *
 * The caller keeps the turn open in that case: folding it would pull the text the
 * reader is looking at out from under them. A run of tool calls is one block keyed
 * by its first call (`tools-<id>`), so both the item's own id and that key count.
 */
export function foldCoversBlock(
  fold: TurnFold,
  blockId: string,
  items: readonly TranscriptItem[],
): boolean {
  for (let index = fold.start; index < fold.end; index += 1) {
    const id = items[index]?.id;
    if (id && (blockId === id || blockId === `tools-${id}`)) return true;
  }
  return false;
}

/** Blocks with each fold as one row, followed by its own blocks while it is open. */
export function foldTranscriptBlocks(
  items: readonly TranscriptItem[],
  folds: readonly TurnFold[],
  open: ReadonlySet<string>,
): TranscriptBlock[] {
  const blocks: TranscriptBlock[] = [];
  let index = 0;
  for (const fold of folds) {
    blocks.push(...groupTranscriptItems(items.slice(index, fold.start)));
    const opened = open.has(fold.id);
    blocks.push({ kind: "fold", id: `fold-${fold.id}`, fold, open: opened });
    if (opened) blocks.push(...groupTranscriptItems(items.slice(fold.start, fold.end)));
    index = fold.end;
  }
  blocks.push(...groupTranscriptItems(items.slice(index)));
  return blocks;
}

export type ToolRunManualState = "auto" | "expanded" | "collapsed";

/**
 * Whether a tool run is shown as the one-line summary.
 *
 * A failed or pending run starts expanded so the problem is visible without a
 * click. Once the user has read it, an explicit collapse is allowed; the summary
 * keeps the failure count so collapsing does not hide what happened.
 */
export function toolRunCollapsed(
  toolViewMode: ToolViewMode,
  needsAttention: boolean,
  manual: ToolRunManualState,
): boolean {
  return (
    toolViewMode === "basic" &&
    (manual === "collapsed" || (manual === "auto" && !needsAttention))
  );
}

export interface ToolRunSummary {
  /** Number of command (bash-like) tool calls in the run. */
  commandCount: number;
  /** Number of distinct files touched by an edit/write tool carrying a diff. */
  fileCount: number;
  added: number;
  removed: number;
  failedCount: number;
  /** Calls that were refused: counted apart from the failures, as the cards name them. */
  deniedCount: number;
  approvalRequiredCount: number;
  /**
   * True when every call in the run finished without failure or denial. A refusal still keeps a
   * run from counting as done, though it is not a failure: the call did not happen, and a refusal
   * a rule made on its own carries a hint (open the settings) that only the open card shows.
   */
  allCompleted: boolean;
}

function toolDiffCounts(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added += 1;
    else if (line.startsWith("-")) removed += 1;
  }
  return { added, removed };
}

/**
 * One-line summary for a collapsed tool-run block, e.g. "명령 3개 실행 · 파일 2개
 * 수정 (+12 −3) · 1개 실패".
 *
 * A run with any failed, refused or approval-required call is reported distinctly so the
 * collapsed summary itself tells the user something needs attention, without
 * requiring the block to expand first. Failures and refusals are counted apart.
 */
export function summarizeToolRun(
  items: readonly Extract<TranscriptItem, { kind: "tool" }>[],
): ToolRunSummary {
  const files = new Set<string>();
  let added = 0;
  let removed = 0;
  let commandCount = 0;
  let failedCount = 0;
  let deniedCount = 0;
  let approvalRequiredCount = 0;
  for (const item of items) {
    if (item.diff && item.targetPath) {
      files.add(item.targetPath);
      const counts = toolDiffCounts(item.diff);
      added += counts.added;
      removed += counts.removed;
    } else {
      commandCount += 1;
    }
    if (item.status === "failed") failedCount += 1;
    if (item.status === "denied") deniedCount += 1;
    if (item.status === "approval-required") approvalRequiredCount += 1;
  }
  return {
    commandCount,
    fileCount: files.size,
    added,
    removed,
    failedCount,
    deniedCount,
    approvalRequiredCount,
    allCompleted: failedCount === 0 && deniedCount === 0 && approvalRequiredCount === 0,
  };
}

/** The tool family a reader row names and draws an icon for. */
export type ReaderToolKind =
  | "bash"
  | "read"
  | "edit"
  | "write"
  | "search"
  | "task"
  | "todo"
  | "other";

function readerToolKind(name: string): ReaderToolKind {
  const key = name.toLowerCase();
  if (key === "bash" || key === "shell") return "bash";
  if (key === "edit") return "edit";
  if (key === "write") return "write";
  if (key === "read") return "read";
  if (
    key === "search" ||
    key === "find" ||
    key === "web_search" ||
    key === "search_tool_bm25"
  )
    return "search";
  if (key === "task" || key === "subagent") return "task";
  if (key === "todo_write") return "todo";
  return "other";
}

/** One reader row's content: what it names, what changed, and the detail it unfolds. */
export interface ReaderToolSummary {
  kind: ReaderToolKind;
  /** The file the call touched, when it touched one. */
  target?: string;
  /** What was read or written of that file, e.g. "줄 12 · 40줄". */
  detail?: string;
  /** A shell command, already compacted for one line. */
  command?: string;
  /** An edit's diff, unfolded in place. */
  diff?: string;
  added: number;
  removed: number;
  /** The result the row unfolds; absent when there is nothing worth showing. */
  output?: string;
  /** Lines the compact result left out above what it shows. */
  omittedLines: number;
}

/**
 * What a reader row shows without opening the full tool card. It shares the
 * card's summarizer, so the compact row and the full card agree on a call's
 * target, command and result.
 */
export function readerToolSummary(tool: ToolActivity): ReaderToolSummary {
  const summary = summarizeTool(tool);
  const counts = tool.diff ? toolDiffCounts(tool.diff) : { added: 0, removed: 0 };
  return {
    kind: readerToolKind(tool.name),
    target: summary.target?.path ?? summary.diffPath ?? tool.targetPath,
    detail: summary.target?.detail,
    command: summary.command,
    diff: tool.diff,
    added: counts.added,
    removed: counts.removed,
    output: summary.output?.text,
    omittedLines: summary.output?.omittedLines ?? 0,
  };
}

/** Plain, searchable text an item carries, or an empty string if it carries none. */
function searchableItemText(item: TranscriptItem): string {
  switch (item.kind) {
    case "message":
      return copyableMessageText(item.content);
    case "thought":
      return item.content;
    case "tool":
      return [item.description, item.command, item.output, item.targetPath]
        .filter((value): value is string => Boolean(value))
        .join("\n");
    case "notice":
      return [item.title, item.content].filter(Boolean).join("\n");
    case "plan":
      return item.entries.map((entry) => entry.content).join("\n");
    case "question":
      return [item.question, item.answerSummary, item.error]
        .filter((value): value is string => Boolean(value))
        .join("\n");
    default:
      return "";
  }
}

/**
 * Item ids matching a case-insensitive, in-conversation find, in transcript order.
 *
 * This is the current conversation's own find (⌘F), distinct from the cross-session
 * global search (⌘K, `productivity.searchTranscripts`): it runs entirely over the
 * items already held in memory, so it works whether or not a global search index is
 * available and matches content the global index may not cover (reasoning, tool
 * command/output).
 */
export function searchTranscriptItems(
  items: readonly TranscriptItem[],
  query: string,
): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return items
    .filter((item) => searchableItemText(item).toLowerCase().includes(needle))
    .map((item) => item.id);
}

/**
 * The session's own last user message, verbatim -- what a run-failure notice's
 * retry button resends.
 *
 * `recentUserRequest` above exists for *display* and already strips local
 * attachment markup for that reason; a retry has to resend the request GJC
 * actually saw, including that markup, so it reads the raw content directly
 * instead.
 */
export function lastUserRequestContent(
  items: readonly TranscriptItem[],
): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "message" && item.role === "user") return item.content;
  }
  return undefined;
}

/**
 * Tool calls currently waiting on an approval decision, in transcript order.
 *
 * The sticky approval banner needs this independent of whichever blocks the
 * virtualizer happens to have mounted: a card the user scrolled away from is still
 * waiting, and the banner is what keeps it reachable.
 */
/** Ask cards that still need an answer, in transcript order. */
export function pendingQuestions(
  items: readonly TranscriptItem[],
): Extract<TranscriptItem, { kind: "question" }>[] {
  return items.filter(
    (item): item is Extract<TranscriptItem, { kind: "question" }> =>
      item.kind === "question" &&
      item.answerable &&
      (item.status === "pending" || item.status === "rejected"),
  );
}

export function pendingToolApprovals(
  items: readonly TranscriptItem[],
): Extract<TranscriptItem, { kind: "tool" }>[] {
  return items.filter(
    (item): item is Extract<TranscriptItem, { kind: "tool" }> =>
      item.kind === "tool" && item.status === "approval-required",
  );
}


/**
 * Which blocks open a new turn, for a wider visual gap between a user's request and
 * the previous turn's response.
 *
 * A block opens a turn when it is a user message. A block right after a non-tool,
 * non-message item (a notice, for instance) is deliberately not marked: only a user
 * request is a turn boundary, so a run of system furniture between two assistant
 * replies does not read as one.
 */
export function turnStartBlockIds(
  blocks: readonly TranscriptBlock[],
): ReadonlySet<string> {
  const starts = new Set<string>();
  for (const block of blocks) {
    if (
      block.kind === "item" &&
      block.item.kind === "message" &&
      block.item.role === "user"
    ) {
      starts.add(block.id);
    }
  }
  return starts;
}

/**
 * Locates the block holding an item so the transcript can scroll to a search hit.
 *
 * Only a window of blocks is mounted, so a hit is usually not in the DOM and cannot be
 * found by id. Its index is what the virtualizer needs to bring it on screen first.
 * Returns -1 when the item is absent.
 */
export function transcriptBlockIndexForItem(
  blocks: readonly TranscriptBlock[],
  itemId: string,
): number {
  return blocks.findIndex((block) =>
    block.kind === "item"
      ? block.item.id === itemId
      : block.kind === "tools" && block.items.some((item) => item.id === itemId),
  );
}

export function isNearTranscriptBottom(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  threshold = 48,
): boolean {
  return scrollHeight - scrollTop - clientHeight < threshold;
}

/**
 * Scroll intent carried between input and the resulting scroll events.
 *
 * Chromium reports negative wheel delta while this transcript moves toward older
 * content and positive delta while it moves toward the latest content. Direction
 * reversal matters immediately: keeping an earlier upward intent until an exact
 * 0-1px landing leaves the follow chip stuck when smooth scrolling or virtual row
 * measurement stops a few pixels short of the mathematical bottom.
 */
export function transcriptScrollIntent(
  scrolledAway: boolean,
  deltaY: number,
): boolean {
  if (deltaY < 0) return true;
  if (deltaY > 0) return false;
  return scrolledAway;
}

/**
 * Whether the transcript should keep pinning itself to the newest content.
 *
 * Distance alone cannot answer this. Rows above the viewport are unmounted, so the
 * scroll height is an estimate and a drag to the end can land a couple hundred
 * pixels short -- that has to read as following, or the view stalls with a blank
 * band under the newest message. But one wheel notch is only ~109px, which lands
 * in that same band, and treating it as following pulled the view straight back
 * down: a small scroll up produced no net movement at all.
 *
 * So intent is the second input. Once the user has scrolled away in this gesture,
 * any distance from the bottom means they are reading and following stops. The
 * slack applies only when they have not, which is exactly the case it exists for.
 * Returning to the bottom re-arms following either way.
 */
export function shouldFollowTranscript(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  scrolledAway: boolean,
  // A full viewport, because the estimation error is the only thing this slack has
  // to cover once intent is accounted for: a measured drag to the end landed 577px
  // short on a real session. A third of a viewport was the old compromise, chosen to
  // stop small scrolls snapping back, which `scrolledAway` now handles directly.
  threshold = clientHeight,
): boolean {
  const remaining = scrollHeight - scrollTop - clientHeight;
  if (scrolledAway) return remaining <= TRANSCRIPT_BOTTOM_EPSILON_PX;
  return remaining < threshold;
}

function sameUserRequest(
  remote: Extract<TranscriptItem, { kind: "message" }>,
  local: Extract<TranscriptItem, { kind: "message" }>,
): boolean {
  if (remote.content === local.content) return true;
  const remoteText = requestText(remote.content);
  const localText = requestText(local.content);
  if (remoteText && localText) return remoteText === localText;
  // An attachment-only request has no prose on either side, so text comparison
  // cannot confirm it. The attached file names are the only content both sides
  // carry, so they stand in for the body.
  const remoteNames = attachedNames(remote.content);
  const localNames =
    attachedNames(local.content) ||
    (local.images ?? []).map((image) => image.name).sort().join("|");
  if (!remoteText && !localText && (remoteNames || localNames))
    return remoteNames === localNames;
  if (local.images?.length) {
    const remoteHasImages =
      /<local-images>/u.test(remote.content) ||
      Boolean(remote.images?.length) ||
      (remote.imageCount ?? 0) > 0;
    return remoteHasImages && (!localText || remoteText === localText);
  }
  return false;
}

/**
 * Names of the files and images a prompt attached, in the order they were attached.
 *
 * The paths live in a block addressed to the agent, and the bubble strips that block
 * so the instructions do not read as the user's own words. That left an attachment
 * invisible: a thumbnail alone does not say a file was sent, and an image the model
 * read by path had nothing to show at all. The renderer lists these names next to the
 * message so the user can see what went with it.
 */
export function attachmentSummaryText(content: string): string[] {
  const blocks = content.matchAll(
    /<local-(?:attachments|files|images)>([\s\S]*?)<\/local-(?:attachments|files|images)>/gu,
  );
  const names: string[] = [];
  for (const block of blocks)
    for (const line of block[1]!.matchAll(/^\s*-\s+"([^"]+)"\s*$/gmu))
      names.push(line[1]!.split("/").at(-1)!);
  return names;
}

/** File names from a prompt's attachment block, order-independent. */
function attachedNames(content: string): string {
  return [...content.matchAll(/^\s*-\s+"([^"]+)"\s*$/gmu)]
    .map((match) => match[1]!.split("/").at(-1)!)
    .sort()
    .join("|");
}

export function copyableMessageText(content: string): string {
  return content
    .replace(
      /<local-(?:attachments|files|images)>[\s\S]*?<\/local-(?:attachments|files|images)>/gu,
      "",
    )
    .replace(
      /Use the read tool on these local (?:paths|files) when their contents are needed\./gu,
      "",
    )
    .replace(
      /The user attached these images\. You MUST inspect every image with the read tool before responding\./gu,
      "",
    )
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

/**
 * The newest answer that has words to copy: the one message whose copy button stays on view.
 * Every older message shows its own only while the pointer or the keyboard is on it, so a long
 * conversation does not grow a column of icons down its side. The person's own messages never
 * count, and neither does an answer with nothing in it to copy (nothing draws a button under it).
 */
export function newestReplyId(items: readonly TranscriptItem[]): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (item.kind === "message" && item.role === "assistant" && copyableMessageText(item.content) !== "")
      return item.id;
  }
  return undefined;
}

function requestText(content: string): string {
  return copyableMessageText(content).replace(/\s+/gu, " ").trim();
}

// A user bubble the app rendered itself, before GJC confirmed the request. The
// controller echoes prompts and steers as `local-prompt-`, and such a row has to
// survive a transcript sync until a matching remote message arrives, or a
// just-sent message disappears mid-turn.
function isLocalEcho(id: string): boolean {
  return id.startsWith("local-prompt-");
}

function isRendererEcho(id: string): boolean {
  return id.startsWith("local-prompt-renderer-");
}

// A row omp streams under `<session>:live:<messageId>`. The session file names the
// same prompt by its entry id, so the two ids never match even though the row is one.
function isLiveEcho(id: string): boolean {
  return id.includes(":live:");
}

export function cacheTranscript(
  transcripts: Record<string, TranscriptItem[]>,
  sessionId: string,
  items: TranscriptItem[],
  maximum = MAX_CACHED_TRANSCRIPTS,
): Record<string, TranscriptItem[]> {
  const previous = transcripts[sessionId];
  if (previous) {
    // A full sync rebuilds every row from the persisted transcript, which never
    // stores the inline image bytes. Carry them from the row this window already
    // shows with the same id, or a refresh would blank every thumbnail.
    const earlierMessages = new Map(
      previous
        .filter(
          (item): item is Extract<TranscriptItem, { kind: "message" }> =>
            item.kind === "message" && item.role === "user",
        )
        .map((item) => [item.id, item]),
    );
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item.kind !== "message" || item.role !== "user" || item.images?.length)
        continue;
      const earlier = earlierMessages.get(item.id);
      const carried = earlier ? withLocalImages(item, earlier) : item;
      if (carried === item) continue;
      items = items.slice();
      items[index] = carried;
    }
    const optimistic = previous.filter(
      (item): item is Extract<TranscriptItem, { kind: "message" }> =>
        item.kind === "message" && isLocalEcho(item.id),
    );
    // Each remote user message confirms at most one echo. Matching by text alone
    // let a single remote row confirm nothing when it was already on screen
    // before the echo -- the old "must be a newly seen id" rule -- which left the
    // echo pinned forever and rendered the request twice. Consuming candidates
    // instead keeps two identical requests independent while guaranteeing every
    // confirmed echo is dropped.
    const consumed = new Set<number>();
    for (const local of optimistic) {
      // Incremental merges already carry the pending echo. Preserving it again
      // doubles it on every tool append (1 -> 2 -> 4 -> ...), growing the list
      // and burying actual progress below repeated user bubbles.
      if (items.some((item) => item.id === local.id)) continue;
      // A repeated request has to keep its position in the sequence. Matching
      // the first row with the same text consumed an older historical request
      // and left the new row without its images. Count the identical user rows
      // before this echo, then confirm the echo against the same occurrence in
      // the persisted transcript.
      const localIndex = previous.indexOf(local);
      let occurrence = 0;
      for (let index = 0; index < localIndex; index += 1) {
        const earlier = previous[index];
        if (
          earlier?.kind === "message" &&
          earlier.role === "user" &&
          sameUserRequest(earlier, local)
        )
          occurrence += 1;
      }
      // The renderer shows a request before the controller has echoed it. The
      // controller's own echo (still local) confirms that renderer row too;
      // excluding it left both bubbles on screen as if the prompt went twice.
      const confirmsLocal = (id: string): boolean =>
        !isLocalEcho(id) ||
        (isRendererEcho(local.id) && !isRendererEcho(id));
      const candidates = items.flatMap((item, index) =>
        item.kind === "message" &&
        item.role === "user" &&
        confirmsLocal(item.id) &&
        sameUserRequest(item, local)
          ? [index]
          : [],
      );
      // A rescan can republish fewer rows than the window shows (the confirming
      // row was already on screen); in that case the echo retires against the
      // newest available occurrence instead of staying pinned forever.
      let match = candidates[occurrence] ?? candidates.at(-1) ?? -1;
      if (match >= 0 && consumed.has(match))
        match = [...candidates].reverse().find((index) => !consumed.has(index)) ?? -1;
      if (match < 0) {
        items = [...items, local];
        continue;
      }
      consumed.add(match);
      // The persisted row is the only one left, and it arrives without the
      // images this window rendered. Confirm the echo by retiring it, but keep
      // what it displayed on the row that replaces it. Consuming matches one by
      // one also keeps two identical requests from sharing one request's images.
      items = items.slice();
      items[match] = withLocalImages(items[match], local);
    }
  }
  if (previous && previous !== items) {
    // Appending a row leaves every earlier row reference-identical. Walking that
    // prefix without serialising each one keeps the cost of a streamed chunk
    // proportional to the new row, not to the whole conversation. A full sync can
    // rebuild rows as new objects; each content-equal row independently keeps its
    // previous identity so one changed row does not invalidate every memoised row.
    const shared = Math.min(previous.length, items.length);
    let prefixSame = true;
    let reused: TranscriptItem[] | undefined;
    for (let index = 0; index < shared; index += 1) {
      const current = previous[index];
      const item = items[index];
      const same = current === item;
      const equivalent = same || (current !== undefined && transcriptItemEqual(current, item));
      if (!equivalent) prefixSame = false;
      if (reused) {
        reused.push(equivalent ? current : item);
      } else if (equivalent && !same) {
        reused = items.slice(0, index);
        reused.push(current);
      }
    }
    if (prefixSame) {
      if (previous.length === items.length) items = previous;
      // Only a longer list is an append; a shorter one dropped rows and must not
      // resurrect them from the previous array.
      else if (items.length > previous.length)
        items = [...previous, ...items.slice(shared)];
      else if (reused) {
        reused.push(...items.slice(shared));
        items = reused;
      }
    } else if (reused) {
      reused.push(...items.slice(shared));
      items = reused;
    }
  }
  const keys = Object.keys(transcripts);
  if (
    transcripts[sessionId] === items &&
    keys.at(-1) === sessionId &&
    keys.length <= maximum
  )
    return transcripts;

  const cached = { ...transcripts };
  delete cached[sessionId];
  cached[sessionId] = items;
  while (Object.keys(cached).length > maximum) {
    const oldest = Object.keys(cached)[0];
    if (oldest === undefined) break;
    delete cached[oldest];
  }
  return cached;
}

/**
 * Install a safety-net read.
 *
 * Equal rows keep the state object the view already rendered. A remote poll that
 * has no revision used to replace that object every few seconds and redraw the
 * conversation even though nothing in it had changed.
 */
export function applyTranscriptRead(
  transcripts: Record<string, TranscriptItem[]>,
  sessionId: string,
  items: TranscriptItem[],
): Record<string, TranscriptItem[]> {
  const previous = transcripts[sessionId];
  const keys = Object.keys(transcripts);
  // Equal rows keep the rendered state. Recency still has to move when this
  // session is not the newest cache entry, or the cap would evict the one on screen.
  if (
    previous &&
    transcriptItemsEqual(previous, items) &&
    keys.at(-1) === sessionId &&
    keys.length <= MAX_CACHED_TRANSCRIPTS
  )
    return transcripts;
  return cacheTranscript(transcripts, sessionId, items);
}

/**
 * Install a safety-net patch.
 *
 * An empty patch keeps the rendered state. Each changed row replaces the one
 * with the same id, and a new id is appended.
 */
export function applyTranscriptPatch(
  transcripts: Record<string, TranscriptItem[]>,
  sessionId: string,
  patch: readonly TranscriptItem[],
): Record<string, TranscriptItem[]> {
  const previous = transcripts[sessionId];
  if (patch.length === 0) {
    if (!previous) return transcripts;
    const keys = Object.keys(transcripts);
    if (keys.at(-1) === sessionId && keys.length <= MAX_CACHED_TRANSCRIPTS)
      return transcripts;
    return cacheTranscript(transcripts, sessionId, previous);
  }
  let items = previous ?? [];
  for (const item of patch) items = mergeTranscriptItem(items, item);
  return cacheTranscript(transcripts, sessionId, items);
}

/**
 * Merge a single published item into a session's history.
 *
 * A transcript rescan republishes a row once its status or output changes, so an
 * id that is already present is replaced rather than appended -- appending it
 * again showed the same tool call twice.
 */
export function mergeTranscriptItem(
  items: readonly TranscriptItem[],
  item: TranscriptItem,
): TranscriptItem[] {
  const index = items.findIndex((existing) => existing.id === item.id);
  if (index >= 0) {
    if (supersedesRunningTool(items[index], item)) return items.slice();
    return items.map((existing, at) => (at === index ? item : existing));
  }
  if (item.kind === "message" && item.role === "user" &&
    !item.id.startsWith("gjc-message-") && !item.id.startsWith("local-prompt-renderer-")) {
    const pending = items.findIndex((existing) => existing.kind === "message" &&
      existing.role === "user" && existing.id.startsWith("local-prompt-renderer-") &&
      sameUserRequest(existing, item));
    if (pending >= 0)
      return items.map((existing, at) => at === pending ? withLocalImages(item, existing) : existing);
  }
  // The window draws its own bubble before sending. If omp's live echo of that same
  // prompt got on screen first (a page read and the RPC stream racing), appending the
  // bubble put the request there twice until the next sync, and the recent-request
  // strip listed it twice in the meantime.
  if (isRendererEcho(item.id) && item.kind === "message" && item.role === "user" &&
    items.some((existing) => existing.kind === "message" && existing.role === "user" &&
      isLiveEcho(existing.id) && sameUserRequest(existing, item)))
    return items.slice();
  // GJC can replay a user_message_chunk for a prompt this window already echoed.
  // The local bubble is the same request, so appending the replay put the prompt on
  // screen twice until the next full transcript read (or a window reload) removed it.
  if (isDuplicateLiveUserEcho(items, item)) return items.slice();
  // Every row this window shows before GJC persists it carries a local id, and
  // the persisted rebuild of that same row carries a different one. An id-only
  // match treated the rebuild as a brand new row and appended it, so a request,
  // a reply, or a cancellation notice rendered twice.
  const superseded = supersededLocalIndex(items, item);
  if (superseded >= 0)
    return items.map((existing, at) =>
      at === superseded ? withLocalImages(item, existing) : existing,
    );
  return [...items, item];
}

/**
 * True when a rebuilt tool row would undo a live one without knowing any better.
 *
 * The live connection reports a tool call the moment it starts and again when it ends. A
 * transcript rescan rebuilds the same row from the persisted file, and the broker writes no
 * status on a tool block at all -- verified against a live session: 55 blocks, none with
 * one. So a call still in flight comes back carrying only the fact that no result was
 * recorded, which the rebuild reports as a settled state. Applying that put a tool card
 * into a finished state while the tool was still working.
 *
 * A rebuild carrying a real outcome -- output, a failure -- is newer than the live report
 * and still replaces it.
 */
function supersedesRunningTool(
  existing: TranscriptItem,
  incoming: TranscriptItem,
): boolean {
  if (existing.kind !== "tool" || incoming.kind !== "tool") return false;
  if (existing.status !== "running" && existing.status !== "pending")
    return false;
  // The state the rebuild invents for a call whose outcome is absent from the file.
  // Anything else, including completed with output or failed, is real news.
  return incoming.status === "cancelled" && !incoming.output;
}

/**
 * Carries a replaced row's inline images onto its persisted rebuild.
 *
 * Only this window ever holds the image bytes: the app reads the file and echoes the
 * bubble with inline base64, while the persisted transcript stores the path inside the
 * prompt text and nothing else. So the rebuild always arrives without images, and
 * replacing the row wholesale erased the thumbnail the user had just seen.
 */
function withLocalImages(
  item: TranscriptItem,
  replaced: TranscriptItem,
): TranscriptItem {
  if (item.kind !== "message" || replaced.kind !== "message") return item;
  if (item.images?.length || !replaced.images?.length) return item;
  return { ...item, images: replaced.images };
}

// Local ids and the persisted ids that replace them. The renderer draws whatever
// the transcript holds, so a rebuilt row must retire the local copy of itself
// rather than sit next to it. `gjc-message-` is what the controller names a
// streamed reply, so it is the prefix a persisted rebuild has to match: an entry
// for an id nothing writes leaves the streamed copy behind and the reply draws
// twice.
const LOCAL_MESSAGE_PREFIXES = ["gjc-message-", "local-prompt-"];
const LOCAL_NOTICE_PREFIXES = ["gjc-cancelled-"];

function hasLocalPrefix(id: string, prefixes: readonly string[]): boolean {
  return prefixes.some((prefix) => id.startsWith(prefix));
}

function isDuplicateLiveUserEcho(
  items: readonly TranscriptItem[],
  item: TranscriptItem,
): boolean {
  if (
    item.kind !== "message" ||
    item.role !== "user" ||
    !item.id.startsWith("gjc-message-")
  )
    return false;
  const body = requestText(item.content);
  if (!body) return false;
  return items.some(
    (existing) =>
      existing.kind === "message" &&
      existing.role === "user" &&
      isLocalEcho(existing.id) &&
      requestText(existing.content) === body,
  );
}

/** Index of the locally rendered row that `item` is the persisted rebuild of. */
function supersededLocalIndex(
  items: readonly TranscriptItem[],
  item: TranscriptItem,
): number {
  // A prompt or reply the window showed under its own id -- GJC's local echo, omp's
  // live `<session>:live:<messageId>` -- becomes the persisted row under another id.
  // Matching only `shared-message-` left omp's live prompt standing beside the file's
  // row until a rescan replaced the whole tail, so the request showed twice meanwhile.
  if (
    item.kind === "message" &&
    !isLocalEcho(item.id) &&
    !isRendererEcho(item.id) &&
    !isLiveEcho(item.id) &&
    !item.id.startsWith("gjc-message-")
  ) {
    const body = requestText(item.content);
    if (!body) return -1;
    return items.findIndex(
      (existing) =>
        existing.kind === "message" &&
        existing.role === item.role &&
        (hasLocalPrefix(existing.id, LOCAL_MESSAGE_PREFIXES) || isLiveEcho(existing.id)) &&
        requestText(existing.content) === body,
    );
  }
  // A cancelled turn is announced locally the moment the user aborts, and the
  // persisted transcript reports the same stop as its own notice row.
  if (item.kind === "notice" && item.id.startsWith("shared-cancelled-")) {
    return items.findIndex(
      (existing) =>
        existing.kind === "notice" &&
        hasLocalPrefix(existing.id, LOCAL_NOTICE_PREFIXES) &&
        existing.title === item.title,
    );
  }
  return -1;
}

export function updateTranscriptItem(
  transcripts: Record<string, TranscriptItem[]>,
  sessionId: string,
  itemId: string,
  update: (item: TranscriptItem) => TranscriptItem,
): Record<string, TranscriptItem[]> {
  const items = transcripts[sessionId];
  if (!items) return transcripts;

  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (items[index].id !== itemId) continue;

    const updatedItem = update(items[index]);
    if (updatedItem === items[index]) return transcripts;

    const updatedItems = items.slice();
    updatedItems[index] = updatedItem;
    return { ...transcripts, [sessionId]: updatedItems };
  }

  return transcripts;
}

/**
 * Merges a discovery refresh into the rows already on screen.
 *
 * Local runtime state (phase, model, usage) is authoritative while a session is
 * open, so a refresh adds newly discovered sessions and drops closed ones without
 * overwriting what this window tracks. `status` is the exception: discovery now
 * derives it from the session's transcript, which is the only account of work this
 * window is not driving. Keeping the on-screen value there pinned a row to the
 * state it happened to be listed in, so an agent working in another process stayed
 * on 완료 for its whole run.
 */
/** Whether a discovered row's run revision may drive run-state observation. */
export function discoveryRevisionIsFresh(
  knownRevision: number | undefined,
  discoveredRevision: number | undefined,
): boolean {
  return (discoveredRevision ?? 0) >= (knownRevision ?? 0);
}

export function mergeDiscoveredSessions<
  T extends {
    id: string;
    unread: boolean;
    status?: string;
    runRevision?: number;
    updatedAtMs?: number;
  },
>(
  current: readonly T[],
  discovered: readonly T[],
  protectedId?: string | null,
  listedSince?: number,
): T[] {
  const known = new Map(current.map((session) => [session.id, session]));
  const discoveredIds = new Set(discovered.map((session) => session.id));
  // A session being created locally is not discoverable yet, so it survives a
  // refresh. The focused session is kept too: a refresh that momentarily misses
  // it would otherwise drop the open conversation and move focus elsewhere.
  // Anything else discovery stopped reporting is gone and must leave the list
  // instead of lingering as a dead row.
  // A row that appeared after the listing began (a session.created event during a
  // slow first discovery) is not missing from it: the listing predates the row.
  const retained = current.filter(
    (session) =>
      !discoveredIds.has(session.id) &&
      (session.status === "starting" ||
        session.status === "failed" ||
        session.id === protectedId ||
        (listedSince !== undefined &&
          session.updatedAtMs !== undefined &&
          session.updatedAtMs >= listedSince)),
  );
  const merged = discovered.map((session) => {
    const existing = known.get(session.id);
    if (!existing) return session;
    const currentRevision = existing.runRevision ?? 0;
    const discoveredRevision = session.runRevision ?? 0;
    return {
      ...session,
      ...existing,
      status:
        currentRevision > discoveredRevision
          ? existing.status
          : session.status,
      ...(existing.runRevision !== undefined || session.runRevision !== undefined
        ? { runRevision: Math.max(currentRevision, discoveredRevision) }
        : {}),
    };
  });
  // Discovery order is activity-ranked and churns between refreshes. Rows already
  // on screen keep their position so the list does not reshuffle under the
  // pointer, while newly discovered sessions arrive at the top.
  const order = new Map(current.map((session, index) => [session.id, index]));
  const seen = merged.filter((session) => order.has(session.id));
  const fresh = merged.filter((session) => !order.has(session.id));
  seen.sort(
    (left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0),
  );
  return [...retained, ...seen, ...fresh];
}
