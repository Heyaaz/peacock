import { useSyncExternalStore } from "react";
import type { SettingsDesktopBridge } from "../../shared/agent-contract";
import { parseNotifyPromptAnswer, type NotifyPromptAnswer } from "./notify-prompt-rules";

/**
 * Where the offer to turn notifications on keeps its answer, and whether a task has brought it up.
 *
 * The answer is kept in the window's storage like the one-time nudges (`nudge-store.ts`): saved
 * whichever way it was given, and never asked again. Storage that cannot be read or written leaves
 * it in memory for this page's life. A task starting arms the card; an unanswered card is armed again
 * by the next task after a restart.
 */

const ANSWER_KEY = "peacock.notifyPrompt.answered";

export interface NotifyPromptSnapshot {
  answered: NotifyPromptAnswer | null;
  /** A task has started and the card has not been answered. */
  armed: boolean;
}

/**
 * The desktop host's settings bridge, when it can save notification preferences. A plain browser
 * window (the remote client) has none: there is nothing there to turn on.
 */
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

/** Another window of the same app answering the card answers it here too. */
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

/** For tests: a fresh page that reads storage again. */
export function forgetNotifyPromptState(): void {
  snapshot = undefined;
  for (const listener of listeners) listener();
}

/**
 * A task has started, which is when a notification becomes useful. Brings the card up unless it was
 * answered, or this window has no notifications of its own to turn on.
 *
 * Whether the notifications are on already, or the window's `Notification.permission`, is not asked:
 * the preferences default to on, and the desktop window reads "granted" whatever macOS has been
 * asked, so neither says that this person has been offered anything. Only an answer does.
 */
export function armNotifyPrompt(): void {
  if (!notificationBridge()) return;
  const current = getNotifyPromptSnapshot();
  if (current.answered !== null || current.armed) return;
  update({ armed: true });
}

/** Any answer to the card: saved, and never asked again. */
export function answerNotifyPrompt(answer: NotifyPromptAnswer): void {
  try {
    storage()?.setItem(ANSWER_KEY, answer);
  } catch {
    // Kept in memory for this page only.
  }
  update({ answered: answer, armed: false });
}

export function useNotifyPromptSnapshot(): NotifyPromptSnapshot {
  return useSyncExternalStore(subscribeNotifyPrompt, getNotifyPromptSnapshot, getNotifyPromptSnapshot);
}
