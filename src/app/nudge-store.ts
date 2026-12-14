import { useCallback, useSyncExternalStore } from "react";
import {
  dueNudge,
  parseActiveDays,
  parseDismissed,
  withActiveDay,
  withDismissed,
  type NudgeMoment,
} from "./nudge-rules";


const DISMISSED_KEY = "peacock.nudges.dismissed";
const ENABLED_KEY = "peacock.nudges.enabled";
const ACTIVE_DAYS_KEY = "peacock.nudges.activeDays";

export interface NudgeSnapshot {
  enabled: boolean;
  dismissed: readonly string[];
  activeDays: readonly string[];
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
  }
  return { enabled, dismissed, activeDays, armed };
}

function save(key: string, value: string): void {
  try {
    storage()?.setItem(key, value);
  } catch {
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

export function forgetNudgeState(): void {
  snapshot = undefined;
  for (const listener of listeners) listener();
}

export function noteNudgeActiveDay(now: number = Date.now()): void {
  const current = getNudgeSnapshot();
  const activeDays = withActiveDay(current.activeDays, now);
  if (activeDays === current.activeDays) return;
  save(ACTIVE_DAYS_KEY, JSON.stringify(activeDays));
  update({ activeDays });
}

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

export function noteNudgeError(): void {
  if (getNudgeSnapshot().armed !== null) update({ armed: null });
}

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

export function useNudgesEnabled(): [boolean, (enabled: boolean) => void] {
  const { enabled } = useNudgeSnapshot();
  return [enabled, useCallback((next: boolean) => setNudgesEnabled(next), [])];
}
