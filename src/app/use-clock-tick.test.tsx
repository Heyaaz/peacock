/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useClockTick } from "./use-clock-tick";

function ClockProbe({ active = true, onTick }: { active?: boolean; onTick: (now: number) => void }) {
  const now = useClockTick(active, 1000);
  onTick(now);
  return createElement("span", null, String(now));
}

describe("useClockTick", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T00:00:00.000Z"));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    vi.useRealTimers();
  });

  it("shares a single interval across concurrent subscribers and cleans up on unmount", () => {
    const spy = vi.spyOn(globalThis, "setInterval");
    const first = vi.fn();
    const second = vi.fn();
    act(() => {
      root.render(
        createElement(
          "div",
          null,
          createElement(ClockProbe, { onTick: first }),
          createElement(ClockProbe, { onTick: second }),
        ),
      );
    });
    expect(spy).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(first).toHaveBeenLastCalledWith(Date.parse("2026-12-16T00:00:01.000Z"));
    expect(second).toHaveBeenLastCalledWith(Date.parse("2026-12-16T00:00:01.000Z"));
    act(() => {
      root.render(createElement("div"));
    });
    expect(vi.getTimerCount()).toBe(0);
    spy.mockRestore();
  });

  it("pauses while hidden and catches up immediately when visible again", () => {
    const seen = vi.fn();
    act(() => {
      root.render(createElement(ClockProbe, { onTick: seen }));
    });
    seen.mockClear();
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
      vi.advanceTimersByTime(5000);
    });
    expect(seen).not.toHaveBeenCalled();
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(seen).toHaveBeenLastCalledWith(Date.parse("2026-12-16T00:00:05.000Z"));
  });
});
