import { useCallback, useRef, useState } from "react";

export type SendOutcome = "done" | "waiting" | "failed";

export function useSingleSend() {
  const active = useRef(new Set<string>());
  const [sending, setSending] = useState<ReadonlySet<string>>(() => new Set());
  const run = useCallback(async (sessionId: string, send: () => Promise<SendOutcome>): Promise<SendOutcome | undefined> => {
    if (active.current.has(sessionId)) return undefined;
    active.current.add(sessionId);
    setSending(new Set(active.current));
    try {
      return await send();
    } finally {
      active.current.delete(sessionId);
      setSending(new Set(active.current));
    }
  }, []);
  return { sending, run };
}
