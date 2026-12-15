import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { SessionShortcut } from "../../shared/settings-ipc";
import { sessionShortcutForDeepLink, type DirectoryCheck } from "./native-deep-link";

export const DESKTOP_EVENT = "native:desktop";

export type NativeDesktopEvent =
  | { type: "deepLink"; url: string }
  | { type: "sessionShortcut"; shortcut: SessionShortcut }
  | { type: "cycleEffort" }
  | { type: "abortRun" };

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseShortcut(value: unknown): SessionShortcut | undefined {
  const shortcut = record(value);
  if (!shortcut) return undefined;
  switch (shortcut.type) {
    case "new": {
      const prefill = record(shortcut.prefill);
      return prefill
        ? { type: "new", prefill: prefill as NonNullable<Extract<SessionShortcut, { type: "new" }>["prefill"]> }
        : { type: "new" };
    }
    case "open":
      return typeof shortcut.sessionId === "string" && shortcut.sessionId
        ? { type: "open", sessionId: shortcut.sessionId }
        : undefined;
    case "select":
      return typeof shortcut.index === "number" && Number.isInteger(shortcut.index) && shortcut.index >= 0
        ? { type: "select", index: shortcut.index }
        : undefined;
    case "abort":
    case "inbox":
    case "browser":
      return { type: shortcut.type };
    default:
      return undefined;
  }
}

export function parseDesktopEvent(value: unknown): NativeDesktopEvent | undefined {
  const event = record(value);
  if (!event) return undefined;
  switch (event.type) {
    case "deepLink":
      return typeof event.url === "string" && event.url ? { type: "deepLink", url: event.url } : undefined;
    case "sessionShortcut": {
      const shortcut = parseShortcut(event.shortcut);
      return shortcut ? { type: "sessionShortcut", shortcut } : undefined;
    }
    case "cycleEffort":
      return { type: "cycleEffort" };
    case "abortRun":
      return { type: "abortRun" };
    default:
      return undefined;
  }
}

export interface SessionShortcutHub {
  publish(shortcut: SessionShortcut): void;
  subscribe(listener: (shortcut: SessionShortcut) => void): () => void;
}

export function createSessionShortcutHub(): SessionShortcutHub {
  const listeners = new Set<(shortcut: SessionShortcut) => void>();
  const unheard: SessionShortcut[] = [];
  return {
    publish(shortcut) {
      if (listeners.size === 0) {
        unheard.push(shortcut);
        return;
      }
      for (const listener of [...listeners]) listener(shortcut);
    },
    subscribe(listener) {
      listeners.add(listener);
      for (const shortcut of unheard.splice(0)) listener(shortcut);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export interface DesktopEventHandlers {
  sessionShortcut(shortcut: SessionShortcut): void;
  cycleEffort(): void;
  abortRun(): void;
}

export interface DesktopEventOptions {
  handlers: DesktopEventHandlers;
  isDirectory: DirectoryCheck;
  listenNative?: (handler: (payload: unknown) => void) => Promise<UnlistenFn>;
  invokeNative?: typeof invoke;
  onError?: (error: unknown) => void;
}

function defaultListen(handler: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>(DESKTOP_EVENT, (event) => handler(event.payload));
}

export function nativeDirectoryCheck(invokeNative: typeof invoke = invoke): DirectoryCheck {
  return async (candidate) => {
    if (!candidate.startsWith("/")) return false;
    if (candidate.split("/").some((segment) => segment.toLowerCase().endsWith(".asar"))) return false;
    const info = await invokeNative<unknown>("native_path_info", { paths: [candidate] });
    const first = Array.isArray(info) ? record(info[0]) : undefined;
    return first?.kind === "dir";
  };
}

export async function startDesktopEvents(options: DesktopEventOptions): Promise<UnlistenFn> {
  const listenNative = options.listenNative ?? defaultListen;
  const invokeNative = options.invokeNative ?? invoke;
  const onError =
    options.onError ?? ((error: unknown) => console.error("Desktop event failed", error));
  let queue: Promise<void> = Promise.resolve();
  const dispatch = async (raw: unknown): Promise<void> => {
    const event = parseDesktopEvent(raw);
    if (!event) return;
    try {
      if (event.type === "deepLink") {
        const shortcut = await sessionShortcutForDeepLink(event.url, options.isDirectory);
        if (shortcut) options.handlers.sessionShortcut(shortcut);
      } else if (event.type === "sessionShortcut") {
        options.handlers.sessionShortcut(event.shortcut);
      } else if (event.type === "cycleEffort") {
        options.handlers.cycleEffort();
      } else {
        options.handlers.abortRun();
      }
    } catch (error) {
      onError(error);
    }
  };
  const enqueue = (raw: unknown): void => {
    queue = queue.then(() => dispatch(raw));
  };
  const stop = await listenNative(enqueue);
  const pending = await invokeNative<unknown>("native_desktop_ready", {}).catch((error: unknown) => {
    stop();
    throw error;
  });
  if (Array.isArray(pending)) for (const raw of pending) enqueue(raw);
  return stop;
}
