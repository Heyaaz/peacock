import type { ModelUsageDesktopBridge, ModelUsageReport } from "../../shared/model-usage";

export const MODEL_USAGE_POLL_MS = 60_000;
const WAKE_GAP_MS = 1_000;
const READ_GIVE_UP_MS = 30_000;

type Listener = (report: ModelUsageReport) => void;

interface Poller {
  listeners: Set<Listener>;
  last: ModelUsageReport | undefined;
  load(wake: boolean): void;
  stop(): void;
}

const pollers = new Map<ModelUsageDesktopBridge, Poller>();

function createPoller(host: ModelUsageDesktopBridge): Poller {
  let readingSince: number | undefined;
  let startedAt = Number.NEGATIVE_INFINITY;
  const poller: Poller = {
    listeners: new Set(),
    last: undefined,
    load(wake) {
      if (document.hidden) return;
      const at = Date.now();
      if (readingSince !== undefined && at - readingSince < READ_GIVE_UP_MS) return;
      if (wake && at - startedAt < WAKE_GAP_MS) return;
      readingSince = at;
      startedAt = at;
      host
        .read()
        .then(
          (report) => {
            poller.last = report;
            for (const listener of [...poller.listeners]) if (poller.listeners.has(listener)) listener(report);
          },
          () => undefined,
        )
        .finally(() => {
          if (readingSince === at) readingSince = undefined;
        });
    },
    stop: () => undefined,
  };
  const onWake = () => poller.load(true);
  const timer = setInterval(() => poller.load(false), MODEL_USAGE_POLL_MS);
  window.addEventListener("focus", onWake);
  document.addEventListener("visibilitychange", onWake);
  poller.stop = () => {
    clearInterval(timer);
    window.removeEventListener("focus", onWake);
    document.removeEventListener("visibilitychange", onWake);
  };
  return poller;
}

export function pollModelUsage(host: ModelUsageDesktopBridge, onReport: Listener): () => void {
  let poller = pollers.get(host);
  const first = poller === undefined;
  if (!poller) {
    poller = createPoller(host);
    pollers.set(host, poller);
  }
  poller.listeners.add(onReport);
  if (first) poller.load(false);
  else if (poller.last) onReport(poller.last);
  const joined = poller;
  return () => {
    joined.listeners.delete(onReport);
    if (joined.listeners.size > 0) return;
    joined.stop();
    if (pollers.get(host) === joined) pollers.delete(host);
  };
}
