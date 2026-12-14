import { useSyncExternalStore } from "react";
import type { SettingsDesktopBridge } from "../../shared/agent-contract";
import { parseNotifyPromptAnswer, type NotifyPromptAnswer } from "./notify-prompt-rules";


const ANSWER_KEY = "peacock.notifyPrompt.answered";

export interface NotifyPromptSnapshot {
  answered: NotifyPromptAnswer | null;
  armed: boolean;
}

export function notificationBridge(): SettingsDesktopBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const bridge = window.agentControlDesktop?.settings;
  return typeof bridge?.setNotificationPreferences === "function" ? bridge : undefined;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function loadAnswer(): NotifyPromptAnswer | null {
  try {
    return parseNotifyPromptAnswer(storage()?.getItem(ANSWER_KEY));
  } catch {
    return null;
  }
}

let snapshot: NotifyPromptSnapshot | undefined;
const listeners = new Set<() => void>();
let watchingStorage = false;

export function getNotifyPromptSnapshot(): NotifyPromptSnapshot {
  snapshot ??= { answered: loadAnswer(), armed: false };
  return snapshot;
}

function update(patch: Partial<NotifyPromptSnapshot>): void {
  snapshot = { ...getNotifyPromptSnapshot(), ...patch };
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
  if (event.key !== null && event.key !== ANSWER_KEY) return;
  const answered = loadAnswer();
  const current = getNotifyPromptSnapshot();
  if (answered === current.answered) return;
  update({ answered, armed: answered === null ? current.armed : false });
}

export function subscribeNotifyPrompt(listener: () => void): () => void {
  listeners.add(listener);
  if (!watchingStorage && typeof window !== "undefined") {
    watchingStorage = true;
    window.addEventListener("storage", onStorage);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && watchingStorage) {
      watchingStorage = false;
      window.removeEventListener("storage", onStorage);
    }
  };
}

export function forgetNotifyPromptState(): void {
  snapshot = undefined;
  for (const listener of listeners) listener();
}

export function armNotifyPrompt(): void {
  if (!notificationBridge()) return;
  const current = getNotifyPromptSnapshot();
  if (current.answered !== null || current.armed) return;
  update({ armed: true });
}

export function answerNotifyPrompt(answer: NotifyPromptAnswer): void {
  try {
    storage()?.setItem(ANSWER_KEY, answer);
  } catch {
  }
  update({ answered: answer, armed: false });
}

export function useNotifyPromptSnapshot(): NotifyPromptSnapshot {
  return useSyncExternalStore(subscribeNotifyPrompt, getNotifyPromptSnapshot, getNotifyPromptSnapshot);
}
