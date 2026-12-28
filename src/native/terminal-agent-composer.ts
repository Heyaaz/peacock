export type TerminalDraftSource = "chat" | "composing";

const COMPOSED_SETTLE_MS = 500;

const active = new Map<string, Set<TerminalDraftSource>>();
const settling = new Map<string, ReturnType<typeof setTimeout>>();
const listeners = new Set<(sessionId: string) => void>();

function apply(sessionId: string, source: TerminalDraftSource, on: boolean): void {
  const sources = active.get(sessionId) ?? new Set<TerminalDraftSource>();
  const before = sources.size > 0;
  if (on) sources.add(source);
  else sources.delete(source);
  if (sources.size > 0) active.set(sessionId, sources);
  else active.delete(sessionId);
  if (before !== sources.size > 0) for (const listener of [...listeners]) listener(sessionId);
}

export function setTerminalDraft(sessionId: string, source: TerminalDraftSource, on: boolean): void {
  const key = `${source}:${sessionId}`;
  clearTimeout(settling.get(key));
  settling.delete(key);
  if (on || source !== "composing") {
    apply(sessionId, source, on);
    return;
  }
  if (!active.get(sessionId)?.has(source)) return;
  settling.set(
    key,
    setTimeout(() => {
      settling.delete(key);
      apply(sessionId, source, false);
    }, COMPOSED_SETTLE_MS),
  );
}

export function terminalDraftActive(sessionId: string): boolean {
  return active.has(sessionId);
}

export function onTerminalDraftChange(listener: (sessionId: string) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function followTerminalComposition(host: HTMLElement, sessionId: () => string | undefined): () => void {
  let composing: string | undefined;
  const end = (): void => {
    if (composing) setTerminalDraft(composing, "composing", false);
    composing = undefined;
  };
  const start = (): void => {
    end();
    composing = sessionId();
    if (composing) setTerminalDraft(composing, "composing", true);
  };
  host.addEventListener("compositionstart", start);
  host.addEventListener("compositionend", end);
  return () => {
    host.removeEventListener("compositionstart", start);
    host.removeEventListener("compositionend", end);
    end();
  };
}
