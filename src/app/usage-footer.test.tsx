/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelUsageReport } from "../../shared/model-usage";
import { setLanguageMode } from "../i18n";
import { UsageFooter, liveWindow, resetCountdown, ringWindows, usageLevel } from "./usage-footer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

const REPORT: ModelUsageReport = {
  readAt: "2026-12-03T10:30:00.000Z",
  sources: [
    {
      id: "claude",
      label: "Claude",
      rowKind: "account",
      recordedAt: new Date(Date.now() - 12 * 60_000).toISOString(),
      rows: [
        {
          label: "someone@example.com",
          windows: [
            { kind: "five_hour", remainingPercent: 54, resetsAt: new Date(Date.now() + 3 * 3_600_000).toISOString() },
            { kind: "weekly", remainingPercent: 5, resetsAt: new Date(Date.now() + 5 * 86_400_000).toISOString() },
            { kind: "scoped", label: "Fable", remainingPercent: 74 },
          ],
        },
      ],
    },
    {
      id: "codex",
      label: "Codex",
      rows: [
        {
          label: "Codex",
          windows: [
            { kind: "five_hour", remainingPercent: 78 },
            { kind: "weekly", remainingPercent: 32 },
          ],
        },
      ],
    },
    { id: "antigravity", label: "Antigravity", rows: [], note: "cli_missing" },
  ],
};

async function renderFooter(report: ModelUsageReport = REPORT) {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(UsageFooter, { bridge: { read: async () => report } }));
  });
  return container;
}

const ringOf = (container: HTMLElement, id: string) =>
  container.querySelector<HTMLElement>(`.usage-ring[data-source="${id}"]`);

const triggerOf = (container: HTMLElement, id: string) =>
  ringOf(container, id)!.closest<HTMLButtonElement>(".usage-footer__trigger")!;

