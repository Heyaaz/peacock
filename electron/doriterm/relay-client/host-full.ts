import { RelayCloseError } from "./link.js";
import { CloseCode } from "./wire/index.js";

/**
 * The reasons a 4429 carries when the host it dialed had no session to spare, rather than the relay limiting the
 * dialer: the host refused the session or closed it to make room (the relay passes a host CLOSE on as "closed by host"),
 * or the relay's own check of the host's caps refused it. Any other 4429 ("rate limited", or none) is a rate limit.
 */
const HOST_FULL_REASONS: ReadonlySet<string> = new Set([
  "closed by host",
  "too many sessions for this host",
  "too many pending sessions",
]);

/** Whether `error`, or an error it was caused by, is a 4429 because the dialed host was full (#3488). */
export function isHostFull(error: unknown): boolean {
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    if (at instanceof RelayCloseError) return at.code === CloseCode.RateLimited && HOST_FULL_REASONS.has(at.reason);
  }
  return false;
}
