import { useSyncExternalStore } from "react";
import { pastedTextBody, MAX_PASTED_TEXTS } from "../composer-paste";
import type { PastedText } from "../composer-paste";

const pastesBySession = new Map<string, readonly PastedText[]>();
const listeners = new Map<string, Set<() => void>>();
const NONE: readonly PastedText[] = [];

function publish(sessionId: string, pastes: readonly PastedText[]): void {
  if (pastes.length > 0) pastesBySession.set(sessionId, pastes);
  else pastesBySession.delete(sessionId);
  for (const listener of listeners.get(sessionId) ?? []) listener();
}

export function pastedTextsOf(sessionId: string): readonly PastedText[] {
  return pastesBySession.get(sessionId) ?? NONE;
}

export function addPastedText(sessionId: string, text: string): PastedText | undefined {
  const current = pastedTextsOf(sessionId);
  if (current.length >= MAX_PASTED_TEXTS) return undefined;
  const added = { id: `paste-${crypto.randomUUID()}`, text: pastedTextBody(text) };
  publish(sessionId, [...current, added]);
  return added;
}

export function takePastedText(sessionId: string, id: string): PastedText | undefined {
  const current = pastedTextsOf(sessionId);
  const taken = current.find((paste) => paste.id === id);
  if (!taken) return undefined;
  publish(
    sessionId,
    current.filter((paste) => paste.id !== id),
  );
  return taken;
}

export function setPastedTexts(sessionId: string, pastes: readonly PastedText[]): void {
  publish(sessionId, pastes.slice(0, MAX_PASTED_TEXTS));
}

export function clearPastedTexts(sessionId: string): void {
  if (pastesBySession.has(sessionId)) publish(sessionId, NONE);
}

export function subscribePastedTexts(sessionId: string, listener: () => void): () => void {
  const set = listeners.get(sessionId) ?? new Set<() => void>();
  set.add(listener);
  listeners.set(sessionId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) listeners.delete(sessionId);
  };
}

export function usePastedTexts(sessionId: string): readonly PastedText[] {
  return useSyncExternalStore(
    (listener) => subscribePastedTexts(sessionId, listener),
    () => pastedTextsOf(sessionId),
    () => pastedTextsOf(sessionId),
  );
}
