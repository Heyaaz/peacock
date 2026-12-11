/**
 * @vitest-environment happy-dom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { Transcript } from "./transcript";

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function message(id: string, role: "user" | "assistant", content: string): TranscriptItem {
  return { id, sessionId: "s-1", kind: "message", role, content, createdAt: "now" };
}

const BASE = [
  message("u1", "user", "첫 요청"),
  message("a1", "assistant", "첫 답"),
  message("u2", "user", "둘째 요청"),
  message("a2", "assistant", "둘째 답"),
  message("u3", "user", "셋째 요청"),
];

function bindScroll(element: HTMLElement) {
  let scrollTop = 600;
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => 1_000 });
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => 400 });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Number(value);
    },
  });
}

/**
 * A reveal (a mark on the turn rail, a search hit) is a request that is carried out once. A
 * reply streaming under it rebuilds the rows on every chunk, and that must not start the request
 * over: it would never finish, and every chunk would pull the view back to the target.
 */
describe("a reveal while the reply streams", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    // A frame is 16ms, as it is on screen: the reveal runs for a few hundred ms of real time.
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 16) as unknown as number,
    );
    vi.stubGlobal("cancelAnimationFrame", (id: number) => clearTimeout(id));
  });

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
  });

  async function wait(ms: number): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  }

  type Extra = { revealItemId?: string; onRevealComplete?: (id: string) => void };

  async function paint(items: TranscriptItem[], extra: Extra = {}): Promise<void> {
    await act(async () => {
      root!.render(
        createElement(Transcript, {
          sessionId: "s-1",
          items,
          onResolveTool: () => undefined,
          ...extra,
        }) as ReactNode,
      );
    });
  }

  async function mount(extra: Extra = {}) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    let reply = "셋째 답";
    const items = () => [...BASE, message("a3", "assistant", reply)];
    await paint(items(), extra);
    const scroller = host.querySelector<HTMLElement>(".transcript");
    if (!scroller) throw new Error("transcript did not mount");
    bindScroll(scroller);
    const scrolls: number[] = [];
    scroller.scrollTo = (() => {
      scrolls.push(performance.now());
    }) as typeof scroller.scrollTo;
    await wait(150);
    return {
      scroller,
      scrolls,
      /** A chunk of the reply arrives every frame. */
      stream: async (chunks: number) => {
        for (let index = 0; index < chunks; index += 1) {
          reply += " 더";
          await paint(items(), extra);
          await wait(16);
        }
      },
    };
  }

  const marks = () => [...(host?.querySelectorAll<HTMLButtonElement>(".transcript-rail__mark") ?? [])];
  const wheelUp = (scroller: HTMLElement) =>
    act(async () => {
      scroller.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, bubbles: true }));
    });

  it("carries a rail jump out once: no scroll toward the turn after its frames are done", async () => {
    const { scrolls, stream } = await mount();
    await act(async () => marks()[0]?.click());
    const clickedAt = performance.now();
    await stream(40);
    expect(scrolls.filter((at) => at > clickedAt + 500)).toEqual([]);
    expect(host?.querySelector(".scroll-to-latest[data-active='true']")).not.toBeNull();
  });

  it("lets a wheel up take the view back from a rail jump for good", async () => {
    const { scroller, scrolls, stream } = await mount();
    await act(async () => marks()[0]?.click());
    await stream(40);
    await wheelUp(scroller);
    const before = scrolls.length;
    await stream(20);
    expect(scrolls.length).toBe(before);
  });

  it("drops a rail jump the reader interrupts with a wheel, so the next chunk does not resume it", async () => {
    const { scroller, scrolls, stream } = await mount();
    await act(async () => marks()[0]?.click());
    await wait(40);
    await wheelUp(scroller);
    const before = scrolls.length;
    await stream(30);
    expect(scrolls.length).toBe(before);
  });

  it("carries a search reveal out once and reports it done once, however much streams meanwhile", async () => {
    const onRevealComplete = vi.fn();
    const { scrolls, stream } = await mount({ revealItemId: "u1", onRevealComplete });
    const startedAt = performance.now();
    await stream(40);
    expect(onRevealComplete).toHaveBeenCalledTimes(1);
    expect(onRevealComplete).toHaveBeenCalledWith("u1");
    expect(scrolls.filter((at) => at > startedAt + 500)).toEqual([]);
  });

  it("tells the shell a search reveal the reader interrupted is over, so the same hit can be asked for again", async () => {
    const onRevealComplete = vi.fn();
    const { scroller, scrolls, stream } = await mount({ revealItemId: "u1", onRevealComplete });
    await wait(40);
    await wheelUp(scroller);
    expect(onRevealComplete).toHaveBeenCalledWith("u1");
    const before = scrolls.length;
    await stream(30);
    expect(scrolls.length).toBe(before);
  });
});
