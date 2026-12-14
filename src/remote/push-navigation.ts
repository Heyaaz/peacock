import { useEffect } from "react";


export const OPEN_SESSION_MESSAGE = "peacock:open-session";

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/u;

export function readSessionFromHash(hash: string): string | null {
  const value = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!value) return null;
  const sessionId = new URLSearchParams(value).get("session");
  return sessionId && SESSION_ID.test(sessionId) ? sessionId : null;
}

export function useRemotePushNavigation(
  open: ((sessionId: string) => void) | undefined,
  source: EventTarget | null | undefined = typeof navigator === "undefined" ? undefined : navigator.serviceWorker,
): void {
  useEffect(() => {
    if (!open) return;
    const fromHash = readSessionFromHash(window.location.hash);
    if (fromHash) {
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      open(fromHash);
    }
    if (!source) return;
    const onMessage = (event: Event): void => {
      const data = (event as MessageEvent).data as { type?: unknown; sessionId?: unknown } | null;
      if (data?.type !== OPEN_SESSION_MESSAGE || typeof data.sessionId !== "string") return;
      if (SESSION_ID.test(data.sessionId)) open(data.sessionId);
    };
    source.addEventListener("message", onMessage);
    (source as { startMessages?: () => void }).startMessages?.();
    return () => source.removeEventListener("message", onMessage);
  }, [open, source]);
}
