import { useCallback, useEffect, useRef, useState } from "react";
import { transcriptItemsEqual } from "../../shared/transcript-item-equal";
import type { TranscriptItem } from "../backend/types";

const PENDING_POLL_MS = 1000;

type ReadState = "loading" | "ready" | "failed";

interface Reading<T> {
  state: ReadState;
  items: T[];
}

const UNREAD: Reading<never> = { state: "loading", items: [] };

export function usePendingItems<T extends TranscriptItem>(
  sessionId: string,
  waiting: boolean,
  read: (sessionId: string) => Promise<TranscriptItem[]>,
  pick: (items: TranscriptItem[]) => T[],
): { state: ReadState; items: T[]; reload: () => void } {
  const [reading, setReading] = useState<Reading<T>>(UNREAD);
  const reloadRef = useRef<(() => void) | undefined>(undefined);
  const reload = useCallback(() => reloadRef.current?.(), []);
  const watched = JSON.stringify([waiting, sessionId]);
  const [readingFor, setReadingFor] = useState(watched);
  if (readingFor !== watched) {
    setReadingFor(watched);
    setReading(UNREAD);
  }

  useEffect(() => {
    if (!waiting) return;
    let active = true;
    let loading = false;
    let again = false;
    let timer: number | undefined;
    const load = async (): Promise<void> => {
      window.clearTimeout(timer);
      if (loading) {
        again = true;
        return;
      }
      loading = true;
      const found = await read(sessionId).then(pick, () => undefined);
      loading = false;
      if (!active) return;
      setReading((current) => {
        if (!found) return current.state === "loading" ? { state: "failed", items: [] } : current;
        return current.state === "ready" && transcriptItemsEqual(current.items, found)
          ? current
          : { state: "ready", items: found };
      });
      if (again) {
        again = false;
        void load();
      } else if (!document.hidden) {
        timer = window.setTimeout(() => void load(), PENDING_POLL_MS);
      }
    };
    const refresh = (): void => {
      if (!document.hidden) void load();
    };
    reloadRef.current = () => void load();
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    void load();
    return () => {
      active = false;
      reloadRef.current = undefined;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [waiting, read, pick, sessionId]);

  const items = waiting ? reading.items.filter((item) => item.sessionId === sessionId) : [];
  return { state: reading.state, items, reload };
}
