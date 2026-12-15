import { RelayCloseError } from "./link.js";
import { CloseCode } from "./wire/index.js";

const HOST_FULL_REASONS: ReadonlySet<string> = new Set([
  "closed by host",
  "too many sessions for this host",
  "too many pending sessions",
]);

export function isHostFull(error: unknown): boolean {
  for (let at: unknown = error; at instanceof Error; at = at.cause) {
    if (at instanceof RelayCloseError) return at.code === CloseCode.RateLimited && HOST_FULL_REASONS.has(at.reason);
  }
  return false;
}
