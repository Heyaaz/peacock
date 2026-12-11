import { useEffect } from "react";
import { NOTICE_LIFETIME_MS } from "./app-notices";

/**
 * Takes an announcement down by itself, `NOTICE_LIFETIME_MS` after it appeared. An error is not
 * given to this: it stays until it is closed.
 *
 * `clear` must be stable, or the clock starts over with every render.
 */
export function useNoticeLifetime(notice: string, clear: () => void): void {
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(clear, NOTICE_LIFETIME_MS);
    return () => window.clearTimeout(timer);
  }, [notice, clear]);
}
