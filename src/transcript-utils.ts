import type { SessionStatus, ToolActivity, ToolViewMode, TranscriptItem } from "./backend/types";
import { approveChoice, rejectChoice } from "./app/approval-choice";
import { t } from "./i18n";
import { attachmentDisplayName } from "../shared/attachment-text";
import { isDelegationWake } from "../shared/delegation";
import { isDefaultSessionTitle } from "../shared/session-title";
import { summarizeTool } from "./app/tool-summary";
import {
  transcriptDelivery,
  transcriptItemEqual,
  transcriptItemsEqual,
} from "../shared/transcript-item-equal.js";

export { transcriptDelivery, transcriptItemEqual, transcriptItemsEqual };


export const MAX_CACHED_TRANSCRIPTS = 3;
export const TRANSCRIPT_CACHE_BUDGET_BYTES = 16 * 1024 * 1024;

export type TurnActivityKind =
  | "thinking"
  | "tool"
  | "waiting"
  | "approval"
  | "done"
  | "error";

export interface TurnWork {
  kind: TurnActivityKind;
  label?: string;
}

export interface TurnSessionHint {
  status?: SessionStatus;
  phase?: string;
  retrying?: boolean;
}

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


export const GAJAE_PROGRESS_ROW_HEIGHT = 44;

export const TRANSCRIPT_ROW_ESTIMATE = 140;

export function transcriptRowEstimate(
  kind: "item" | "tools" | "progress",
): number {
  return kind === "progress" ? GAJAE_PROGRESS_ROW_HEIGHT : TRANSCRIPT_ROW_ESTIMATE;
}

export interface TurnClock {
  zeroAt: number;
  pausedMs: number;
  heldAt?: number;
  ran: boolean;
}

export function elapsedTurnMs(
  clock: Pick<TurnClock, "zeroAt" | "pausedMs" | "heldAt">,
  now: number,
): number {
  const end = clock.heldAt ?? now;
  return Math.max(0, end - clock.zeroAt - clock.pausedMs);
}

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

export const QUIET_AFTER_MS = 30_000;

export interface ProgressBlock {
  kind: "progress";
  id: string;
  work: TurnWork;
  clock: TurnClock;
  activityAt: number;
  queuedMessage: boolean;
  approval?: TurnApproval;
}

export interface StoredTurnClock {
  turnId: string;
  clock: TurnClock;
  userCount: number;
  steered: boolean;
  activity: { signature: string; at: number };
}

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

export function resolveTurnProgress(
  items: readonly TranscriptItem[],
  session: TurnSessionHint | null | undefined,
  sessionId: string,
  previous: StoredTurnClock | undefined,
  now: number,
): { progress: ProgressBlock | null; stored: StoredTurnClock | undefined } {
  const turnId = latestUserMessageId(items) ?? "";
  const userCount = items.filter((item) => item.kind === "message" && item.role === "user").length;
  const sameTurn = previous !== undefined &&
    (previous.turnId === turnId || previous.userCount === userCount);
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
  if (mode === false && !prior && (work == null || work.kind === "done"))
    return { progress: null, stored: undefined };

  const clock = stepTurnClock(prior, now, mode);
  const stored: StoredTurnClock = { turnId, clock, userCount, steered, activity };
  if (!work) return { progress: null, stored };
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

export function withoutStatusLineWork(progress: ProgressBlock | null): ProgressBlock | null {
  if (!progress || progress.queuedMessage) return progress;
  const { kind, label } = progress.work;
  return (kind === "thinking" || kind === "tool") && label === undefined ? null : progress;
}

export const TRANSCRIPT_BOTTOM_EPSILON_PX = 3;

interface MarkdownFenceState {
  marker: string;
  length: number;
}

interface MarkdownScanCursor {
  scanned: number;
  fence: MarkdownFenceState | undefined;
}

const markdownScanCursor = new WeakMap<
  StreamingMarkdownState,
  MarkdownScanCursor
>();

function scanMarkdownBlocks(
  content: string,
  startOffset: number,
  initialBoundary: number,
  initialFence: MarkdownFenceState | undefined,
): {
  boundary: number;
  blocks: string[];
  scanned: number;
  fence: MarkdownFenceState | undefined;
} {
  let fence = initialFence;
  let offset = startOffset;
  let boundary = initialBoundary;
  let blockStart = initialBoundary;
  const blocks: string[] = [];
  const commit = (next: number): void => {
    boundary = next;
    blocks.push(content.slice(blockStart, next));
    blockStart = next;
  };
  while (offset < content.length) {
    const newline = content.indexOf("\n", offset);
    if (newline === -1) break;
    const lineEnd = newline + 1;
    const line = content.slice(offset, lineEnd);
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)/u.exec(line);
    if (marker) {
      if (!fence) fence = { marker: marker[1][0], length: marker[1].length };
      else if (
        marker[1][0] === fence.marker &&
        marker[1].length >= fence.length &&
        !marker[2].trim()
      ) {
        fence = undefined;
        commit(lineEnd);
      }
    }
    offset = lineEnd;
    if (!fence && /^\s*\n$/u.test(line)) commit(offset);
  }
  return { boundary, blocks, scanned: offset, fence };
}

