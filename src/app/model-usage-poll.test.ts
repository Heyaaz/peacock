/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelUsageDesktopBridge, ModelUsageReport } from "../../shared/model-usage";
import { MODEL_USAGE_POLL_MS, pollModelUsage } from "./model-usage-poll";

let hidden = false;
const stops: Array<() => void> = [];

const report = (readAt: string): ModelUsageReport => ({ readAt, sources: [] });

beforeEach(() => {
  hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
});

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  vi.useRealTimers();
  delete (document as { hidden?: boolean }).hidden;
});

function listen(host: ModelUsageDesktopBridge): ModelUsageReport[] {
  const seen: ModelUsageReport[] = [];
  stops.push(pollModelUsage(host, (next) => seen.push(next)));
  return seen;
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const wake = () => {
  window.dispatchEvent(new Event("focus"));
  document.dispatchEvent(new Event("visibilitychange"));
};

describe("pollModelUsage", () => {
  it("reads once for every view that listens to a host, and hands each the answer", async () => {
    const read = vi.fn(async () => report("a"));
    const host = { read };
    const rings = listen(host);
    const note = listen(host);
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
    expect(rings).toEqual([report("a")]);
    expect(note).toEqual([report("a")]);

    await vi.advanceTimersByTimeAsync(MODEL_USAGE_POLL_MS);
    expect(read).toHaveBeenCalledTimes(2);
    expect(rings).toHaveLength(2);
    expect(note).toHaveLength(2);
  });

  it("gives a view that joins later what the last read answered, without another read", async () => {
    const read = vi.fn(async () => report("a"));
    const host = { read };
    listen(host);
    await settle();
    const late = listen(host);
    expect(late).toEqual([report("a")]);
    await settle();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("answers a restored window's focus and visibility change with one read", async () => {
    const read = vi.fn(async () => report("a"));
    const host = { read };
    listen(host);
    listen(host);
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(1);

    wake();
    await settle();
    expect(read).toHaveBeenCalledTimes(2);

    // later on, the same pair reads again
    await vi.advanceTimersByTimeAsync(10_000);
    wake();
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("lets the second of two wake-ups pass when the first one's read is already answered", async () => {
    const read = vi.fn(async () => report("a"));
    listen({ read });
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);

    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(200);
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(read).toHaveBeenCalledTimes(2);

    // a wake-up that comes later is a new look at the window
    await vi.advanceTimersByTimeAsync(1_000);
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("does not start a read while the last one is still unanswered", async () => {
    let answer: (value: ModelUsageReport) => void = () => undefined;
    const read = vi.fn(() => new Promise<ModelUsageReport>((resolve) => (answer = resolve)));
    const host = { read };
    const seen = listen(host);
    await settle();
    expect(read).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    wake();
    await settle();
    expect(read).toHaveBeenCalledTimes(1);

    answer(report("a"));
    await settle();
    expect(seen).toEqual([report("a")]);
    await vi.advanceTimersByTimeAsync(MODEL_USAGE_POLL_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("lets go of a read that never answers, so the next minute reads again", async () => {
    const read = vi.fn(() => new Promise<ModelUsageReport>(() => undefined));
    listen({ read });
    await settle();
    await vi.advanceTimersByTimeAsync(MODEL_USAGE_POLL_MS);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("keeps reading for the views that stay, and stops when the last one leaves", async () => {
    const read = vi.fn(async () => report("a"));
    const host = { read };
    const first = pollModelUsage(host, () => undefined);
    const second = listen(host);
    await settle();
    first();
    await vi.advanceTimersByTimeAsync(MODEL_USAGE_POLL_MS);
    expect(read).toHaveBeenCalledTimes(2);
    expect(second).toHaveLength(2);

    for (const stop of stops.splice(0)) stop();
    await vi.advanceTimersByTimeAsync(MODEL_USAGE_POLL_MS * 2);
    wake();
    await settle();
    expect(read).toHaveBeenCalledTimes(2);

    // a view that comes back starts a reading of its own
    listen(host);
    await settle();
    expect(read).toHaveBeenCalledTimes(3);
  });
});
