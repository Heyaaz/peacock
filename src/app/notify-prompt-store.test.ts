/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences } from "../../shared/agent-contract";
import {
  answerNotifyPrompt,
  armNotifyPrompt,
  forgetNotifyPromptState,
  getNotifyPromptSnapshot,
  notificationBridge,
  subscribeNotifyPrompt,
} from "./notify-prompt-store";

type Desktop = { settings?: { setNotificationPreferences: () => void; getPreferences?: () => Promise<unknown> } };

function allOn(): NotificationPreferences {
  return structuredClone(DEFAULT_NOTIFICATION_PREFERENCES);
}

function someOff(): NotificationPreferences {
  const next = allOn();
  next.permission.enabled = false;
  return next;
}

/** A desktop window whose host holds these preferences. */
function desktop(preferences: NotificationPreferences | undefined = someOff()): ReturnType<typeof vi.fn> {
  const getPreferences = vi.fn().mockResolvedValue({ notificationPreferences: preferences });
  (window as { agentControlDesktop?: Desktop }).agentControlDesktop = {
    settings: { setNotificationPreferences: vi.fn(), getPreferences },
  };
  return getPreferences;
}

function permission(value: NotificationPermission | undefined): void {
  if (value === undefined) vi.stubGlobal("Notification", undefined);
  else vi.stubGlobal("Notification", { permission: value });
}

beforeEach(() => {
  window.localStorage.clear();
  forgetNotifyPromptState();
  desktop();
  permission("granted");
});

afterEach(() => {
  window.localStorage.clear();
  forgetNotifyPromptState();
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = undefined;
  vi.unstubAllGlobals();
});

describe("notify prompt store", () => {
  it("starts unarmed and unanswered", () => {
    expect(getNotifyPromptSnapshot()).toEqual({ answered: null, armed: false });
  });

  it("is armed by a task starting, and tells its listeners", async () => {
    const listener = vi.fn();
    const stop = subscribeNotifyPrompt(listener);
    await armNotifyPrompt();
    expect(getNotifyPromptSnapshot().armed).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    // Armed already: nothing more to say, and the host is not asked again.
    await armNotifyPrompt();
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
  });

  it("is not armed in a window with no notifications of its own to turn on", async () => {
    (window as { agentControlDesktop?: unknown }).agentControlDesktop = undefined;
    expect(notificationBridge()).toBeUndefined();
    await armNotifyPrompt();
    expect(getNotifyPromptSnapshot().armed).toBe(false);
  });

  it("saves the answer whichever way it was given, and never arms again", async () => {
    await armNotifyPrompt();
    answerNotifyPrompt("later");
    expect(getNotifyPromptSnapshot()).toEqual({ answered: "later", armed: false });
    expect(window.localStorage.getItem("peacock.notifyPrompt.answered")).toBe("later");

    await armNotifyPrompt();
    expect(getNotifyPromptSnapshot().armed).toBe(false);

    // A new page reads the answer back.
    forgetNotifyPromptState();
    expect(getNotifyPromptSnapshot().answered).toBe("later");
    await armNotifyPrompt();
    expect(getNotifyPromptSnapshot().armed).toBe(false);
  });

  it("keeps an answer in memory when storage refuses it", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    await armNotifyPrompt();
    answerNotifyPrompt("enabled");
    expect(getNotifyPromptSnapshot()).toEqual({ answered: "enabled", armed: false });
    setItem.mockRestore();
  });

  it("is answered here when another window answers it", async () => {
    const stop = subscribeNotifyPrompt(() => undefined);
    await armNotifyPrompt();
    window.localStorage.setItem("peacock.notifyPrompt.answered", "enabled");
    window.dispatchEvent(new StorageEvent("storage", { key: "peacock.notifyPrompt.answered" }));
    expect(getNotifyPromptSnapshot()).toEqual({ answered: "enabled", armed: false });
    stop();
  });

  it("ignores another window's change to something else", async () => {
    const stop = subscribeNotifyPrompt(() => undefined);
    await armNotifyPrompt();
    window.dispatchEvent(new StorageEvent("storage", { key: "peacock.nudges.dismissed" }));
    expect(getNotifyPromptSnapshot()).toEqual({ answered: null, armed: true });
    stop();
  });
});

describe("whether a task starting brings the offer up", () => {
  it("offers it when one of the three notifications is off, whatever the permission", async () => {
    for (const value of ["granted", "denied", "default", undefined] as const) {
      forgetNotifyPromptState();
      permission(value);
      await armNotifyPrompt();
      expect(getNotifyPromptSnapshot().armed, String(value)).toBe(true);
    }
  });

  it("offers it when all three are on but the window was never asked for permission", async () => {
    desktop(allOn());
    permission("default");
    await armNotifyPrompt();
    expect(getNotifyPromptSnapshot()).toEqual({ answered: null, armed: true });
  });

  it("records it as answered, without a card, when all three are on and permission is granted", async () => {
    desktop(allOn());
    permission("granted");
    const listener = vi.fn();
    const stop = subscribeNotifyPrompt(listener);
    await armNotifyPrompt();
    stop();
    expect(getNotifyPromptSnapshot()).toEqual({ answered: "enabled", armed: false });
    expect(window.localStorage.getItem("peacock.notifyPrompt.answered")).toBe("enabled");
    // Never armed on the way: the card was not drawn even for a moment.
    expect(listener).toHaveBeenCalledTimes(1);

    // And the next task has nothing to ask.
    await armNotifyPrompt();
    expect(getNotifyPromptSnapshot().armed).toBe(false);
  });

  it("does neither when all three are on but permission is refused or cannot be told", async () => {
    desktop(allOn());
    for (const value of ["denied", undefined] as const) {
      permission(value);
      await armNotifyPrompt();
      expect(getNotifyPromptSnapshot(), String(value)).toEqual({ answered: null, armed: false });
      expect(window.localStorage.getItem("peacock.notifyPrompt.answered")).toBeNull();
    }
  });

  it("reads the host's saved preferences, and only once for tasks that start together", async () => {
    const getPreferences = desktop(someOff());
    await Promise.all([armNotifyPrompt(), armNotifyPrompt(), armNotifyPrompt()]);
    expect(getPreferences).toHaveBeenCalledTimes(1);
    expect(getNotifyPromptSnapshot().armed).toBe(true);
  });

  it("makes no offer when the host's preferences cannot be read", async () => {
    const getPreferences = desktop();
    getPreferences.mockRejectedValue(new Error("host busy"));
    await armNotifyPrompt();
    expect(getNotifyPromptSnapshot()).toEqual({ answered: null, armed: false });
    // And it asks again at the next task.
    getPreferences.mockResolvedValue({ notificationPreferences: someOff() });
    await armNotifyPrompt();
    expect(getNotifyPromptSnapshot().armed).toBe(true);
  });

  it("fills a preference record the host sent incompletely from the defaults", async () => {
    // The defaults have all three on, so only the permission decides.
    desktop({} as NotificationPreferences);
    permission("granted");
    await armNotifyPrompt();
    expect(getNotifyPromptSnapshot().answered).toBe("enabled");
  });

  it("does not arm over an answer that arrived while the host was being asked", async () => {
    const getPreferences = desktop(someOff());
    getPreferences.mockImplementation(async () => {
      window.localStorage.setItem("peacock.notifyPrompt.answered", "later");
      answerNotifyPrompt("later");
      return { notificationPreferences: someOff() };
    });
    await armNotifyPrompt();
    expect(getNotifyPromptSnapshot()).toEqual({ answered: "later", armed: false });
  });
});
