import { useCallback, useSyncExternalStore } from "react";
import {
  dueNudge,
  parseActiveDays,
  parseDismissed,
  withActiveDay,
  withDismissed,
  type NudgeMoment,
} from "./nudge-rules";

/**
 * Where the one-time nudges keep what the person did with them, and which one is up now.
 *
 * Kept in the window's storage like the app's other display preferences (`terminal-renderer-pref.ts`):
 * the answers (`dismissedNotices`), the Settings switch, and the days the app was used. A nudge's id is
 * saved whichever answer was given and never shown again. Storage that cannot be read or written
 * (a private window) leaves the answer in memory for this page's life.
 *
 * ARMED, NOT RE-CHECKED. A win (`noteNudgeWin`) is the only thing that brings a nudge up, and what
 * was armed stays until it is answered, so a card never vanishes from under somebody reading it. An
 * error afterwards (`noteNudgeError`) takes it back: the card never follows an error.
 */

const DISMISSED_KEY = "peacock.nudges.dismissed";
const ENABLED_KEY = "peacock.nudges.enabled";
const ACTIVE_DAYS_KEY = "peacock.nudges.activeDays";

export interface NudgeSnapshot {
  /** The Settings switch. */
  enabled: boolean;
  /** Ids already answered. */
  dismissed: readonly string[];
  /** UTC calendar days the app was used. */
  activeDays: readonly string[];
  /** The nudge to draw now, if a win armed one. */
  armed: string | null;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function load(armed: string | null): NudgeSnapshot {
  const kept = storage();
  let enabled = true;
  let dismissed: string[] = [];
  let activeDays: string[] = [];
  try {
    enabled = kept?.getItem(ENABLED_KEY) !== "0";
    dismissed = parseDismissed(kept?.getItem(DISMISSED_KEY));
    activeDays = parseActiveDays(kept?.getItem(ACTIVE_DAYS_KEY));
  } catch {
    // Nothing readable: the defaults stand.
  }
  return { enabled, dismissed, activeDays, armed };
}

function save(key: string, value: string): void {
  try {
    storage()?.setItem(key, value);
  } catch {
    // Kept in memory for this page only.
  }
}

let snapshot: NudgeSnapshot | undefined;
const listeners = new Set<() => void>();
let watchingStorage = false;

export function getNudgeSnapshot(): NudgeSnapshot {
  snapshot ??= load(null);
  return snapshot;
}

function update(patch: Partial<NudgeSnapshot>): void {
  snapshot = { ...getNudgeSnapshot(), ...patch };
  for (const listener of listeners) listener();
}

/** Another window of the same app answering a nudge answers it here too. */
function onStorage(event: StorageEvent): void {
  if (
    event.key !== null &&
    event.key !== DISMISSED_KEY &&
    event.key !== ENABLED_KEY &&
    event.key !== ACTIVE_DAYS_KEY
  )
    return;
  const fresh = load(getNudgeSnapshot().armed);
  const armed =
    fresh.armed !== null && fresh.enabled && !fresh.dismissed.includes(fresh.armed)
      ? fresh.armed
      : null;
  snapshot = { ...fresh, armed };
  for (const listener of listeners) listener();
}

export function subscribeNudges(listener: () => void): () => void {
  listeners.add(listener);
  if (!watchingStorage && typeof window !== "undefined") {
    watchingStorage = true;
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && watchingStorage) {
      watchingStorage = false;
      window.removeEventListener("storage", onStorage);
    }
  };
}

/** For tests: a fresh page that reads storage again. */
export function forgetNudgeState(): void {
  snapshot = undefined;
  for (const listener of listeners) listener();
}

/** The person used the app today. */
export function noteNudgeActiveDay(now: number = Date.now()): void {
  const current = getNudgeSnapshot();
  const activeDays = withActiveDay(current.activeDays, now);
  if (activeDays === current.activeDays) return;
  save(ACTIVE_DAYS_KEY, JSON.stringify(activeDays));
  update({ activeDays });
}

/**
 * The person just got something out of the app: a copied answer, an automation that succeeded, a
 * long task that finished. If a nudge is due, it is up from now until it is answered.
 */
export function noteNudgeWin(
  moment: NudgeMoment,
  now: number = Date.now(),
): void {
  noteNudgeActiveDay(now);
  const current = getNudgeSnapshot();
  if (current.armed !== null) return;
  const armed = dueNudge({ ...current, moment });
  if (armed !== null) update({ armed });
}

/** An error after a win takes the nudge back; it can come up again on a later win. */
export function noteNudgeError(): void {
  if (getNudgeSnapshot().armed !== null) update({ armed: null });
}

/** Any answer to a nudge: saved, and never shown again. */
export function dismissNudge(id: string): void {
  const current = getNudgeSnapshot();
  const dismissed = withDismissed(current.dismissed, id);
  if (dismissed !== current.dismissed)
    save(DISMISSED_KEY, JSON.stringify(dismissed));
  update({
    dismissed,
    armed: current.armed === id ? null : current.armed,
  });
}

export function setNudgesEnabled(enabled: boolean): void {
  save(ENABLED_KEY, enabled ? "1" : "0");
  update({ enabled, armed: enabled ? getNudgeSnapshot().armed : null });
}

export function useNudgeSnapshot(): NudgeSnapshot {
  return useSyncExternalStore(
    subscribeNudges,
    getNudgeSnapshot,
    getNudgeSnapshot,
  );
}

/** The Settings switch for one-time nudges, with its setter. */
export function useNudgesEnabled(): [boolean, (enabled: boolean) => void] {
  const { enabled } = useNudgeSnapshot();
  return [enabled, useCallback((next: boolean) => setNudgesEnabled(next), [])];
}
