export interface CompositionAwareSender {
  send(data: string): void;
  dispose(): void;
}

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
