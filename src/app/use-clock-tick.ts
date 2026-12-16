import { useCallback, useState, useSyncExternalStore } from "react";

interface SharedClock {
  now: number;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | undefined;
  visibilityListening: boolean;
  onVisibility: () => void;
}

const clocks = new Map<number, SharedClock>();

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

function stopTimer(clock: SharedClock): void {
  if (clock.timer === undefined) return;
  clearInterval(clock.timer);
  clock.timer = undefined;
}

function broadcast(clock: SharedClock): void {
  clock.now = Date.now();
  for (const listener of clock.listeners) listener();
}

function startTimer(clock: SharedClock, intervalMs: number): void {
  if (clock.timer !== undefined || clock.listeners.size === 0 || isDocumentHidden()) return;
  clock.timer = setInterval(() => {
    if (isDocumentHidden()) {
      stopTimer(clock);
      return;
    }
    broadcast(clock);
  }, intervalMs);
}

function ensureClock(intervalMs: number): SharedClock {
  let clock = clocks.get(intervalMs);
  if (clock) return clock;
  const created: SharedClock = {
    now: Date.now(),
    listeners: new Set(),
    timer: undefined,
    visibilityListening: false,
    onVisibility: () => {
      if (isDocumentHidden()) {
        stopTimer(created);
        return;
      }
      if (created.listeners.size > 0) {
        broadcast(created);
        startTimer(created, intervalMs);
      }
    },
  };
  clocks.set(intervalMs, created);
  return created;
}

function subscribeClock(intervalMs: number, listener: () => void): () => void {
  const clock = ensureClock(intervalMs);
  if (clock.listeners.size === 0) clock.now = Date.now();
  clock.listeners.add(listener);
  if (!clock.visibilityListening && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", clock.onVisibility);
    clock.visibilityListening = true;
  }
  startTimer(clock, intervalMs);
  return () => {
    clock.listeners.delete(listener);
    if (clock.listeners.size > 0) return;
    stopTimer(clock);
    if (clock.visibilityListening && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", clock.onVisibility);
      clock.visibilityListening = false;
    }
    clocks.delete(intervalMs);
  };
}

function noopSubscribe(): () => void {
  return () => undefined;
}

export function useClockTick(active = true, intervalMs = 1000): number {
  const [initialNow] = useState(() => Date.now());
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      active ? subscribeClock(intervalMs, onStoreChange) : noopSubscribe(),
    [active, intervalMs],
  );
  const getSnapshot = useCallback(
    () => (active ? ensureClock(intervalMs).now : initialNow),
    [active, initialNow, intervalMs],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
