/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  type NotificationPreferences,
  type SettingsDesktopBridge,
} from "../../shared/agent-contract";
import { NudgeCard } from "./nudge-card";
import { STAR_ON_GITHUB } from "./nudge-rules";
import { forgetNudgeState, noteNudgeActiveDay, noteNudgeWin } from "./nudge-store";
import { NotifyPromptCard } from "./notify-prompt-card";
import { armNotifyPrompt, forgetNotifyPromptState, getNotifyPromptSnapshot } from "./notify-prompt-store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  window.localStorage.clear();
  forgetNotifyPromptState();
  forgetNudgeState();
  // A desktop window whose host has the notifications off, so the offer has something to do.
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = {
    settings: {
      setNotificationPreferences: vi.fn(),
      getPreferences: vi.fn().mockResolvedValue({ notificationPreferences: off() }),
    },
  };
  vi.stubGlobal("Notification", { permission: "default" });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  window.localStorage.clear();
  forgetNotifyPromptState();
  forgetNudgeState();
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = undefined;
  vi.unstubAllGlobals();
});

/** A task starts: the offer is decided and, here, brought up. */
function arm(): Promise<void> {
  return act(async () => {
    await armNotifyPrompt();
  });
}

function bridge(save: (value: NotificationPreferences) => Promise<NotificationPreferences>): SettingsDesktopBridge {
  return { setNotificationPreferences: vi.fn(save) } as unknown as SettingsDesktopBridge;
}

function off(): NotificationPreferences {
  const next = structuredClone(DEFAULT_NOTIFICATION_PREFERENCES);
  next.completed.enabled = false;
  next.permission.enabled = false;
  next.failed.enabled = false;
  return next;
}

async function mount(...nodes: ReturnType<typeof createElement>[]): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement("div", null, ...nodes));
  });
  return host;
}

function card(): HTMLElement | null {
  return host!.querySelector("[data-notify-prompt]");
}

