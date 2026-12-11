import { describe, expect, it } from "vitest";
import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences } from "../../shared/agent-contract";
import {
  NOTIFY_PROMPT_CATEGORIES,
  notificationsOn,
  notifyOffer,
  notifyPromptShowing,
  parseNotifyPromptAnswer,
  withNotificationsOn,
} from "./notify-prompt-rules";

function prefs(overrides: Partial<Record<keyof NotificationPreferences, boolean>>): NotificationPreferences {
  const next = structuredClone(DEFAULT_NOTIFICATION_PREFERENCES);
  for (const [key, enabled] of Object.entries(overrides)) {
    next[key as keyof NotificationPreferences].enabled = enabled;
  }
  return next;
}

describe("parseNotifyPromptAnswer", () => {
  it("accepts the two answers and nothing else", () => {
    expect(parseNotifyPromptAnswer("enabled")).toBe("enabled");
    expect(parseNotifyPromptAnswer("later")).toBe("later");
    expect(parseNotifyPromptAnswer("yes")).toBeNull();
    expect(parseNotifyPromptAnswer("")).toBeNull();
    expect(parseNotifyPromptAnswer(null)).toBeNull();
    expect(parseNotifyPromptAnswer(undefined)).toBeNull();
  });
});

describe("withNotificationsOn", () => {
  it("returns the same object when the three categories are on already", () => {
    expect(withNotificationsOn(DEFAULT_NOTIFICATION_PREFERENCES)).toBe(DEFAULT_NOTIFICATION_PREFERENCES);
    // The incidental ping is not part of the offer.
    const quiet = prefs({ message: false });
    expect(withNotificationsOn(quiet)).toBe(quiet);
  });

  it("turns on what was off and keeps sounds and the message ping as they were", () => {
    const before = prefs({ completed: false, failed: false, message: false });
    before.completed.sound = "Glass";
    const after = withNotificationsOn(before);
    expect(after).not.toBe(before);
    for (const category of NOTIFY_PROMPT_CATEGORIES) expect(after[category].enabled).toBe(true);
    expect(after.completed.sound).toBe("Glass");
    expect(after.message.enabled).toBe(false);
    // The input is not changed under its caller.
    expect(before.completed.enabled).toBe(false);
  });
});

describe("notificationsOn", () => {
  it("is about the three categories, not the incidental ping", () => {
    expect(notificationsOn(DEFAULT_NOTIFICATION_PREFERENCES)).toBe(true);
    expect(notificationsOn(prefs({ message: false }))).toBe(true);
    for (const category of NOTIFY_PROMPT_CATEGORIES) expect(notificationsOn(prefs({ [category]: false }))).toBe(false);
  });
});

describe("notifyOffer", () => {
  const on = DEFAULT_NOTIFICATION_PREFERENCES;
  const someOff = prefs({ failed: false });

  it("offers when something is off, whatever the permission", () => {
    for (const permission of ["granted", "denied", "default", undefined] as const) {
      expect(notifyOffer({ preferences: someOff, permission })).toBe("offer");
    }
  });

  it("offers when all are on but the window has not been asked", () => {
    expect(notifyOffer({ preferences: on, permission: "default" })).toBe("offer");
  });

  it("has nothing left to ask when all are on and permission is granted", () => {
    expect(notifyOffer({ preferences: on, permission: "granted" })).toBe("already-on");
  });

  it("leaves a refusal, and a window that cannot tell, alone", () => {
    expect(notifyOffer({ preferences: on, permission: "denied" })).toBe("none");
    expect(notifyOffer({ preferences: on, permission: undefined })).toBe("none");
  });
});

describe("notifyPromptShowing", () => {
  it("shows once armed, until answered", () => {
    expect(notifyPromptShowing({ armed: false, answered: null })).toBe(false);
    expect(notifyPromptShowing({ armed: true, answered: null })).toBe(true);
    expect(notifyPromptShowing({ armed: true, answered: "later" })).toBe(false);
    expect(notifyPromptShowing({ armed: true, answered: "enabled" })).toBe(false);
  });
});
