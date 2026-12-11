import type { NotificationCategory, NotificationPreferences } from "../../shared/agent-contract";

/*
 * The offer to turn notifications on, made once when a first task starts. Adapted from OpenBot
 * (https://github.com/CopilotKit/openbot), MIT License, Copyright (c) 2026 CopilotKit
 * (notifications/notify-prompt.tsx): the moment a notification is plainly useful is when something is
 * already working for the person, and an answer, either way, is the last time they are asked.
 */

/**
 * The notifications the card turns on: the three moments a person has walked away from a task and
 * wants to be called back. The incidental per-message ping keeps whatever the person set.
 */
export const NOTIFY_PROMPT_CATEGORIES: readonly NotificationCategory[] = ["completed", "permission", "failed"];

/** What the person did with the card. Either way it is not shown again. */
export type NotifyPromptAnswer = "enabled" | "later";

export function parseNotifyPromptAnswer(raw: string | null | undefined): NotifyPromptAnswer | null {
  return raw === "enabled" || raw === "later" ? raw : null;
}

/** Whether every notification the card is about is on. */
export function notificationsOn(preferences: NotificationPreferences): boolean {
  return NOTIFY_PROMPT_CATEGORIES.every((category) => preferences[category].enabled);
}

/**
 * The preferences with the card's categories on, their sounds left as they were. The very object it
 * was given when they all are on already, so a caller can tell there is nothing to save.
 */
export function withNotificationsOn(preferences: NotificationPreferences): NotificationPreferences {
  if (notificationsOn(preferences)) return preferences;
  const next = { ...preferences };
  for (const category of NOTIFY_PROMPT_CATEGORIES) {
    next[category] = { ...preferences[category], enabled: true };
  }
  return next;
}

/**
 * What a task starting should do about the offer:
 * - `offer`: some of the three are off, or the window has not been asked for permission yet, so
 *   there is something the card can do.
 * - `already-on`: all three are on and permission is granted. Nothing is left to ask, so the offer
 *   is recorded as answered without ever drawing the card.
 * - `none`: all three are on but permission is refused, or this window has no way to tell. The card
 *   cannot change either, and nothing is recorded, so Settings is still the place to look.
 *
 * `permission` is the window's `Notification.permission`; undefined when it has no such API.
 */
export type NotifyOffer = "offer" | "already-on" | "none";

export function notifyOffer(input: {
  preferences: NotificationPreferences;
  permission: NotificationPermission | undefined;
}): NotifyOffer {
  if (!notificationsOn(input.preferences) || input.permission === "default") return "offer";
  return input.permission === "granted" ? "already-on" : "none";
}

/** Whether the card is on screen: a task has started, and it has not been answered. */
export function notifyPromptShowing(state: { armed: boolean; answered: NotifyPromptAnswer | null }): boolean {
  return state.armed && state.answered === null;
}