async function openCard(container: HTMLElement, id = "claude") {
  await act(async () => {
    triggerOf(container, id).dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  return container.querySelector<HTMLElement>(".usage-card")!;
}

describe("usage rings", () => {
  it("draws a ring per provider with a number, at its tightest leading window", async () => {
    const container = await renderFooter();
    expect([...container.querySelectorAll(".usage-ring")].map((ring) => ring.getAttribute("data-source"))).toEqual([
      "claude",
      "codex",
    ]);
    // two rings each: five-hour outside, weekly inside, each colored by its own window
    const arcs = (id: string) =>
      [...ringOf(container, id)!.querySelectorAll(".usage-ring__arc")].map((arc) => arc.getAttribute("class"));
    expect(arcs("claude")).toEqual([
      "usage-ring__arc usage-ring__arc--high usage-ring__outer",
      "usage-ring__arc usage-ring__arc--low usage-ring__inner",
    ]);
    expect(arcs("codex")).toEqual([
      "usage-ring__arc usage-ring__arc--high usage-ring__outer",
      "usage-ring__arc usage-ring__arc--mid usage-ring__inner",
    ]);
    expect([...container.querySelectorAll(".usage-footer__trigger")].map((button) => button.getAttribute("aria-label"))).toEqual([
      "Claude, 5시간 54% 남음, 주간 5% 남음",
      "Codex, 5시간 78% 남음, 주간 32% 남음",
    ]);
    // no words beside the rings
    expect(container.querySelector(".usage-footer")?.textContent).toBe("");
    expect(container.querySelector(".usage-card")).toBeNull();
  });

  it("opens only the hovered provider's card", async () => {
    const container = await renderFooter();
    await act(async () => {
      triggerOf(container, "codex").dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: document.body }));
    });
    const card = container.querySelector(".usage-card")!;
    expect(card.querySelector(".usage-card__source")?.getAttribute("data-source")).toBe("codex");
    expect(card.textContent).not.toContain("Claude");
    expect(triggerOf(container, "codex").getAttribute("aria-expanded")).toBe("true");
    expect(triggerOf(container, "claude").getAttribute("aria-expanded")).toBe("false");
  });

  it("closes a pressed card on a press anywhere else, but not on one inside it", async () => {
    const container = await renderFooter();
    const card = await openCard(container);
    await act(async () => {
      card.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(container.querySelector(".usage-card")).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(container.querySelector(".usage-card")).toBeNull();
  });

  it("closes a pressed card when its ring is pressed again, and moves to another ring", async () => {
    const container = await renderFooter();
    await openCard(container, "claude");
    await openCard(container, "codex");
    expect(container.querySelector(".usage-card__source")?.getAttribute("data-source")).toBe("codex");
    await act(async () => {
      triggerOf(container, "codex").dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(container.querySelector(".usage-card")).toBeNull();
  });

  it("shows every window as a bar with what is left and the time until it resets", async () => {
    const now = Date.now();
    const container = await renderFooter({
      readAt: REPORT.readAt,
      sources: [
        {
          id: "claude",
          label: "Claude",
          rowKind: "account",
          rows: [
            {
              label: "someone@example.com",
              windows: [
                { kind: "five_hour", remainingPercent: 57, resetsAt: new Date(now + (3 * 60 + 9) * 60_000 + 30_000).toISOString() },
                { kind: "weekly", remainingPercent: 92, resetsAt: new Date(now + (6 * 24 + 14) * 3_600_000 + 30_000).toISOString() },
              ],
            },
          ],
        },
      ],
    });
    const card = await openCard(container);
    const lines = [...card.querySelectorAll(".usage-card__window")].map((line) => ({
      name: line.querySelector(".usage-card__window-name")?.textContent,
      left: line.querySelector("strong")?.textContent,
      reset: line.querySelector(".usage-card__reset")?.textContent,
      bar: (line.querySelector(".usage-card__bar > span") as HTMLElement).style.width,
    }));
    expect(lines).toEqual([
      { name: "5시간", left: "57% 남음", reset: "3시간 10분", bar: "57%" },
      { name: "주간", left: "92% 남음", reset: "6일 14시간", bar: "92%" },
    ]);
  });

  it("says a window has reset when its reset time is behind the trace", async () => {
    const container = await renderFooter({
      readAt: REPORT.readAt,
      sources: [
        {
          id: "codex",
          label: "Codex",
          rows: [{ label: "Codex", windows: [{ kind: "weekly", remainingPercent: 15, resetsAt: new Date(Date.now() - 60_000).toISOString() }] }],
        },
      ],
    });
    expect(ringOf(container, "codex")?.className).toContain("usage-ring--high");
    const card = await openCard(container, "codex");
    const line = card.querySelector(".usage-card__window")!;
    expect(line.querySelector("strong")?.textContent).toBe("100% 남음");
    expect(line.querySelector(".usage-card__reset")?.textContent).toBe("초기화됨");
  });

  it("lists every window, model limit and the trace's age in the card", async () => {
    const container = await renderFooter();
    const card = await openCard(container);
    expect(card.textContent).toContain("Claude");
    expect(card.textContent).toContain("Fable");
    expect(card.textContent).toContain("74% 남음");
    expect(card.textContent).toContain("12분 전 기록");
    // one account: no account line needed
    expect(card.querySelector(".usage-card__row-name")).toBeNull();
  });

  it("names the accounts when a provider has several, marking the signed-in one", async () => {
    const container = await renderFooter({
      readAt: REPORT.readAt,
      sources: [
        {
          id: "claude",
          label: "Claude",
          rowKind: "account",
          rows: [
            { label: "signed-in@example.com", active: true, windows: [{ kind: "five_hour", remainingPercent: 98 }, { kind: "weekly", remainingPercent: 50 }] },
            { label: "other@example.com", windows: [{ kind: "five_hour", remainingPercent: 3 }, { kind: "weekly", remainingPercent: 2 }] },
          ],
        },
      ],
    });
    // the rings follow the signed-in account, not the one closest to a limit
    expect(ringOf(container, "claude")?.className).not.toContain("usage-ring--low");
    expect(ringWindows({ id: "claude", label: "Claude", rowKind: "account", rows: [
      { label: "a", active: true, windows: [{ kind: "five_hour", remainingPercent: 98 }, { kind: "weekly", remainingPercent: 50 }] },
      { label: "b", windows: [{ kind: "five_hour", remainingPercent: 3 }, { kind: "weekly", remainingPercent: 2 }] },
    ] })).toEqual({ outer: { kind: "five_hour", percent: 98 }, inner: { kind: "weekly", percent: 50 } });
    const card = await openCard(container);
    expect([...card.querySelectorAll(".usage-card__row-name")].map((name) => name.textContent)).toEqual([
      "signed-in@example.com사용 중",
      "other@example.com",
    ]);
  });

  it("closes a pinned card on Escape", async () => {
    const container = await renderFooter();
    await openCard(container);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector(".usage-card")).toBeNull();
  });

  it("stays out of the rail when no provider has a number", async () => {
    const container = await renderFooter({
      readAt: REPORT.readAt,
      sources: [
        { id: "claude", label: "Claude", rows: [], note: "no_local_record" },
        { id: "codex", label: "Codex", rows: [], note: "no_local_record" },
        { id: "antigravity", label: "Antigravity", rows: [], note: "cli_missing" },
      ],
    });
    expect(container.querySelector(".usage-footer")).toBeNull();
  });
});

describe("usage reads while the window is hidden", () => {
  let hidden = false;
  const setHidden = (next: boolean) => {
    hidden = next;
    document.dispatchEvent(new Event("visibilitychange"));
  };

  afterEach(() => {
    vi.useRealTimers();
    delete (document as { hidden?: boolean }).hidden;
  });

  function mountCounting(startHidden: boolean) {
    hidden = startHidden;
    Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const read = vi.fn(async () => REPORT);
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    return { read, container, render: () => act(async () => root!.render(createElement(UsageFooter, { bridge: { read } }))) };
  }

  const minute = () => act(async () => void vi.advanceTimersByTime(60_000));

  it("skips the minute's read while hidden, and reads at once when it is shown again", async () => {
    const { read, render } = mountCounting(false);
    await render();
    expect(read).toHaveBeenCalledTimes(1);
    await minute();
    expect(read).toHaveBeenCalledTimes(2);

    await act(async () => setHidden(true));
    await minute();
    await minute();
    expect(read).toHaveBeenCalledTimes(2);

    await act(async () => setHidden(false));
    expect(read).toHaveBeenCalledTimes(3);
    await minute();
    expect(read).toHaveBeenCalledTimes(4);
  });

  it("does not read at all when it opens hidden, until it is shown", async () => {
    const { read, container, render } = mountCounting(true);
    await render();
    expect(read).not.toHaveBeenCalled();
    expect(container.querySelector(".usage-footer")).toBeNull();

    await act(async () => setHidden(false));
    expect(read).toHaveBeenCalledTimes(1);
    expect(container.querySelectorAll(".usage-ring").length).toBe(2);
  });

  it("stops listening when it unmounts", async () => {
    const { read, render } = mountCounting(false);
    await render();
    act(() => root?.unmount());
    root = undefined;
    await act(async () => setHidden(true));
    await act(async () => setHidden(false));
    expect(read).toHaveBeenCalledTimes(1);
  });
});

describe("usage helpers", () => {
  const now = Date.parse("2026-12-11T00:00:00.000Z");
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();

  it("counts down to a reset in minutes, hours and days", () => {
    expect(resetCountdown(at(45), now)).toBe("45분");
    expect(resetCountdown(at(60), now)).toBe("1시간");
    expect(resetCountdown(at(189), now)).toBe("3시간 9분");
    expect(resetCountdown(at(24 * 60), now)).toBe("1일");
    expect(resetCountdown(at((6 * 24 + 14) * 60), now)).toBe("6일 14시간");
    expect(resetCountdown(at(-5), now)).toBe("");
    expect(resetCountdown(undefined, now)).toBe("");
  });

  it("colors a ring yellow at half or less left and red at a fifth or less", () => {
    expect(usageLevel(51)).toBe("high");
    expect(usageLevel(50)).toBe("mid");
    expect(usageLevel(21)).toBe("mid");
    expect(usageLevel(20)).toBe("low");
    expect(usageLevel(0)).toBe("low");
  });

  it("gives one ring to a provider that meters only a named limit", () => {
    expect(ringWindows({ id: "antigravity", label: "Antigravity", rows: [{ label: "Gemini", windows: [{ kind: "scoped", label: "Gemini", remainingPercent: 40 }] }] }, now)).toEqual({
      outer: { kind: "scoped", percent: 40 },
    });
  });

  it("reads a window whose reset has passed as full again", () => {
    expect(liveWindow({ kind: "weekly", remainingPercent: 15, resetsAt: at(-1) }, now)).toEqual({
      kind: "weekly",
      remainingPercent: 100,
      resetsAt: at(-1),
      lapsed: true,
    });
    expect(liveWindow({ kind: "weekly", remainingPercent: 15, resetsAt: at(10) }, now).remainingPercent).toBe(15);
    expect(
      ringWindows(
        {
          id: "codex",
          label: "Codex",
          rows: [{ label: "Codex", windows: [{ kind: "five_hour", remainingPercent: 80, resetsAt: at(-60) }, { kind: "weekly", remainingPercent: 15, resetsAt: at(-5) }] }],
        },
        now,
      ),
    ).toEqual({ outer: { kind: "five_hour", percent: 100 }, inner: { kind: "weekly", percent: 100 } });
  });

  it("leaves a provider with no number without a ring", () => {
    expect(ringWindows({ id: "codex", label: "Codex", rows: [] })).toBeUndefined();
  });
});
