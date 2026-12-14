/*
 * Adapted from OpenBot (https://github.com/CopilotKit/openbot), MIT License, Copyright (c) 2026 CopilotKit
 * (shared/notices.ts): a nudge is shown to a person at most until they answer it, only right after they
 * got something out of the app, and an error after that win takes it back.
 */
import type { AgentSession } from "../backend/types";

export const STAR_ON_GITHUB = "star-on-github";

export const NUDGE_IDS: readonly string[] = [STAR_ON_GITHUB];

export const PEACOCK_REPO_URL = "https://github.com/Heyaaz/peacock";

export const NOTICE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const MAX_DISMISSED_NOTICES = 64;

export type NudgeMoment =
  | "result_copied"
  | "automation_succeeded"
  | "task_finished";

export const STAR_NUDGE_RULE = { daysActive: 3 } as const;

export const LONG_TASK_MS = 5 * 60_000;

const ACTIVE_DAYS_KEPT = 30;

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const NUDGE_MOMENTS: Readonly<Record<string, readonly NudgeMoment[]>> = {
  [STAR_ON_GITHUB]: ["result_copied", "automation_succeeded", "task_finished"],
};

export interface NudgeEligibility {
  id: string;
  moment: NudgeMoment;
  enabled: boolean;
  dismissed: readonly string[];
  activeDays: readonly string[];
}

export function isNudgeDue(input: NudgeEligibility): boolean {
  if (!input.enabled) return false;
  if (input.dismissed.includes(input.id)) return false;
  if (!NUDGE_MOMENTS[input.id]?.includes(input.moment)) return false;
  if (input.id === STAR_ON_GITHUB)
    return input.activeDays.length >= STAR_NUDGE_RULE.daysActive;
  return false;
}

export function dueNudge(
  input: Omit<NudgeEligibility, "id">,
): string | null {
  return NUDGE_IDS.find((id) => isNudgeDue({ ...input, id })) ?? null;
}

export function utcDay(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export function withActiveDay(
  days: readonly string[],
  now: number,
): readonly string[] {
  const today = utcDay(now);
  if (days.includes(today)) return days;
  return [...days, today].sort().slice(-ACTIVE_DAYS_KEPT);
}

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

export function isLongTask(elapsedMs: number | undefined): boolean {
  return elapsedMs !== undefined && elapsedMs >= LONG_TASK_MS;
}

type ObservedSession = Pick<AgentSession, "id" | "status" | "liveStatus">;

function turnOn(status: AgentSession["status"]): boolean {
  return status === "running" || status === "starting" || status === "waiting";
}

const STALE_END_MS = 30_000;

export type TurnObservation = "started" | "failed" | undefined;

export interface TurnClock {
  observe(session: ObservedSession, now: number): TurnObservation;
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
