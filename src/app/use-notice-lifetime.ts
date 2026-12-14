import { useEffect } from "react";
import { NOTICE_LIFETIME_MS } from "./app-notices";

export function useNoticeLifetime(notice: string, clear: () => void): void {
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(clear, NOTICE_LIFETIME_MS);
    return () => window.clearTimeout(timer);
  }, [notice, clear]);
}
