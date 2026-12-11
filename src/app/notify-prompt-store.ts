import { useSyncExternalStore } from "react";
import { parseNotificationPreferences, type SettingsDesktopBridge } from "../../shared/agent-contract";
import { notifyOffer, parseNotifyPromptAnswer, type NotifyPromptAnswer } from "./notify-prompt-rules";
import { notificationPermission } from "./notify-sample";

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

let arming = false;

/**
 * A task has started, which is when a notification becomes useful. Brings the card up only when it
 * has something to do (`notifyOffer`): one of the three notifications is off, or the window has not
 * been asked for permission yet. Notifications that are on and allowed are recorded as answered
 * without a card. Nothing happens when it was answered already, or this window has no notifications
 * of its own to turn on, or the host's preferences cannot be read.
 *
 * Reads the host's saved preferences rather than the window's copy, which holds the defaults until
 * the first load answers.
 */
export async function armNotifyPrompt(): Promise<void> {
  const bridge = notificationBridge();
  if (!bridge || typeof bridge.getPreferences !== "function" || arming) return;
  const before = getNotifyPromptSnapshot();
  if (before.answered !== null || before.armed) return;
  arming = true;
  try {
    const loaded = await bridge.getPreferences().catch(() => undefined);
    if (!loaded) return;
    const offer = notifyOffer({
      preferences: parseNotificationPreferences(loaded.notificationPreferences),
      permission: notificationPermission(),
    });
    // An answer can arrive while the host is being asked, from another window.
    const now = getNotifyPromptSnapshot();
    if (now.answered !== null || now.armed) return;
    if (offer === "offer") update({ armed: true });
    else if (offer === "already-on") answerNotifyPrompt("enabled");
  } finally {
    arming = false;
  }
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