function press(label: string): Promise<void> {
  const button = [...host!.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
  if (!button) throw new Error(`no button ${label}`);
  return act(async () => button.click());
}

describe("NotifyPromptCard", () => {
  it("draws nothing until a task has started", async () => {
    await mount(createElement(NotifyPromptCard, { preferences: off() }));
    expect(card()).toBeNull();
    await arm();
    expect(card()).not.toBeNull();
    expect(card()!.textContent).toContain("알림으로 알려 드릴까요?");
  });

  it("is never drawn when the notifications are on and allowed already", async () => {
    (window as { agentControlDesktop?: unknown }).agentControlDesktop = {
      settings: {
        setNotificationPreferences: vi.fn(),
        getPreferences: vi.fn().mockResolvedValue({ notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES }),
      },
    };
    vi.stubGlobal("Notification", { permission: "granted" });
    await mount(createElement(NotifyPromptCard, { preferences: DEFAULT_NOTIFICATION_PREFERENCES }));
    await arm();
    expect(card()).toBeNull();
    expect(getNotifyPromptSnapshot().answered).toBe("enabled");
  });

  it("draws nothing in a window that has no desktop host", async () => {
    (window as { agentControlDesktop?: unknown }).agentControlDesktop = undefined;
    await mount(createElement(NotifyPromptCard, { preferences: off() }));
    await arm();
    expect(card()).toBeNull();
  });

  it("turns the three notifications on, shows the sample, and is answered for good", async () => {
    const saved = vi.fn();
    const sample = vi.fn().mockResolvedValue(true);
    const host_ = bridge(async (value) => value);
    await mount(createElement(NotifyPromptCard, { preferences: off(), onSaved: saved, bridge: host_, sample }));
    await arm();

    await press("알림 켜기");

    const sent = vi.mocked(host_.setNotificationPreferences).mock.calls[0]![0];
    expect(sent.completed.enabled && sent.permission.enabled && sent.failed.enabled).toBe(true);
    expect(saved).toHaveBeenCalledWith(sent);
    expect(sample).toHaveBeenCalledTimes(1);
    expect(card()).toBeNull();
    expect(getNotifyPromptSnapshot().answered).toBe("enabled");
    expect(window.localStorage.getItem("peacock.notifyPrompt.answered")).toBe("enabled");
  });

  it("only asks for permission when the notifications are on already", async () => {
    const host_ = bridge(async (value) => value);
    const sample = vi.fn().mockResolvedValue(true);
    await mount(
      createElement(NotifyPromptCard, { preferences: DEFAULT_NOTIFICATION_PREFERENCES, bridge: host_, sample }),
    );
    await arm();

    await press("알림 켜기");

    expect(host_.setNotificationPreferences).not.toHaveBeenCalled();
    expect(sample).toHaveBeenCalledTimes(1);
    expect(getNotifyPromptSnapshot().answered).toBe("enabled");
  });

  it("is answered by 나중에 without touching the settings or the OS", async () => {
    const host_ = bridge(async (value) => value);
    const sample = vi.fn();
    await mount(createElement(NotifyPromptCard, { preferences: off(), bridge: host_, sample }));
    await arm();

    await press("나중에");

    expect(host_.setNotificationPreferences).not.toHaveBeenCalled();
    expect(sample).not.toHaveBeenCalled();
    expect(card()).toBeNull();
    expect(getNotifyPromptSnapshot().answered).toBe("later");
    // Not asked again by the next task.
    await arm();
    expect(card()).toBeNull();
  });

  it("says why a failed save failed and stays, so it can be tried again", async () => {
    let fail = true;
    const host_ = bridge(async (value) => {
      if (fail) throw new Error("disk full");
      return value;
    });
    const sample = vi.fn().mockResolvedValue(true);
    await mount(createElement(NotifyPromptCard, { preferences: off(), bridge: host_, sample }));
    await arm();

    await press("알림 켜기");
    expect(host!.querySelector('[role="alert"]')?.textContent).toContain("disk full");
    expect(card()).not.toBeNull();
    expect(sample).not.toHaveBeenCalled();
    expect(getNotifyPromptSnapshot().answered).toBeNull();
    // The buttons work again after the failure.
    expect([...host!.querySelectorAll("button")].every((button) => !button.disabled)).toBe(true);

    fail = false;
    await press("알림 켜기");
    expect(card()).toBeNull();
    expect(getNotifyPromptSnapshot().answered).toBe("enabled");
  });

  it("is answered even when the sample notification fails", async () => {
    const sample = vi.fn().mockRejectedValue(new Error("no notification center"));
    await mount(
      createElement(NotifyPromptCard, {
        preferences: DEFAULT_NOTIFICATION_PREFERENCES,
        bridge: bridge(async (value) => value),
        sample,
      }),
    );
    await arm();
    await press("알림 켜기");
    expect(card()).toBeNull();
    expect(getNotifyPromptSnapshot().answered).toBe("enabled");
  });

  it("is reachable and operable by keyboard: two plain buttons, neither focused for the person", async () => {
    await mount(createElement(NotifyPromptCard, { preferences: off() }));
    await arm();
    const buttons = [...host!.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["나중에", "알림 켜기"]);
    expect(buttons.every((button) => button.type === "button" && button.tabIndex === 0)).toBe(true);
    // It must not take focus from the message box.
    expect(host!.contains(document.activeElement)).toBe(false);
  });
});

describe("the star nudge and the notification offer", () => {
  it("waits for the offer to be answered, so two cards never stack", async () => {
    await mount(createElement(NotifyPromptCard, { preferences: off() }), createElement(NudgeCard));
    await arm();
    const START = Date.parse("2026-12-01T12:00:00Z");
    await act(async () => {
      for (let day = 0; day < 3; day += 1) noteNudgeActiveDay(START + day * 86_400_000);
      noteNudgeWin("result_copied", START + 3 * 86_400_000);
    });
    expect(card()).not.toBeNull();
    expect(host!.querySelector("[data-nudge]")).toBeNull();

    await press("나중에");
    expect(card()).toBeNull();
    expect(host!.querySelector(`[data-nudge="${STAR_ON_GITHUB}"]`)).not.toBeNull();
  });
});
