/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../backend/types";
import { LONG_TASK_MS, STAR_ON_GITHUB } from "./nudge-rules";
import {
  forgetNudgeState,
  getNudgeSnapshot,
  noteNudgeActiveDay,
} from "./nudge-store";
import { forgetNotifyPromptState, getNotifyPromptSnapshot } from "./notify-prompt-store";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "../../shared/agent-contract";
import { useTurnNudges } from "./use-turn-nudges";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const START = Date.parse("2026-12-01T12:00:00Z");
const DAY = 86_400_000;

let root: Root | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START + 3 * DAY);
  window.localStorage.clear();
  forgetNudgeState();
  forgetNotifyPromptState();
  // Three days of use already: only the turn decides.
  for (let day = 0; day < 3; day += 1) noteNudgeActiveDay(START + day * DAY);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.useRealTimers();
  window.localStorage.clear();
  forgetNudgeState();
  forgetNotifyPromptState();
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = undefined;
  vi.unstubAllGlobals();
});

/** A desktop window whose host holds the three notifications on or off, and the OS permission as asked. */
function desktopWithNotifications(allOnAndAllowed: boolean): void {
  const preferences = structuredClone(DEFAULT_NOTIFICATION_PREFERENCES);
  if (!allOnAndAllowed) preferences.completed.enabled = false;
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = {
    settings: {
      setNotificationPreferences: vi.fn(),
      getPreferences: vi.fn().mockResolvedValue({ notificationPreferences: preferences }),
    },
  };
  vi.stubGlobal("Notification", { permission: allOnAndAllowed ? "granted" : "default" });
}

/** Lets the offer's read of the host's preferences finish. */
function flush(): Promise<void> {
  return act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function row(status: AgentSession["status"]): AgentSession {
  return { id: "s", status } as AgentSession;
}

async function mountHook() {
  const seen: { finished?: (sessionId: string) => void } = {};
  function Harness({ sessions }: { sessions: AgentSession[] }) {
    const finished = useTurnNudges(sessions);
    useEffect(() => {
      seen.finished = finished;
    });
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = (sessions: AgentSession[]) =>
    act(async () => {
      root!.render(createElement(Harness, { sessions }));
    });
  return { seen, render };
}

describe("useTurnNudges", () => {
  it("arms the nudge when a long turn completes", async () => {
    const { seen, render } = await mountHook();
    await render([row("running")]);

    vi.setSystemTime(Date.now() + LONG_TASK_MS + 1_000);
    await render([row("idle")]);
    act(() => seen.finished!("s"));

    expect(getNudgeSnapshot().armed).toBe(STAR_ON_GITHUB);
  });

  it("does not for a short turn", async () => {
    const { seen, render } = await mountHook();
    await render([row("running")]);

    vi.setSystemTime(Date.now() + 60_000);
    await render([row("idle")]);
    act(() => seen.finished!("s"));

    expect(getNudgeSnapshot().armed).toBeNull();
  });

  it("does not for a turn it never saw start", async () => {
    const { seen, render } = await mountHook();
    await render([row("idle")]);

    act(() => seen.finished!("s"));

    expect(getNudgeSnapshot().armed).toBeNull();
  });

  it("takes the nudge back when a turn fails after the win", async () => {
    const { seen, render } = await mountHook();
    await render([row("running")]);
    vi.setSystemTime(Date.now() + LONG_TASK_MS + 1_000);
    await render([row("idle")]);
    act(() => seen.finished!("s"));
    expect(getNudgeSnapshot().armed).toBe(STAR_ON_GITHUB);

    await render([row("running")]);
    await render([row("failed")]);

    expect(getNudgeSnapshot().armed).toBeNull();
  });

  it("brings up the offer to turn notifications on when a turn starts in a desktop window", async () => {
    desktopWithNotifications(false);
    const { render } = await mountHook();
    await render([row("idle")]);
    expect(getNotifyPromptSnapshot().armed).toBe(false);

    await render([row("running")]);
    await flush();

    expect(getNotifyPromptSnapshot().armed).toBe(true);
  });

  it("does not bring it up when the notifications are on and allowed already", async () => {
    desktopWithNotifications(true);
    const { render } = await mountHook();
    await render([row("running")]);
    await flush();

    expect(getNotifyPromptSnapshot().armed).toBe(false);
    expect(getNotifyPromptSnapshot().answered).toBe("enabled");
  });

  it("does not make the offer in a window with no desktop host", async () => {
    const { render } = await mountHook();
    await render([row("running")]);
    await flush();
    expect(getNotifyPromptSnapshot().armed).toBe(false);
  });

  it("counts a turn that ran as a day of use", async () => {
    forgetNudgeState();
    window.localStorage.clear();
    const { render } = await mountHook();
    expect(getNudgeSnapshot().activeDays).toEqual([]);

    await render([row("running")]);

    expect(getNudgeSnapshot().activeDays).toEqual(["2026-12-04"]);
    // Not a win by itself.
    expect(getNudgeSnapshot().armed).toBeNull();
  });
});
