import type { ModelUsageDesktopBridge, ModelUsageReport } from "../../shared/model-usage";

/** The providers' traces move at the speed of a session, not a second. */
export const MODEL_USAGE_POLL_MS = 60_000;
/**
 * A window coming back from the Dock sends `visibilitychange` and `focus` together; the read one of
 * them started answers the other.
 */
const WAKE_GAP_MS = 1_000;
/** A read still unanswered after this is let go of, so one lost answer cannot stop the reading for good. */
const READ_GIVE_UP_MS = 30_000;

type Listener = (report: ModelUsageReport) => void;

interface Poller {
  listeners: Set<Listener>;
  /** What the last read answered, for a view that joins between two reads. */
  last: ModelUsageReport | undefined;
  /** Reads the providers now, unless one is under way (or, for a wake-up, one has just been). */
  load(wake: boolean): void;
  stop(): void;
}

// One poller per host, however many views listen: the rail's rings and the line under the
// composer used to read separately, so a restored window sent each of them two reads at once.
const pollers = new Map<ModelUsageDesktopBridge, Poller>();

function createPoller(host: ModelUsageDesktopBridge): Poller {
  let readingSince: number | undefined;
  let startedAt = Number.NEGATIVE_INFINITY;
  const poller: Poller = {
    listeners: new Set(),
    last: undefined,
    load(wake) {
      // Nobody is looking at a hidden window, so a read would be for no one; coming back reads at once.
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

/**
 * Hands `onReport` the providers' limits, now and then once a minute, for the rail's rings and the
 * line under the composer. Returns what stops it. All callers of one host share one reading: the
 * first starts it, a later one is given what the last read answered, and the last to leave stops it.
 *
 * A hidden window is not read; coming back to it (shown again, or focused) reads at once.
 */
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
