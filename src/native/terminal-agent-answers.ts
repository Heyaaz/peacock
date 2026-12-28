import type { TranscriptLocation, TranscriptReader } from "./terminal-agent-transcripts";

export interface CompletedAnswer {
  text: string;
  turnId?: string;
  sequence: number;
  source: "hook" | "transcript";
}

export interface TurnRecord {
  sequence: number;
  state: "idle" | "running" | "completed" | "interrupted";
  turnId?: string;
  answer?: string;
}

export class TurnLedger {
  private readonly turns = new Map<string, TurnRecord>();

  get(sessionId: string): TurnRecord | undefined {
    return this.turns.get(sessionId);
  }

  sequence(sessionId: string): number {
    return this.turns.get(sessionId)?.sequence ?? 0;
  }

  begin(sessionId: string, turnId?: string): void {
    this.turns.set(sessionId, {
      sequence: this.sequence(sessionId) + 1,
      state: "running",
      ...(turnId ? { turnId } : {}),
    });
  }

  complete(sessionId: string, answer?: string, turnId?: string): void {
    this.end(sessionId, "completed", turnId, answer);
  }

  interrupt(sessionId: string, turnId?: string): void {
    this.end(sessionId, "interrupted", turnId);
  }

  reset(sessionId: string): void {
    if (this.turns.has(sessionId)) this.turns.set(sessionId, { sequence: this.sequence(sessionId), state: "idle" });
  }

  forget(sessionId: string): void {
    this.turns.delete(sessionId);
  }

  private end(sessionId: string, state: TurnRecord["state"], turnId?: string, answer?: string): void {
    const held = this.turns.get(sessionId);
    const same = held !== undefined && (!turnId || !held.turnId || held.turnId === turnId);
    const id = turnId ?? (same ? held?.turnId : undefined);
    this.turns.set(sessionId, {
      sequence: same ? held.sequence : this.sequence(sessionId) + 1,
      state,
      ...(id ? { turnId: id } : {}),
      ...(answer ? { answer } : {}),
    });
  }
}

type Row = Record<string, unknown>;

function object(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};
}

let shared: { text: string; rows: Row[] } | undefined;

function rows(text: string): Row[] {
  if (shared?.text === text) return shared.rows;
  const parsed: Row[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      parsed.push(object(JSON.parse(line)));
    } catch {
      continue;
    }
  }
  return parsed;
}

export function codexCompletedAnswer(text: string): { text: string; turnId?: string } | undefined {
  let answer: { text: string; turnId?: string } | undefined;
  for (const row of rows(text)) {
    if (row.type !== "event_msg") continue;
    const payload = object(row.payload);
    if (payload.type === "task_started" || payload.type === "turn_aborted" || payload.type === "thread_rolled_back")
      answer = undefined;
    if (payload.type !== "task_complete") continue;
    const message = payload.last_agent_message;
    answer =
      !payload.error && typeof message === "string" && message
        ? { text: message, ...(typeof payload.turn_id === "string" ? { turnId: payload.turn_id } : {}) }
        : undefined;
  }
  return answer;
}

const TASK_STOP_TOOLS = new Set(["TaskStop", "KillShell"]);
const BACKGROUND_TOOLS = new Set(["Agent", "Task", "Monitor", "Workflow", "CronCreate", "ScheduleWakeup"]);

export function claudeStartsBackground(tool: unknown, input: unknown): boolean {
  return BACKGROUND_TOOLS.has(String(tool)) || object(input).run_in_background === true;
}

function finishedTasks(content: unknown): string[] {
  const written = Array.isArray(content) ? content.map((block) => String(object(block).text ?? "")).join("") : content;
  if (typeof written !== "string" || !written.startsWith("<task-notification>") || !written.includes("<status>")) return [];
  return [...written.matchAll(/<task-id>([^<]+)<\/task-id>/gu)].map((match) => match[1]!);
}

function launchedTask(result: Row): string | undefined {
  if (typeof result.backgroundTaskId === "string") return result.backgroundTaskId;
  return result.status === "async_launched" && typeof result.agentId === "string" ? result.agentId : undefined;
}