export function commitMarkdownBlocks(content: string): {
  boundary: number;
  blocks: readonly string[];
} {
  const { boundary, blocks } = scanMarkdownBlocks(content, 0, 0, undefined);
  return { boundary, blocks };
}

export function streamingMarkdownParts(content: string): { complete: string; pending: string } {
  const { boundary } = commitMarkdownBlocks(content);
  return { complete: content.slice(0, boundary), pending: content.slice(boundary) };
}

export function completeMarkdownBlocks(complete: string): readonly string[] {
  return commitMarkdownBlocks(complete).blocks;
}

export interface StreamingMarkdownState {
  content: string;
  boundary: number;
  blocks: readonly string[];
  pending: string;
}

export function streamingMarkdownState(
  content: string,
  previous?: StreamingMarkdownState,
): StreamingMarkdownState {
  if (previous?.content === content) return previous;
  let boundary = 0;
  let blocks: readonly string[] = [];
  let cursor: MarkdownScanCursor;
  if (
    previous &&
    content.length >= previous.content.length &&
    content.startsWith(previous.content) &&
    previous.boundary <= content.length
  ) {
    const previousCursor = markdownScanCursor.get(previous);
    const startOffset =
      previousCursor && previousCursor.scanned >= previous.boundary
        ? previousCursor.scanned
        : previous.boundary;
    const initialFence =
      previousCursor && previousCursor.scanned >= previous.boundary
        ? previousCursor.fence
        : undefined;
    const scanned = scanMarkdownBlocks(
      content,
      startOffset,
      previous.boundary,
      initialFence,
    );
    boundary = scanned.boundary;
    blocks =
      scanned.blocks.length > 0
        ? [...previous.blocks, ...scanned.blocks]
        : previous.blocks;
    cursor = { scanned: scanned.scanned, fence: scanned.fence };
  } else {
    const whole = scanMarkdownBlocks(content, 0, 0, undefined);
    boundary = whole.boundary;
    blocks = whole.blocks;
    cursor = { scanned: whole.scanned, fence: whole.fence };
  }
  const next: StreamingMarkdownState = {
    content,
    boundary,
    blocks,
    pending: content.slice(boundary),
  };
  markdownScanCursor.set(next, cursor);
  return next;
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

const recentRequestCache = new WeakMap<TranscriptItem, RecentUserRequest | null>();

function recentUserRequest(
  item: Extract<TranscriptItem, { kind: "message" }>,
): RecentUserRequest | undefined {
  const cached = recentRequestCache.get(item);
  if (cached !== undefined) return cached ?? undefined;
  const paths = [...item.content.matchAll(/^\s*-\s+"([^"]+)"\s*$/gmu)].map(
    (match) => attachmentDisplayName(match[1]!),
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

export const TOOL_GROUP_LIMIT = 20;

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

export interface TurnFold {
  id: string;
  start: number;
  end: number;
  minutes: number | null;
  failedCount: number;
  deniedCount: number;
  tokens?: number;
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

export function lastTurnSettled(
  items: readonly TranscriptItem[],
  session?: TurnSessionHint | null,
): boolean {
  const kind = currentTurnWork(items, session)?.kind;
  return kind === "done" || kind === "error";
}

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

export function turnFoldContaining(
  items: readonly TranscriptItem[],
  folds: readonly TurnFold[],
  itemId: string,
): TurnFold | undefined {
  const index = items.findIndex((item) => item.id === itemId);
  return folds.find((fold) => index >= fold.start && index < fold.end);
}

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
  commandCount: number;
  fileCount: number;
  added: number;
  removed: number;
  failedCount: number;
  deniedCount: number;
  approvalRequiredCount: number;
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

export interface ReaderToolSummary {
  kind: ReaderToolKind;
  target?: string;
  detail?: string;
  command?: string;
  diff?: string;
  added: number;
  removed: number;
  output?: string;
  omittedLines: number;
}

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

export function searchTranscriptItems(
  items: readonly TranscriptItem[],
  query: string,
): string[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return items
    .filter((item) => !isDelegationWake(item) && searchableItemText(item).toLowerCase().includes(needle))
    .map((item) => item.id);
}

export function lastUserRequestContent(
  items: readonly TranscriptItem[],
): string | undefined {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item.kind === "message" && item.role === "user") return item.content;
  }
  return undefined;
}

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

export function transcriptScrollIntent(
  scrolledAway: boolean,
  deltaY: number,
): boolean {
  if (deltaY < 0) return true;
  if (deltaY > 0) return false;
  return scrolledAway;
}

export function shouldFollowTranscript(
  scrollHeight: number,
  scrollTop: number,
  clientHeight: number,
  scrolledAway: boolean,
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

export function attachmentSummaryText(content: string): string[] {
  const blocks = content.matchAll(
    /<local-(?:attachments|files|images)>([\s\S]*?)<\/local-(?:attachments|files|images)>/gu,
  );
  const names: string[] = [];
  for (const block of blocks)
    for (const line of block[1]!.matchAll(/^\s*-\s+"([^"]+)"\s*$/gmu))
      names.push(attachmentDisplayName(line[1]!));
  return names;
}

function attachedNames(content: string): string {
  return [...content.matchAll(/^\s*-\s+"([^"]+)"\s*$/gmu)]
    .map((match) => attachmentDisplayName(match[1]!))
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

function isLocalEcho(id: string): boolean {
  return id.startsWith("local-prompt-");
}

function isRendererEcho(id: string): boolean {
  return id.startsWith("local-prompt-renderer-");
}

function isLiveEcho(id: string): boolean {
  return id.includes(":live:");
}

const itemByteEstimates = new WeakMap<TranscriptItem, number>();
const transcriptByteEstimates = new WeakMap<readonly TranscriptItem[], number>();

function estimatedValueBytes(value: unknown, depth: number): number {
  if (typeof value === "string") return 16 + value.length * 2;
  if (typeof value !== "object" || value === null) return 8;
  if (depth > 4) return 16;
  let total = 32;
  if (Array.isArray(value)) {
    for (const entry of value) total += 8 + estimatedValueBytes(entry, depth + 1);
    return total;
  }
  for (const entry of Object.values(value)) total += 16 + estimatedValueBytes(entry, depth + 1);
  return total;
}

function estimatedItemBytes(item: TranscriptItem): number {
  const cached = itemByteEstimates.get(item);
  if (cached !== undefined) return cached;
  const bytes = estimatedValueBytes(item, 0);
  itemByteEstimates.set(item, bytes);
  return bytes;
}

export function estimateTranscriptBytes(items: readonly TranscriptItem[]): number {
  const cached = transcriptByteEstimates.get(items);
  if (cached !== undefined) return cached;
  let bytes = 0;
  for (const item of items) bytes += estimatedItemBytes(item);
  transcriptByteEstimates.set(items, bytes);
  return bytes;
}

function evictOverBudget(
  cached: Record<string, TranscriptItem[]>,
  kept: string,
  budgetBytes: number,
): void {
  const keys = Object.keys(cached);
  const sizes = keys.map((key) => estimateTranscriptBytes(cached[key]!));
  let total = sizes.reduce((sum, size) => sum + size, 0);
  for (let index = 0; index < keys.length && total > budgetBytes; index += 1) {
    const key = keys[index]!;
    if (key === kept) continue;
    delete cached[key];
    total -= sizes[index]!;
  }
}

export function cacheTranscript(
  transcripts: Record<string, TranscriptItem[]>,
  sessionId: string,
  items: TranscriptItem[],
  maximum = MAX_CACHED_TRANSCRIPTS,
  budgetBytes = TRANSCRIPT_CACHE_BUDGET_BYTES,
): Record<string, TranscriptItem[]> {
  const previous = transcripts[sessionId];
  const previousMeta = previous && previous !== items ? metaFor(previous) : undefined;
  if (previous && previous !== items && previousMeta) {
    if (previousMeta.hasUserImages) {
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
    }
    if (previousMeta.hasLocalEchoes) {
      const optimistic = previous.filter(
        (item): item is Extract<TranscriptItem, { kind: "message" }> =>
          item.kind === "message" && isLocalEcho(item.id),
      );
      const consumed = new Set<number>();
      for (const local of optimistic) {
        if (items.some((item) => item.id === local.id)) continue;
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
        let match = candidates[occurrence] ?? candidates.at(-1) ?? -1;
        if (match >= 0 && consumed.has(match))
          match = [...candidates].reverse().find((index) => !consumed.has(index)) ?? -1;
        if (match < 0) {
          items = [...items, local];
          continue;
        }
        consumed.add(match);
        items = items.slice();
        items[match] = withLocalImages(items[match], local);
      }
    }
  }
  if (
    previous &&
    previous !== items &&
    !transcriptArrayExtendsPrefix(items, previous)
  ) {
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
  if (previous && previous !== items) {
    const itemsMeta = metaFor(items);
    setMeta(
      items,
      previousMeta
        ? {
            hasEchoCandidates: previousMeta.hasEchoCandidates || itemsMeta.hasEchoCandidates,
            hasLocalEchoes: previousMeta.hasLocalEchoes || itemsMeta.hasLocalEchoes,
            hasUserImages: previousMeta.hasUserImages || itemsMeta.hasUserImages,
          }
        : itemsMeta,
    );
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
  if (previous === undefined) evictOverBudget(cached, sessionId, budgetBytes);
  return cached;
}

export function applyTranscriptRead(
  transcripts: Record<string, TranscriptItem[]>,
  sessionId: string,
  items: TranscriptItem[],
): Record<string, TranscriptItem[]> {
  const previous = transcripts[sessionId];
  const keys = Object.keys(transcripts);
  if (
    previous &&
    transcriptItemsEqual(previous, items) &&
    keys.at(-1) === sessionId &&
    keys.length <= MAX_CACHED_TRANSCRIPTS
  )
    return transcripts;
  return cacheTranscript(transcripts, sessionId, items);
}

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
  return cacheTranscript(transcripts, sessionId, mergeTranscriptItems(previous ?? [], patch));
}

type ChatItem = Extract<TranscriptItem, { kind: "message" }>;

const RENDERER_ECHO_PREFIX = "local-prompt-renderer-";
const LIVE_MESSAGE_PREFIX = "gjc-message-";
const requestTextCache = new WeakMap<ChatItem, string>();

function cachedRequestText(item: ChatItem): string {
  const cached = requestTextCache.get(item);
  if (cached !== undefined) return cached;
  const text = requestText(item.content);
  requestTextCache.set(item, text);
  return text;
}

function isUserMessage(item: TranscriptItem): item is ChatItem {
  return item.kind === "message" && item.role === "user";
}

interface TranscriptArrayMeta {
  hasEchoCandidates: boolean;
  hasLocalEchoes: boolean;
  hasUserImages: boolean;
}

interface TranscriptShapeLineage {
  root: symbol;
  rev: number;
}

const transcriptArrayMeta = new WeakMap<readonly TranscriptItem[], TranscriptArrayMeta>();
const transcriptShapeLineage = new WeakMap<
  readonly TranscriptItem[],
  TranscriptShapeLineage
>();
const transcriptPrefixDerivedFrom = new WeakMap<
  readonly TranscriptItem[],
  WeakRef<readonly TranscriptItem[]>
>();

function itemHasLocalEcho(item: TranscriptItem): boolean {
  return item.kind === "message" && isLocalEcho(item.id);
}

function itemHasUserImages(item: TranscriptItem): boolean {
  return item.kind === "message" && item.role === "user" && Boolean(item.images?.length);
}

function itemIsEchoCandidate(item: TranscriptItem): boolean {
  if (item.kind === "message")
    return (
      isLocalEcho(item.id) ||
      isLiveEcho(item.id) ||
      item.id.startsWith(LIVE_MESSAGE_PREFIX)
    );
  return item.kind === "notice" && hasLocalPrefix(item.id, LOCAL_NOTICE_PREFIXES);
}

function metaFor(items: readonly TranscriptItem[]): TranscriptArrayMeta {
  const cached = transcriptArrayMeta.get(items);
  if (cached) return cached;
  const meta: TranscriptArrayMeta = {
    hasEchoCandidates: false,
    hasLocalEchoes: false,
    hasUserImages: false,
  };
  for (const item of items) {
    if (!meta.hasEchoCandidates && itemIsEchoCandidate(item)) meta.hasEchoCandidates = true;
    if (!meta.hasLocalEchoes && itemHasLocalEcho(item)) meta.hasLocalEchoes = true;
    if (!meta.hasUserImages && itemHasUserImages(item)) meta.hasUserImages = true;
    if (meta.hasEchoCandidates && meta.hasLocalEchoes && meta.hasUserImages) break;
  }
  transcriptArrayMeta.set(items, meta);
  return meta;
}

function metaAfterAdd(base: TranscriptArrayMeta, added: readonly TranscriptItem[]): TranscriptArrayMeta {
  const next: TranscriptArrayMeta = { ...base };
  for (const item of added) {
    if (!next.hasEchoCandidates && itemIsEchoCandidate(item)) next.hasEchoCandidates = true;
    if (!next.hasLocalEchoes && itemHasLocalEcho(item)) next.hasLocalEchoes = true;
    if (!next.hasUserImages && itemHasUserImages(item)) next.hasUserImages = true;
  }
  return next;
}

function setMeta<T extends TranscriptItem[]>(items: T, meta: TranscriptArrayMeta): T {
  transcriptArrayMeta.set(items, meta);
  return items;
}

function derivedWithShape<T extends TranscriptItem[]>(
  items: T,
  base: readonly TranscriptItem[],
  meta: TranscriptArrayMeta,
): T {
  transcriptArrayMeta.set(items, meta);
  let baseLineage = transcriptShapeLineage.get(base);
  if (!baseLineage) {
    baseLineage = { root: Symbol("transcript-shape"), rev: 0 };
    transcriptShapeLineage.set(base, baseLineage);
  }
  transcriptShapeLineage.set(items, {
    root: baseLineage.root,
    rev: baseLineage.rev + 1,
  });
  return items;
}

function derivedWithPrefix<T extends TranscriptItem[]>(
  items: T,
  base: readonly TranscriptItem[],
  meta: TranscriptArrayMeta,
): T {
  transcriptArrayMeta.set(items, meta);
  transcriptPrefixDerivedFrom.set(items, new WeakRef(base));
  return items;
}

export function transcriptArrayPreservesShape(
  after: readonly TranscriptItem[],
  before: readonly TranscriptItem[],
): boolean {
  if (after === before) return true;
  const afterLineage = transcriptShapeLineage.get(after);
  if (!afterLineage) return false;
  const beforeLineage = transcriptShapeLineage.get(before);
  if (!beforeLineage) return false;
  return (
    afterLineage.root === beforeLineage.root &&
    afterLineage.rev >= beforeLineage.rev
  );
}

export function transcriptArrayExtendsPrefix(
  after: readonly TranscriptItem[],
  before: readonly TranscriptItem[],
): boolean {
  return transcriptPrefixDerivedFrom.get(after)?.deref() === before;
}

function sortedInsert(list: number[], value: number): void {
  if (list.length === 0 || list[list.length - 1]! < value) {
    list.push(value);
    return;
  }
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (list[middle]! < value) low = middle + 1;
    else high = middle;
  }
  list.splice(low, 0, value);
}

function sortedRemove(list: number[], value: number): void {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (list[middle]! < value) low = middle + 1;
    else high = middle;
  }
  if (list[low] === value) list.splice(low, 1);
}

class IndexBuckets<K> {
  private readonly buckets = new Map<K, number[]>();

  add(key: K, index: number): void {
    const bucket = this.buckets.get(key);
    if (bucket) sortedInsert(bucket, index);
    else this.buckets.set(key, [index]);
  }

  remove(key: K, index: number): void {
    const bucket = this.buckets.get(key);
    if (!bucket) return;
    sortedRemove(bucket, index);
    if (bucket.length === 0) this.buckets.delete(key);
  }

  first(key: K): number {
    return this.buckets.get(key)?.[0] ?? -1;
  }
}

interface EchoIndexes {
  rendererEchoes: number[];
  liveEchoes: number[];
  localEchoTexts: IndexBuckets<string>;
  replaceableMessages: IndexBuckets<string>;
  localCancelNotices: IndexBuckets<string>;
}

class TranscriptBatchMerge {
  private readonly source: TranscriptItem[];
  private readonly ids: Map<string, number>;
  private items: TranscriptItem[];
  private copied = false;
  private indexes: EchoIndexes | undefined;

  constructor(source: TranscriptItem[], ids: Map<string, number>) {
    this.source = source;
    this.ids = ids;
    this.items = source;
  }

  result(): TranscriptItem[] {
    return this.items;
  }

  apply(item: TranscriptItem): void {
    const index = this.ids.get(item.id);
    if (index !== undefined) {
      if (supersedesRunningTool(this.items[index]!, item)) return;
      this.replace(index, item);
      return;
    }
    if (
      isUserMessage(item) &&
      !item.id.startsWith(LIVE_MESSAGE_PREFIX) &&
      !item.id.startsWith(RENDERER_ECHO_PREFIX)
    ) {
      const pending = this.pendingRendererEcho(item);
      if (pending >= 0) {
        this.replace(pending, withLocalImages(item, this.items[pending]!));
        return;
      }
    }
    if (isRendererEcho(item.id) && isUserMessage(item) && this.liveEchoMatches(item)) return;
    if (this.duplicatesLocalEcho(item)) return;
    const superseded = this.supersededIndex(item);
    if (superseded >= 0) {
      this.replace(superseded, withLocalImages(item, this.items[superseded]!));
      return;
    }
    this.append(item);
  }

  private writable(): TranscriptItem[] {
    if (!this.copied) {
      this.items = this.source.slice();
      this.copied = true;
    }
    return this.items;
  }

  private replace(index: number, next: TranscriptItem): void {
    const previous = this.items[index]!;
    if (previous === next) return;
    this.writable()[index] = next;
    if (previous.id !== next.id) {
      this.ids.delete(previous.id);
      this.ids.set(next.id, index);
    }
    if (this.indexes) {
      this.unindex(this.indexes, previous, index);
      this.index(this.indexes, next, index);
    }
  }

  private append(item: TranscriptItem): void {
    const items = this.writable();
    items.push(item);
    const index = items.length - 1;
    this.ids.set(item.id, index);
    if (this.indexes) this.index(this.indexes, item, index);
  }

  private echoIndexes(): EchoIndexes {
    if (this.indexes) return this.indexes;
    const indexes: EchoIndexes = {
      rendererEchoes: [],
      liveEchoes: [],
      localEchoTexts: new IndexBuckets(),
      replaceableMessages: new IndexBuckets(),
      localCancelNotices: new IndexBuckets(),
    };
    this.items.forEach((item, index) => this.index(indexes, item, index));
    this.indexes = indexes;
    return indexes;
  }

  private index(indexes: EchoIndexes, item: TranscriptItem, index: number): void {
    if (item.kind === "notice") {
      if (hasLocalPrefix(item.id, LOCAL_NOTICE_PREFIXES))
        indexes.localCancelNotices.add(item.title, index);
      return;
    }
    if (item.kind !== "message") return;
    if (hasLocalPrefix(item.id, LOCAL_MESSAGE_PREFIXES) || isLiveEcho(item.id))
      indexes.replaceableMessages.add(`${item.role}:${cachedRequestText(item)}`, index);
    if (item.role !== "user") return;
    if (item.id.startsWith(RENDERER_ECHO_PREFIX)) sortedInsert(indexes.rendererEchoes, index);
    if (isLiveEcho(item.id)) sortedInsert(indexes.liveEchoes, index);
    if (isLocalEcho(item.id)) indexes.localEchoTexts.add(cachedRequestText(item), index);
  }

  private unindex(indexes: EchoIndexes, item: TranscriptItem, index: number): void {
    if (item.kind === "notice") {
      if (hasLocalPrefix(item.id, LOCAL_NOTICE_PREFIXES))
        indexes.localCancelNotices.remove(item.title, index);
      return;
    }
    if (item.kind !== "message") return;
    if (hasLocalPrefix(item.id, LOCAL_MESSAGE_PREFIXES) || isLiveEcho(item.id))
      indexes.replaceableMessages.remove(`${item.role}:${cachedRequestText(item)}`, index);
    if (item.role !== "user") return;
    if (item.id.startsWith(RENDERER_ECHO_PREFIX)) sortedRemove(indexes.rendererEchoes, index);
    if (isLiveEcho(item.id)) sortedRemove(indexes.liveEchoes, index);
    if (isLocalEcho(item.id)) indexes.localEchoTexts.remove(cachedRequestText(item), index);
  }

  private pendingRendererEcho(item: ChatItem): number {
    for (const index of this.echoIndexes().rendererEchoes) {
      if (sameUserRequest(this.items[index] as ChatItem, item)) return index;
    }
    return -1;
  }

  private liveEchoMatches(item: ChatItem): boolean {
    return this.echoIndexes().liveEchoes.some((index) =>
      sameUserRequest(this.items[index] as ChatItem, item),
    );
  }

  private duplicatesLocalEcho(item: TranscriptItem): boolean {
    if (!isUserMessage(item) || !item.id.startsWith(LIVE_MESSAGE_PREFIX)) return false;
    const body = requestText(item.content);
    if (!body) return false;
    return this.echoIndexes().localEchoTexts.first(body) >= 0;
  }

  private supersededIndex(item: TranscriptItem): number {
    if (
      item.kind === "message" &&
      !isLocalEcho(item.id) &&
      !isLiveEcho(item.id) &&
      !item.id.startsWith(LIVE_MESSAGE_PREFIX)
    ) {
      const body = requestText(item.content);
      if (!body) return -1;
      return this.echoIndexes().replaceableMessages.first(`${item.role}:${body}`);
    }
    if (item.kind === "notice" && item.id.startsWith("shared-cancelled-"))
      return this.echoIndexes().localCancelNotices.first(item.title);
    return -1;
  }
}

export function mergeTranscriptItems(
  items: TranscriptItem[],
  incoming: readonly TranscriptItem[],
): TranscriptItem[] {
  if (incoming.length === 0) return items;
  if (incoming.length === 1) return mergeTranscriptItem(items, incoming[0]!);
  const ids = new Map<string, number>();
  for (let index = 0; index < items.length; index += 1) {
    const id = items[index]!.id;
    if (ids.has(id)) return incoming.reduce<TranscriptItem[]>(mergeTranscriptItem, items);
    ids.set(id, index);
  }
  const merge = new TranscriptBatchMerge(items, ids);
  for (const item of incoming) merge.apply(item);
  const result = merge.result();
  if (result !== items) setMeta(result, metaAfterAdd(metaFor(items), incoming));
  return result;
}

export function mergeTranscriptItem(
  items: readonly TranscriptItem[],
  item: TranscriptItem,
): TranscriptItem[] {
  const meta = metaFor(items);
  let index = items.length - 1;
  while (index >= 0 && items[index]!.id !== item.id) index -= 1;
  if (index >= 0) {
    if (supersedesRunningTool(items[index]!, item)) {
      const copy = items.slice();
      return derivedWithShape(copy, items, meta);
    }
    const next = items.map((existing, at) => (at === index ? item : existing));
    return derivedWithShape(next, items, metaAfterAdd(meta, [item]));
  }
  if (meta.hasEchoCandidates) {
    if (item.kind === "message" && item.role === "user" &&
      !item.id.startsWith("gjc-message-") && !item.id.startsWith("local-prompt-renderer-")) {
      const pending = items.findIndex((existing) => existing.kind === "message" &&
        existing.role === "user" && existing.id.startsWith("local-prompt-renderer-") &&
        sameUserRequest(existing, item));
      if (pending >= 0) {
        const next = items.map((existing, at) =>
          at === pending ? withLocalImages(item, existing) : existing,
        );
        return setMeta(next, metaAfterAdd(meta, [item]));
      }
    }
    if (isRendererEcho(item.id) && item.kind === "message" && item.role === "user" &&
      items.some((existing) => existing.kind === "message" && existing.role === "user" &&
        isLiveEcho(existing.id) && sameUserRequest(existing, item))) {
      const copy = items.slice();
      return derivedWithShape(copy, items, meta);
    }
    if (isDuplicateLiveUserEcho(items, item)) {
      const copy = items.slice();
      return derivedWithShape(copy, items, meta);
    }
    const superseded = supersededLocalIndex(items, item);
    if (superseded >= 0) {
      const next = items.map((existing, at) =>
        at === superseded ? withLocalImages(item, existing) : existing,
      );
      return setMeta(next, metaAfterAdd(meta, [item]));
    }
  }
  const next = [...items, item];
  return derivedWithPrefix(next, items, metaAfterAdd(meta, [item]));
}

function supersedesRunningTool(
  existing: TranscriptItem,
  incoming: TranscriptItem,
): boolean {
  if (existing.kind !== "tool" || incoming.kind !== "tool") return false;
  if (existing.status !== "running" && existing.status !== "pending")
    return false;
  return incoming.status === "cancelled" && !incoming.output;
}

function withLocalImages(
  item: TranscriptItem,
  replaced: TranscriptItem,
): TranscriptItem {
  if (item.kind !== "message" || replaced.kind !== "message") return item;
  if (item.images?.length || !replaced.images?.length) return item;
  return { ...item, images: replaced.images };
}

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

function supersededLocalIndex(
  items: readonly TranscriptItem[],
  item: TranscriptItem,
): number {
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

  let index = items.length - 1;
  if (index < 0 || items[index]!.id !== itemId) {
    index -= 1;
    while (index >= 0 && items[index]!.id !== itemId) index -= 1;
  }
  if (index < 0) return transcripts;

  const current = items[index]!;
  const updatedItem = update(current);
  if (updatedItem === current) return transcripts;

  const updatedItems = items.slice();
  updatedItems[index] = updatedItem;
  if (updatedItem.id === current.id) {
    derivedWithShape(updatedItems, items, metaAfterAdd(metaFor(items), [updatedItem]));
  } else {
    setMeta(updatedItems, metaAfterAdd(metaFor(items), [updatedItem]));
  }
  return { ...transcripts, [sessionId]: updatedItems };
}

export function discoveryRevisionIsFresh(
  knownRevision: number | undefined,
  discoveredRevision: number | undefined,
): boolean {
  return (discoveredRevision ?? 0) >= (knownRevision ?? 0);
}

function mergeDiscoveredSession<
  T extends {
    id: string;
    unread: boolean;
    status?: string;
    runRevision?: number;
    updatedAtMs?: number;
  },
>(existing: T, session: T): T {
  const currentRevision = existing.runRevision ?? 0;
  const discoveredRevision = session.runRevision ?? 0;
  const nextStatus =
    currentRevision > discoveredRevision ? existing.status : session.status;
  const hasRunRevision =
    existing.runRevision !== undefined || session.runRevision !== undefined;
  const nextRunRevision = hasRunRevision
    ? Math.max(currentRevision, discoveredRevision)
    : undefined;

  let unchanged =
    Object.prototype.hasOwnProperty.call(existing, "status") &&
    Object.is(existing.status, nextStatus) &&
    (!hasRunRevision ||
      (Object.prototype.hasOwnProperty.call(existing, "runRevision") &&
        Object.is(existing.runRevision, nextRunRevision)));

  if (unchanged) {
    for (const key of Object.keys(session)) {
      if (!Object.prototype.hasOwnProperty.call(existing, key)) {
        unchanged = false;
        break;
      }
    }
  }

  if (unchanged) return existing;

  return {
    ...session,
    ...existing,
    status: nextStatus,
    ...(hasRunRevision ? { runRevision: nextRunRevision } : {}),
  };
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
    return mergeDiscoveredSession(existing, session);
  });
  const order = new Map(current.map((session, index) => [session.id, index]));
  const seen = merged.filter((session) => order.has(session.id));
  const fresh = merged.filter((session) => !order.has(session.id));
  seen.sort(
    (left, right) => (order.get(left.id) ?? 0) - (order.get(right.id) ?? 0),
  );
  const next = [...retained, ...seen, ...fresh];
  if (
    next.length === current.length &&
    next.every((session, index) => session === current[index])
  )
    return current as T[];
  return next;
}
