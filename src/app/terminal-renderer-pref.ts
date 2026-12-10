import { useEffect, useState } from "react";

export type TerminalRendererKind = "xterm" | "ghostty-wasm";

const STORAGE_KEY = "peacock.terminalRenderer";
const EVENT_NAME = "peacock:terminal-renderer-change";

export function readTerminalRenderer(): TerminalRendererKind {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return raw === "ghostty-wasm" ? "ghostty-wasm" : "xterm";
  } catch {
    return "xterm";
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
      setKind(custom.detail === "ghostty-wasm" ? "ghostty-wasm" : "xterm");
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