function claudeAnswer(text: string): { answer?: string; completed: boolean; waiting: boolean; started: boolean; asked: boolean } {
  let parts: string[] = [];
  let completed = false;
  let wakeup = false;
  let cron = false;
  let counted = false;
  let started = false;
  let asked = false;
  const background = new Set<string>();
  const settle = (content: unknown): boolean => {
    const done = finishedTasks(content);
    for (const id of done) background.delete(id);
    return done.length > 0;
  };
  for (const row of rows(text)) {
    if (row.isSidechain === true || row.isMeta === true) continue;
    if (row.type === "system" && row.subtype === "turn_duration")
      counted = Number(row.pendingBackgroundAgentCount) > 0 || Number(row.pendingWorkflowCount) > 0;
    if (row.type === "attachment" && settle(object(row.attachment).prompt)) completed = false;
    const message = object(row.message);
    const blocks = Array.isArray(message.content) ? message.content.map(object) : [];
    if (row.type === "user") {
      const launched = launchedTask(object(row.toolUseResult));
      if (launched) background.add(launched);
      if (typeof message.content !== "string" && !blocks.some((block) => block.type !== "tool_result")) continue;
      settle(message.content);
      asked = true;
      parts = [];
      completed = false;
      wakeup = false;
      counted = false;
      started = false;
    } else if (row.type === "assistant") {
      asked = true;
      counted = false;
      for (const block of blocks) {
        if (block.type !== "tool_use") continue;
        const input = object(block.input);
        if (claudeStartsBackground(block.name, input)) started = true;
        if (TASK_STOP_TOOLS.has(String(block.name))) background.delete(String(input.task_id ?? input.shell_id));
        if (block.name === "ScheduleWakeup") wakeup = input.stop !== true;
        if (block.name === "CronCreate") cron = true;
        if (block.name === "CronDelete") cron = false;
      }
      if (row.isApiErrorMessage === true || blocks.some((block) => block.type === "tool_use")) {
        parts = [];
        completed = false;
        continue;
      }
      for (const block of blocks)
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) parts.push(block.text);
      if (message.stop_reason === "end_turn" || message.stop_reason === "stop_sequence") completed = true;
    }
  }
  return {
    ...(parts.length > 0 ? { answer: parts.join("\n\n") } : {}),
    completed,
    waiting: background.size > 0 || wakeup || cron || counted,
    started,
    asked,
  };
}

export function claudeMayLeaveWork(text: string): boolean {
  const { waiting, started } = claudeAnswer(text);
  return waiting || started;
}

export function claudeCompletedAnswer(text: string): { text: string } | undefined {
  const { answer, completed, waiting } = claudeAnswer(text);
  return completed && !waiting && answer !== undefined ? { text: answer } : undefined;
}

export interface TurnEnding {
  outcome: "completed" | "failed" | "limit" | "cancelled";
  detail?: string;
  answer?: string;
}

const CODEX_LIMITS = new Set([
  "context_window_exceeded",
  "session_budget_exceeded",
  "usage_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
  "rate_limit_exceeded",
]);
const CLAUDE_LIMIT_ERRORS = new Set(["rate_limit", "billing_error"]);
const CLAUDE_LIMIT_TEXT = /usage limit|rate limit|hit your (?:[a-z0-9-]+ )?limit|credit balance is too low/iu;
const CLAUDE_INTERRUPT = /^\[Request interrupted by user(?: for tool use)?\]$/u;
const DETAIL_LIMIT = 300;

function since(row: Row, start: number | undefined): boolean {
  if (start === undefined) return true;
  const time = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : Number.NaN;
  return Number.isFinite(time) && time >= start;
}

function detailOf(value: unknown): { detail?: string } {
  return typeof value === "string" && value.trim() ? { detail: value.trim().slice(0, DETAIL_LIMIT) } : {};
}

function codexEnding(text: string, options: { turnId?: string; since?: number }): TurnEnding | undefined {
  let ending: TurnEnding | undefined;
  for (const row of rows(text)) {
    if (row.type !== "event_msg") continue;
    const payload = object(row.payload);
    if (options.turnId ? payload.turn_id !== options.turnId : !since(row, options.since)) continue;
    if (payload.type === "task_started") ending = undefined;
    if (payload.type === "turn_aborted")
      ending = { outcome: payload.reason === "budget_limited" ? "limit" : "cancelled" };
    if (payload.type !== "task_complete" && payload.type !== "turn_complete") continue;
    if (!payload.error) {
      const message = payload.last_agent_message;
      ending = { outcome: "completed", ...(typeof message === "string" && message ? { answer: message } : {}) };
      continue;
    }
    const error = object(payload.error);
    const info = error.codex_error_info;
    const kind = typeof info === "string" ? info : Object.keys(object(info))[0];
    ending = { outcome: kind && CODEX_LIMITS.has(kind) ? "limit" : "failed", ...detailOf(error.message) };
  }
  return ending;
}

