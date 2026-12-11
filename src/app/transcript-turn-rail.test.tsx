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

const CONVERSATION = [
  message("u1", "user", "첫 요청"),
  message("a1", "assistant", "첫 답"),
  message("u2", "user", "둘째 요청"),
  message("a2", "assistant", "둘째 답"),
  message("u3", "user", "셋째 요청"),
  message("a3", "assistant", "셋째 답"),
];

function bindScroll(element: HTMLElement) {
  const scrollHeight = 1_000;
  let scrollTop = 600;
  const clientHeight = 400;
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => clientHeight });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Number(value);
    },
  });
  // happy-dom lays nothing out: report the column the way the browser would, 44px under the top.
  const windowElement = element.querySelector(".transcript-window");
  if (windowElement instanceof HTMLElement) {
    windowElement.getBoundingClientRect = () =>
      ({ top: 44 - scrollTop, bottom: 0, left: 0, right: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => undefined }) as DOMRect;
  }
  return {
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value: number) {
      scrollTop = value;
    },
  };
}

describe("the turn rail beside a conversation", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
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

  async function render(items: TranscriptItem[]) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(Transcript, { sessionId: "s-1", items, onResolveTool: () => undefined }) as ReactNode,
      );
    });
    const element = host.querySelector(".transcript");
    if (!(element instanceof HTMLElement)) throw new Error("transcript did not mount");
    const scroll = bindScroll(element);
    await wait(150);
    return { element, scroll };
  }

  const marks = () => [...(host?.querySelectorAll<HTMLButtonElement>(".transcript-rail__mark") ?? [])];
  const current = () => marks().findIndex((mark) => mark.getAttribute("aria-current") === "true");

  async function scrollTo(element: HTMLElement, scroll: { scrollTop: number }, top: number): Promise<void> {
    scroll.scrollTop = top;
    await act(async () => {
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await wait(50);
  }

  it("draws a mark per request, as a sibling of the scroller so it does not scroll with the rows", async () => {
    await render(CONVERSATION);
    expect(marks()).toHaveLength(3);
    const rail = host?.querySelector(".transcript-rail");
    expect(rail?.parentElement?.contains(host?.querySelector(".transcript") ?? null)).toBe(true);
    expect(host?.querySelector(".transcript")?.contains(rail ?? null)).toBe(false);
  });

  it("draws none for a conversation with a single request", async () => {
    await render(CONVERSATION.slice(0, 2));
    expect(host?.querySelector(".transcript-rail")).toBeNull();
  });

  it("marks the newest turn while the view is at the end", async () => {
    await render(CONVERSATION);
    expect(current()).toBe(2);
  });

  it("follows the turn being read as the view moves", async () => {
    const { element, scroll } = await render(CONVERSATION);
    await scrollTo(element, scroll, 0);
    expect(current()).toBe(0);
    // The rows are estimated at 140px: turns start at 0, 280 and 560 under a 44px header.
    await scrollTo(element, scroll, 400);
    expect(current()).toBe(1);
    await scrollTo(element, scroll, 600);
    expect(current()).toBe(2);
  });

  it("goes to a turn through the reveal path: the view stops following and the button back to the newest shows", async () => {
    await render(CONVERSATION);
    expect(host?.querySelector(".scroll-to-latest[data-active='true']")).toBeNull();
    await act(async () => marks()[0]?.click());
    await wait(50);
    expect(host?.querySelector(".scroll-to-latest[data-active='true']")).not.toBeNull();
  });

  it("can go to the same turn again once the first trip has finished", async () => {
    await render(CONVERSATION);
    await act(async () => marks()[0]?.click());
    await wait(400);
    expect(host?.querySelector(".scroll-to-latest[data-active='true']")).not.toBeNull();
    await act(async () => host?.querySelector<HTMLButtonElement>(".scroll-to-latest[data-active='true']")?.click());
    await wait(300);
    expect(host?.querySelector(".scroll-to-latest[data-active='true']")).toBeNull();
    // The same mark again: the reveal is asked for afresh, not remembered as already done.
    await act(async () => marks()[0]?.click());
    await wait(50);
    expect(host?.querySelector(".scroll-to-latest[data-active='true']")).not.toBeNull();
  });
});
