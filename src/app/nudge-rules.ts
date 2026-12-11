/*
 * Adapted from OpenBot (https://github.com/CopilotKit/openbot), MIT License, Copyright (c) 2026 CopilotKit
 * (shared/notices.ts): a nudge is shown to a person at most until they answer it, only right after they
 * got something out of the app, and an error after that win takes it back.
 */
import type { AgentSession } from "../backend/types";

/** The ask to star Peacock on GitHub. */
export const STAR_ON_GITHUB = "star-on-github";

/** Every nudge this app draws, in the order they are offered. A new one is added here and given a card. */
export const NUDGE_IDS: readonly string[] = [STAR_ON_GITHUB];

/** Where the star ask goes: the repository's own page, which has the Star button. */
export const PEACOCK_REPO_URL = "https://github.com/Heyaaz/peacock";

/** What a notice id may be. */
export const NOTICE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** The most answered notices kept; the oldest go first. */
export const MAX_DISMISSED_NOTICES = 64;

/**
 * A moment the person got something out of the app, which is when a nudge may ask something of them:
 * they copied an answer, an automation they ran succeeded, or a long task finished.
 */
export type NudgeMoment =
  | "result_copied"
  | "automation_succeeded"
  | "task_finished";

/**
 * When the star nudge is due: the person has used Peacock on at least `daysActive` separate days
 * (UTC calendar days on which an agent turn ran or a win happened), and has not answered it.
 * The moment itself supplies the other half of the rule: the card is armed by a win and taken back by
 * the next error (`nudge-store.ts`).
 */
export const STAR_NUDGE_RULE = { daysActive: 3 } as const;

/** A turn that ran at least this long, and ended without an error, counts as a long task finished. */
export const LONG_TASK_MS = 5 * 60_000;

/** Active days kept; the rule needs only a few, so the oldest go first. */
const ACTIVE_DAYS_KEPT = 30;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** The wins that may bring each nudge up. */
const NUDGE_MOMENTS: Readonly<Record<string, readonly NudgeMoment[]>> = {
  [STAR_ON_GITHUB]: ["result_copied", "automation_succeeded", "task_finished"],
};

export interface NudgeEligibility {
  id: string;
  /** The win that is asking. */
  moment: NudgeMoment;
  /** The Settings switch; off means no nudge at all. */
  enabled: boolean;
  /** Ids already answered, in either way. */
  dismissed: readonly string[];
  /** UTC calendar days on which the person used the app. */
  activeDays: readonly string[];
}

/** Whether a win right now may bring this nudge up. */
export function isNudgeDue(input: NudgeEligibility): boolean {
  if (!input.enabled) return false;
  if (input.dismissed.includes(input.id)) return false;
  if (!NUDGE_MOMENTS[input.id]?.includes(input.moment)) return false;
  if (input.id === STAR_ON_GITHUB)
    return input.activeDays.length >= STAR_NUDGE_RULE.daysActive;
  return false;
}

/** The first nudge due now, in the order they are offered; null when none is. */
export function dueNudge(
  input: Omit<NudgeEligibility, "id">,
): string | null {
  return NUDGE_IDS.find((id) => isNudgeDue({ ...input, id })) ?? null;
}

export function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

/** The active days with `now`'s day among them; the same list when it already is. */
export function withActiveDay(
  days: readonly string[],
  now: number,
): readonly string[] {
  const today = utcDay(now);
  if (days.includes(today)) return days;
  return [...days, today].sort().slice(-ACTIVE_DAYS_KEPT);
}

/** The ids with `id` among them, an answer saved whichever way it was given. */
export function withDismissed(
  dismissed: readonly string[],
  id: string,
): readonly string[] {
  if (!NOTICE_ID_PATTERN.test(id) || dismissed.includes(id)) return dismissed;
  return [...dismissed, id].slice(-MAX_DISMISSED_NOTICES);
}

function parseStrings(
  raw: string | null | undefined,
  accept: (value: string) => boolean,
): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (value): value is string => typeof value === "string" && accept(value),
    );
  } catch {
    return [];
  }
}

export function parseDismissed(raw: string | null | undefined): string[] {
  return parseStrings(raw, (value) => NOTICE_ID_PATTERN.test(value)).slice(
    -MAX_DISMISSED_NOTICES,
  );
}

export function parseActiveDays(raw: string | null | undefined): string[] {
  return parseStrings(raw, (value) => DAY_PATTERN.test(value)).slice(
    -ACTIVE_DAYS_KEPT,
  );
}

/** Whether a turn of this length is a long task. */
export function isLongTask(elapsedMs: number | undefined): boolean {
  return elapsedMs !== undefined && elapsedMs >= LONG_TASK_MS;
}

type ObservedSession = Pick<AgentSession, "id" | "status" | "liveStatus">;

/** A turn in progress: the agent is not asking for the next request yet. */
function turnOn(status: AgentSession["status"]): boolean {
  return status === "running" || status === "starting" || status === "waiting";
}

/** An end that was not claimed within this long is not the one a completion is reporting. */
const STALE_END_MS = 30_000;

export type TurnObservation = "started" | "failed" | undefined;

export interface TurnClock {
  /**
   * Feed it every session row as it changes. Says when a turn started, and when one ended in a
   * failure (the nudge's error). A session first seen already failed is not a turn that failed.
   */
  observe(session: ObservedSession, now: number): TurnObservation;
  /**
   * How long the session's latest turn ran, for the completion that reports it; each turn is read
   * once. Undefined for a turn this clock never saw start, or one already read.
   */
  elapsed(sessionId: string, now: number): number | undefined;
}

export function createTurnClock(): TurnClock {
  interface Turn {
    startedAt: number;
    endedAt?: number;
    read: boolean;
  }
  const turns = new Map<string, Turn>();
  const on = new Map<string, boolean>();
  return {
    observe(session, now) {
      const nowOn = turnOn(session.status);
      const wasOn = on.get(session.id) ?? false;
      on.set(session.id, nowOn);
      if (nowOn && !wasOn) {
        turns.set(session.id, {
          startedAt: session.liveStatus?.turnStartedAtMs ?? now,
          read: false,
        });
        return "started";
      }
      if (!nowOn && wasOn) {
        const turn = turns.get(session.id);
        if (turn) turn.endedAt = now;
        if (session.status === "failed") return "failed";
      }
      return undefined;
    },
    elapsed(sessionId, now) {
      const turn = turns.get(sessionId);
      if (!turn || turn.read) return undefined;
      if (turn.endedAt !== undefined && now - turn.endedAt > STALE_END_MS)
        return undefined;
      turn.read = true;
      return Math.max(0, (turn.endedAt ?? now) - turn.startedAt);
    },
  };
}