function claudeEnding(text: string, options: { since?: number }): TurnEnding | undefined {
  let ending: TurnEnding | undefined;
  for (const row of rows(text)) {
    if (row.isSidechain === true || row.isMeta === true || !since(row, options.since)) continue;
    if (row.type !== "user" && row.type !== "assistant") continue;
    const content = object(row.message).content;
    const blocks = Array.isArray(content) ? content.map(object) : [];
    const said =
      typeof content === "string"
        ? content
        : blocks
            .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
            .join("\n");
    if (row.type === "user") {
      ending = CLAUDE_INTERRUPT.test(said.trim()) ? { outcome: "cancelled" } : undefined;
    } else if (row.isApiErrorMessage === true) {
      const limited =
        (typeof row.error === "string" && CLAUDE_LIMIT_ERRORS.has(row.error)) || CLAUDE_LIMIT_TEXT.test(said);
      ending = { outcome: limited ? "limit" : "failed", ...detailOf(said) };
    } else {
      ending = undefined;
    }
  }
  return ending;
}

export function turnEnding(
  kind: "claude" | "codex",
  text: string,
  options: { turnId?: string; since?: number } = {},
): TurnEnding | undefined {
  return kind === "codex" ? codexEnding(text, options) : claudeEnding(text, options);
}

export type TurnState = "none" | "open" | "completed" | "background" | "ended";

function codexTurnState(text: string): TurnState {
  let state: TurnState = "none";
  for (const row of rows(text)) {
    if (row.type !== "event_msg") continue;
    const type = object(row.payload).type;
    if (type === "task_started" || type === "user_message") state = "open";
    else if (type === "task_complete" || type === "turn_complete") state = "completed";
    else if (type === "thread_rolled_back") state = "none";
  }
  return state;
}

export function transcriptTurnState(kind: "claude" | "codex", text: string): TurnState {
  const ending = turnEnding(kind, text);
  if (ending && ending.outcome !== "completed") return "ended";
  if (kind === "codex") return codexTurnState(text);
  const { asked, completed, waiting } = claudeAnswer(text);
  if (!asked) return "none";
  if (!completed) return "open";
  return waiting ? "background" : "completed";
}

export interface TranscriptReading {
  turn: TurnState;
  answer?: { text: string; turnId?: string };
}

export function transcriptReading(kind: "claude" | "codex", text: string): TranscriptReading {
  shared = { text, rows: rows(text) };
  try {
    const answer: { text: string; turnId?: string } | undefined =
      kind === "codex" ? codexCompletedAnswer(text) : claudeCompletedAnswer(text);
    return { turn: transcriptTurnState(kind, text), ...(answer ? { answer } : {}) };
  } finally {
    shared = undefined;
  }
}

export function completedAnswerOf(
  turn: TurnRecord | undefined,
  found: { text: string; turnId?: string } | undefined,
): { text: string; turnId?: string } | undefined {
  if (turn?.state === "interrupted") return undefined;
  if (turn?.state === "completed" && turn.answer)
    return { text: turn.answer, ...(turn.turnId ? { turnId: turn.turnId } : {}) };
  if (turn?.state === "running" && !turn.turnId) return undefined;
  if (!found || (turn?.turnId && found.turnId !== turn.turnId)) return undefined;
  return found;
}

export const TAIL_BYTES = 4 * 1024 * 1024;

export function createTranscriptTailCache(read: TranscriptReader) {
  const held = new Map<string, Map<string, { stamp: string; value: unknown }>>();
  const stamp = async (location: TranscriptLocation): Promise<string | undefined> => {
    const info = await read(location, 0, 0);
    return info ? JSON.stringify([info.path, info.identity, info.size]) : undefined;
  };
  return {
    stamp,
    async derive<T>(
      sessionId: string,
      slot: string,
      location: TranscriptLocation,
      parse: (tail: string) => T,
      { bytes = TAIL_BYTES, variant = "" }: { bytes?: number; variant?: string } = {},
    ): Promise<T | undefined> {
      const current = await stamp(location);
      if (current === undefined) {
        held.get(sessionId)?.delete(slot);
        return undefined;
      }
      const key = JSON.stringify([current, bytes, variant]);
      const found = held.get(sessionId)?.get(slot);
      if (found?.stamp === key) return found.value as T;
      const tail = await readTranscriptTail(read, location, bytes);
      if (tail === undefined) return undefined;
      const value = parse(tail);
      const slots = held.get(sessionId) ?? new Map<string, { stamp: string; value: unknown }>();
      held.set(sessionId, slots.set(slot, { stamp: key, value }));
      return value;
    },
    forget(sessionId: string): void {
      held.delete(sessionId);
    },
  };
}

export async function readTranscriptTail(
  read: TranscriptReader,
  location: TranscriptLocation,
  bytes: number = TAIL_BYTES,
): Promise<string | undefined> {
  const info = await read(location, 0, 0);
  if (!info) return undefined;
  const offset = Math.max(0, info.size - bytes);
  const chunk = await read(location, offset, bytes * 2);
  if (!chunk || chunk.identity !== info.identity || offset + chunk.read < chunk.size) return undefined;
  return offset === 0 ? chunk.text : chunk.text.slice(chunk.text.indexOf("\n") + 1);
}
