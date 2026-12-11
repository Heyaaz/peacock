import { useEffect, useState } from "react";

export type TerminalRendererKind = "xterm" | "ghostty-wasm";

const STORAGE_KEY = "peacock.terminalRenderer";
const EVENT_NAME = "peacock:terminal-renderer-change";

let cachedWebGL2Support: boolean | undefined;

/**
 * Checks whether the current browser/Electron renderer supports WebGL2,
 * which `libghostty WASM` (`@wterm/dom` WebGL renderer) requires.
 */
export function detectWebGL2Support(): boolean {
  if (cachedWebGL2Support !== undefined) return cachedWebGL2Support;
  if (typeof document === "undefined") {
    cachedWebGL2Support = false;
    return false;
  }
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2");
    cachedWebGL2Support = gl !== null;
    return cachedWebGL2Support;
  } catch {
    cachedWebGL2Support = false;
    return false;
  }
}

/** Resets cached WebGL2 detection (for unit tests). */
export function resetWebGL2SupportCache(): void {
  cachedWebGL2Support = undefined;
}

/** Default renderer: `ghostty-wasm` when WebGL2 is available, otherwise `xterm`. */
export function defaultTerminalRenderer(): TerminalRendererKind {
  return detectWebGL2Support() ? "ghostty-wasm" : "xterm";
}

export function readTerminalRenderer(): TerminalRendererKind {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "xterm" || raw === "ghostty-wasm") return raw;
    return defaultTerminalRenderer();
  } catch {
    return defaultTerminalRenderer();
  }
}

export function writeTerminalRenderer(kind: TerminalRendererKind): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, kind);
    window.dispatchEvent(new CustomEvent(EVENT_NAME, { detail: kind }));
  } catch {
    // ignore storage errors
  }
}

export function useTerminalRenderer(): [TerminalRendererKind, (kind: TerminalRendererKind) => void] {
  const [kind, setKind] = useState<TerminalRendererKind>(() => readTerminalRenderer());
  useEffect(() => {
    const handler = (event: Event): void => {
      const custom = event as CustomEvent<TerminalRendererKind>;
      setKind(custom.detail === "xterm" ? "xterm" : custom.detail === "ghostty-wasm" ? "ghostty-wasm" : defaultTerminalRenderer());
    };
    window.addEventListener(EVENT_NAME, handler);
    return () => window.removeEventListener(EVENT_NAME, handler);
  }, []);
  const update = (next: TerminalRendererKind): void => {
    setKind(next);
    writeTerminalRenderer(next);
  };
  return [kind, update];
}
