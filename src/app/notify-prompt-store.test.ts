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

/** A desktop window whose host holds these preferences. */
function desktop(preferences: NotificationPreferences = allOn()): ReturnType<typeof vi.fn> {
  const getPreferences = vi.fn().mockResolvedValue({ notificationPreferences: preferences });
  (window as { agentControlDesktop?: Desktop }).agentControlDesktop = {
    settings: { setNotificationPreferences: vi.fn(), getPreferences },
  };
  return getPreferences;
}

beforeEach(() => {
  window.localStorage.clear();
  forgetNotifyPromptState();
  desktop();
  // The desktop window has no permission handler, so it always reads granted.
  vi.stubGlobal("Notification", { permission: "granted" });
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

  it("is armed by a task starting, and tells its listeners", () => {
    const listener = vi.fn();
    const stop = subscribeNotifyPrompt(listener);
    armNotifyPrompt();
    expect(getNotifyPromptSnapshot().armed).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    // Armed already: nothing more to say.
    armNotifyPrompt();
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
  });

  it("is armed on the first task even with the notifications on and permission granted", () => {
    // The defaults have all three on and the desktop window reads "granted" whatever macOS was
    // asked, so neither is a reason to skip the offer: only an answer is.
    armNotifyPrompt();
    expect(getNotifyPromptSnapshot()).toEqual({ answered: null, armed: true });
    expect(window.localStorage.getItem("peacock.notifyPrompt.answered")).toBeNull();
  });

  it("does not look at the host's preferences or the window's permission", () => {
    const getPreferences = desktop(allOn());
    vi.stubGlobal("Notification", { get permission() { throw new Error("not read"); } });
    armNotifyPrompt();
    expect(getPreferences).not.toHaveBeenCalled();
    expect(getNotifyPromptSnapshot().armed).toBe(true);
  });

  it("is not armed in a window with no notifications of its own to turn on", () => {
    (window as { agentControlDesktop?: unknown }).agentControlDesktop = undefined;
    expect(notificationBridge()).toBeUndefined();
    armNotifyPrompt();
    expect(getNotifyPromptSnapshot().armed).toBe(false);
  });

  it("saves the answer whichever way it was given, and never arms again", () => {
    armNotifyPrompt();
    answerNotifyPrompt("later");
    expect(getNotifyPromptSnapshot()).toEqual({ answered: "later", armed: false });
    expect(window.localStorage.getItem("peacock.notifyPrompt.answered")).toBe("later");

    armNotifyPrompt();
    expect(getNotifyPromptSnapshot().armed).toBe(false);

    // A new page reads the answer back.
    forgetNotifyPromptState();
    expect(getNotifyPromptSnapshot().answered).toBe("later");
    armNotifyPrompt();
    expect(getNotifyPromptSnapshot().armed).toBe(false);
  });

  it("keeps an answer in memory when storage refuses it", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    armNotifyPrompt();
    answerNotifyPrompt("enabled");
    expect(getNotifyPromptSnapshot()).toEqual({ answered: "enabled", armed: false });
    setItem.mockRestore();
  });

  it("is answered here when another window answers it", () => {
    const stop = subscribeNotifyPrompt(() => undefined);
    armNotifyPrompt();
    window.localStorage.setItem("peacock.notifyPrompt.answered", "enabled");
    window.dispatchEvent(new StorageEvent("storage", { key: "peacock.notifyPrompt.answered" }));
    expect(getNotifyPromptSnapshot()).toEqual({ answered: "enabled", armed: false });
    stop();
  });

  it("ignores another window's change to something else", () => {
    const stop = subscribeNotifyPrompt(() => undefined);
    armNotifyPrompt();
    window.dispatchEvent(new StorageEvent("storage", { key: "peacock.nudges.dismissed" }));
    expect(getNotifyPromptSnapshot()).toEqual({ answered: null, armed: true });
    stop();
  });
});
