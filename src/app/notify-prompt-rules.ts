import type { NotificationCategory, NotificationPreferences } from "../../shared/agent-contract";

/*
 * The offer to turn notifications on, made once when a first task starts. Adapted from OpenBot
 * (https://github.com/CopilotKit/openbot), MIT License, Copyright (c) 2026 CopilotKit
 * (notifications/notify-prompt.tsx): the moment a notification is plainly useful is when something is
 * already working for the person, and an answer, either way, is the last time they are asked.
 */

export const NOTIFY_PROMPT_CATEGORIES: readonly NotificationCategory[] = ["completed", "permission", "failed"];

export type NotifyPromptAnswer = "enabled" | "later";

export function parseNotifyPromptAnswer(raw: string | null | undefined): NotifyPromptAnswer | null {
  return raw === "enabled" || raw === "later" ? raw : null;
}

export function notificationsOn(preferences: NotificationPreferences): boolean {
  return NOTIFY_PROMPT_CATEGORIES.every((category) => preferences[category].enabled);
}

export function withNotificationsOn(preferences: NotificationPreferences): NotificationPreferences {
  if (notificationsOn(preferences)) return preferences;
  const next = { ...preferences };
  for (const category of NOTIFY_PROMPT_CATEGORIES) {
    next[category] = { ...preferences[category], enabled: true };
  }
  return next;
}

export function notifyPromptShowing(state: { armed: boolean; answered: NotifyPromptAnswer | null }): boolean {
  return state.armed && state.answered === null;
}
