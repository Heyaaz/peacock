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

function message(id: string, content: string): TranscriptItem {
  return { id, sessionId: "s-1", kind: "message", role: "assistant", content, createdAt: "now" };
}

const ITEMS = Array.from({ length: 6 }, (_, index) => message(`m-${index}`, `row ${index}`));

/**
 * The virtualizer holds the view still when rows above it change size, by scrolling. With a
 * selection held, that correction toward the top must not read as the reader scrolling up and
 * end the hold that gives the view back.
 */
describe("a selection held while the virtualizer corrects the scroll position", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  let slotHeight = 140;
  const saved = {
    height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
    width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
  };

  beforeEach(() => {
    slotHeight = 140;
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    // happy-dom lays nothing out. Give the virtualizer a 400px viewport and rows it can measure.
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("transcript-slot") ? slotHeight : 400;
      },
    });
  });

  afterEach(() => {
    document.getSelection()?.removeAllRanges();
    act(() => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
    for (const [name, descriptor] of [
      ["offsetHeight", saved.height],
      ["offsetWidth", saved.width],
    ] as const) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
  });

  async function wait(ms: number): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  }

  async function paint(items: TranscriptItem[]): Promise<void> {
    await act(async () => {
      root!.render(
        createElement(Transcript, { sessionId: "s-1", items, onResolveTool: () => undefined }) as ReactNode,
      );
    });
  }

  it("keeps the claim on the view, so ending the selection still gives it back", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await paint(ITEMS);
    const element = host.querySelector<HTMLElement>(".transcript");
    if (!element) throw new Error("transcript did not mount");
    expect(element.querySelectorAll(".transcript-slot").length).toBeGreaterThan(0);

    let scrollTop = 440;
    const scrollHeight = 840;
    Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => scrollHeight });
    Object.defineProperty(element, "clientHeight", { configurable: true, get: () => 400 });
    Object.defineProperty(element, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = Number(value);
      },
    });
    // What the browser does with a programmatic scroll: the position moves, an event follows.
    element.scrollTo = ((options: ScrollToOptions) => {
      scrollTop = Number(options.top);
    }) as typeof element.scrollTo;
    await act(async () => {
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await wait(150);

    await act(async () => {
      document.getSelection()?.selectAllChildren(element);
    });

    // The rows above the view turn out shorter than their estimates; the virtualizer scrolls up
    // to keep what is in view where it was.
    slotHeight = 100;
    await paint([...ITEMS]);
    await paint([...ITEMS.slice(0, 5), message("m-5", "row 5 again")]);
    expect(scrollTop).toBeLessThan(440 - 1);
    await act(async () => {
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });

    await act(async () => {
      document.getSelection()?.removeAllRanges();
    });
    await wait(250);
    expect(scrollTop).toBe(scrollHeight - 400);
  });
});
