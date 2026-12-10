/**
 * Sends the bytes of a terminal shortcut after any IME text the emulator is still committing.
 *
 * xterm.js (and wterm) send the text of a finished Hangul composition from a 0 ms timeout after
 * `compositionend`, so a shortcut written straight from `keydown` overtakes it: typing "ㅋㅋ" and
 * pressing Shift+Enter sent "ㅋ", the newline, then the second "ㅋ". This sender queues the bytes
 * and writes them from its own 0 ms timeout, scheduled after the emulator's: while a composition
 * is open it waits for `compositionend`, which reaches the host in the bubble phase after the
 * emulator's own textarea listener has queued its send.
 */
export interface CompositionAwareSender {
  send(data: string): void;
  dispose(): void;
}

/** How long a queued shortcut waits for a `compositionend` that never comes. */
const COMPOSITION_FALLBACK_MS = 150;

export function createCompositionAwareSender(
  host: HTMLElement,
  write: (data: string) => void,
  options: { fallbackMs?: number } = {},
): CompositionAwareSender {
  const fallbackMs = options.fallbackMs ?? COMPOSITION_FALLBACK_MS;
  let composing = false;
  let disposed = false;
  let queued: string[] = [];
  let fallback: ReturnType<typeof setTimeout> | undefined;

  const flushSoon = (): void => {
    setTimeout(() => {
      if (disposed) return;
      const out = queued;
      queued = [];
      for (const data of out) write(data);
    }, 0);
  };
  const clearFallback = (): void => {
    if (fallback === undefined) return;
    clearTimeout(fallback);
    fallback = undefined;
  };
  const onStart = (): void => {
    composing = true;
  };
  const onEnd = (): void => {
    composing = false;
    clearFallback();
    if (queued.length > 0) flushSoon();
  };
  host.addEventListener("compositionstart", onStart);
  host.addEventListener("compositionend", onEnd);

  return {
    send(data) {
      if (disposed) return;
      queued.push(data);
      if (!composing) {
        flushSoon();
        return;
      }
      fallback ??= setTimeout(() => {
        fallback = undefined;
        composing = false;
        flushSoon();
      }, fallbackMs);
    },
    dispose() {
      disposed = true;
      queued = [];
      clearFallback();
      host.removeEventListener("compositionstart", onStart);
      host.removeEventListener("compositionend", onEnd);
    },
  };
}
