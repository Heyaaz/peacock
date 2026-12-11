import type { ModelUsageDesktopBridge, ModelUsageReport } from "../../shared/model-usage";

/** The providers' traces move at the speed of a session, not a second. */
export const MODEL_USAGE_POLL_MS = 60_000;

/**
 * Reads the providers' limits now and then keeps reading them once a minute, for the rail's rings
 * and the line under the composer. Returns what stops it.
 *
 * Nobody is looking at a hidden window, so a read would be for no one: it is skipped, and coming
 * back to the window (shown again, or focused) reads at once.
 */
export function pollModelUsage(host: ModelUsageDesktopBridge, onReport: (report: ModelUsageReport) => void): () => void {
  let active = true;
  const load = () => {
    if (document.hidden) return;
    host.read().then(
      (next) => {
        if (active) onReport(next);
      },
      () => undefined,
    );
  };
  load();
  const timer = setInterval(load, MODEL_USAGE_POLL_MS);
  window.addEventListener("focus", load);
  document.addEventListener("visibilitychange", load);
  return () => {
    active = false;
    clearInterval(timer);
    window.removeEventListener("focus", load);
    document.removeEventListener("visibilitychange", load);
  };
}
