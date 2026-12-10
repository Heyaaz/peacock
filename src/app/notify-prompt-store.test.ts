/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answerNotifyPrompt,
  armNotifyPrompt,
  forgetNotifyPromptState,
  getNotifyPromptSnapshot,
  notificationBridge,
  subscribeNotifyPrompt,
} from "./notify-prompt-store";

function desktop(present: boolean): void {
  vi.stubGlobal("agentControlDesktop", present ? { settings: { setNotificationPreferences: vi.fn() } } : undefined);
  // The store reads the window's own property, which a stubbed global does not replace in happy-dom.
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = present
    ? { settings: { setNotificationPreferences: vi.fn() } }
    : undefined;
}

beforeEach(() => {
  window.localStorage.clear();
  forgetNotifyPromptState();
  desktop(true);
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

  it("is not armed in a window with no notifications of its own to turn on", () => {
    desktop(false);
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
