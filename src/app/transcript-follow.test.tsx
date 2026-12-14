/**
 * @vitest-environment happy-dom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import {
  GESTURE_WINDOW_MS,
  Transcript,
  type TranscriptViewportAnchor,
} from "./transcript";

// happy-dom defines element geometry on different levels of the prototype chain.
function owner(name: string): HTMLElement {
  let proto: object | null = HTMLDivElement.prototype;
  while (proto && !Object.getOwnPropertyDescriptor(proto, name)) proto = Object.getPrototypeOf(proto);
  if (!proto) throw new Error(`no prototype defines ${name}`);
  return proto as HTMLElement;
}

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function message(id: string, content: string): TranscriptItem {
  return {
    id,
    sessionId: "s-1",
    kind: "message",
    role: "assistant",
    content,
    createdAt: "now",
  };
}

function bindScroll(element: HTMLElement) {
  let scrollHeight = 1_000;
  let scrollTop = 600;
  const clientHeight = 400;
  Object.defineProperty(element, "scrollHeight", {
    configurable: true,
    get: () => scrollHeight,
  });
  Object.defineProperty(element, "clientHeight", {
    configurable: true,
    get: () => clientHeight,
  });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Number(value);
    },
  });
  return {
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value: number) {
      scrollTop = value;
    },
    set scrollHeight(value: number) {
      scrollHeight = value;
    },
    bottom() {
      return scrollHeight - clientHeight;
    },
  };
}

describe("gesture window follow latch", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  });

  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = undefined;
    host = undefined;
    vi.unstubAllGlobals();
  });

  async function render(
    items: TranscriptItem[],
    earlier?: {
      hasMoreBefore?: boolean;
      onLoadEarlier?: (anchor: TranscriptViewportAnchor | null) => void | Promise<void>;
    },
  ): Promise<{
    element: HTMLElement;
    scroll: ReturnType<typeof bindScroll>;
    update: (next: TranscriptItem[]) => Promise<void>;
  }> {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const paint = (next: TranscriptItem[]) => {
      root!.render(
        createElement(Transcript, {
          sessionId: "s-1",
          items: next,
          ...earlier,
          onResolveTool: () => undefined,
        }) as ReactNode,
      );
    };
    await act(async () => {
      paint(items);
    });
    const element = host.querySelector(".transcript");
    if (!(element instanceof HTMLElement)) throw new Error("transcript did not mount");
    const scroll = bindScroll(element);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    return {
      element,
      scroll,
      update: async (next) => {
        await act(async () => {
          paint(next);
        });
      },
    };
  }

  async function claimNearBottom(
    element: HTMLElement,
    scroll: ReturnType<typeof bindScroll>,
  ): Promise<number> {
    scroll.scrollTop = scroll.bottom() - 2;
    const parked = scroll.scrollTop;
    await act(async () => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -24, bubbles: true, cancelable: true }));
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    return parked;
  }

  it("stands the bottom correction down during the gesture window", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    const parked = await claimNearBottom(element, scroll);
    scroll.scrollHeight = scroll.bottom() + 400 + 180;
    await update([message("m-1", "hello"), message("m-2", "next")]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    expect(scroll.scrollTop).toBe(parked);
  });

  it("follows a new row once the gesture window ends without another scroll", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    await claimNearBottom(element, scroll);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, GESTURE_WINDOW_MS + 40));
    });
    scroll.scrollHeight = 1_400;
    await update([message("m-1", "hello"), message("m-2", "next")]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
    });
    expect(scroll.scrollTop).toBe(scroll.bottom());
  });

  it("puts the view back on the bottom in the same commit when rows change", async () => {
    const { scroll, update } = await render([message("m-1", "hello")]);
    scroll.scrollHeight = 1_480;
    await update([message("m-1", "hello"), message("m-2", "next")]);
    expect(scroll.scrollTop).toBe(scroll.bottom());
  });

  it("opens rows that come back from the empty state on the newest one in the same commit", async () => {
    // An evicted transcript is read again, so the conversation passes through the empty
    // state and mounts a new scroll element. Geometry is stubbed on the prototype because
    // that element only exists inside the commit being tested.
    const tops = new WeakMap<Element, number>();
    const scroller = (element: Element): boolean => element.classList.contains("transcript");
    vi.spyOn(owner("scrollHeight"), "scrollHeight", "get").mockImplementation(function (this: Element) {
      return scroller(this) ? 3_000 : 0;
    });
    vi.spyOn(owner("clientHeight"), "clientHeight", "get").mockImplementation(function (this: Element) {
      return scroller(this) ? 400 : 0;
    });
    vi.spyOn(owner("scrollTop"), "scrollTop", "get").mockImplementation(function (this: Element) {
      return tops.get(this) ?? 0;
    });
    vi.spyOn(owner("scrollTop"), "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
      tops.set(this, Number(value));
    });
    vi.spyOn(owner("scrollTo"), "scrollTo").mockImplementation(function (
      this: Element,
      options?: ScrollToOptions | number,
    ) {
      if (typeof options === "object" && options.top !== undefined) tops.set(this, options.top);
    });
    try {
      const rows = [message("m-1", "hello"), message("m-2", "next")];
      const { update } = await render(rows);
      await update([]);
      expect(host?.querySelector(".transcript")).toBeNull();
      await update(rows);
      const element = host?.querySelector(".transcript");
      if (!(element instanceof HTMLElement)) throw new Error("transcript did not mount again");
      expect(element.scrollTop).toBe(3_000 - 400);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("lays a transcript that mounts again out on the heights its rows were measured at", async () => {
    // Opening a session that shows its terminal unmounts the transcript. Coming back on the
    // row estimate put the bottom a screen above the newest message in a real session.
    const scroller = (element: Element): boolean => element.classList.contains("transcript");
    // The scroller is as tall as the layout the virtualizer committed, so the first bottom
    // written after mounting shows which heights that layout used.
    const writes: number[] = [];
    vi.spyOn(owner("offsetHeight"), "offsetHeight", "get").mockImplementation(function (this: Element) {
      if (scroller(this)) return 400;
      return this.classList.contains("transcript-slot") ? 700 : 0;
    });
    vi.spyOn(owner("offsetWidth"), "offsetWidth", "get").mockImplementation(function (this: Element) {
      return scroller(this) ? 600 : 0;
    });
    vi.spyOn(owner("clientHeight"), "clientHeight", "get").mockImplementation(function (this: Element) {
      return scroller(this) ? 400 : 0;
    });
    vi.spyOn(owner("scrollHeight"), "scrollHeight", "get").mockImplementation(function (this: Element) {
      if (!scroller(this)) return 0;
      return Number.parseFloat(this.querySelector<HTMLElement>(".transcript-window")?.style.height ?? "") || 0;
    });
    vi.spyOn(owner("scrollTop"), "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
      if (scroller(this)) writes.push(Number(value));
    });
    vi.spyOn(owner("getBoundingClientRect"), "getBoundingClientRect").mockImplementation(function (this: Element) {
      const height = scroller(this) ? 400 : 0;
      return { top: 0, bottom: height, left: 0, right: 600, width: 600, height, x: 0, y: 0, toJSON: () => ({}) };
    });
    try {
      const rows = [message("h-1", "one"), message("h-2", "two"), message("h-3", "three")];
      await render(rows);
      expect(host?.querySelector<HTMLElement>(".transcript-window")?.style.height).toBe("2100px");
      await act(async () => {
        root?.unmount();
      });
      root = undefined;
      host?.remove();
      writes.length = 0;
      await render(rows);
      expect(writes.filter((top) => top > 0)[0]).toBe(2_100 - 400);
    } finally {
      vi.restoreAllMocks();
    }
  });

  describe("reading position across sessions", () => {
    // Every row is 700px in a 400px viewport. Rows sit at their transforms, and the scroller
    // and its content report the positions a real layout would.
    function stubLayout(): void {
      const tops = new WeakMap<Element, number>();
      const scroller = (element: Element): boolean => element.classList.contains("transcript");
      const scrollerOf = (element: Element): Element | null => element.closest(".transcript");
      const topOf = (element: Element | null): number => (element ? tops.get(element) ?? 0 : 0);
      vi.spyOn(owner("offsetHeight"), "offsetHeight", "get").mockImplementation(function (this: Element) {
        if (scroller(this)) return 400;
        return this.classList.contains("transcript-slot") ? 700 : 0;
      });
      vi.spyOn(owner("offsetWidth"), "offsetWidth", "get").mockImplementation(function (this: Element) {
        return scroller(this) ? 600 : 0;
      });
      vi.spyOn(owner("clientHeight"), "clientHeight", "get").mockImplementation(function (this: Element) {
        return scroller(this) ? 400 : 0;
      });
      vi.spyOn(owner("scrollHeight"), "scrollHeight", "get").mockImplementation(function (this: Element) {
        if (!scroller(this)) return 0;
        return Number.parseFloat(this.querySelector<HTMLElement>(".transcript-window")?.style.height ?? "") || 0;
      });
      vi.spyOn(owner("scrollTop"), "scrollTop", "get").mockImplementation(function (this: Element) {
        return tops.get(this) ?? 0;
      });
      vi.spyOn(owner("scrollTop"), "scrollTop", "set").mockImplementation(function (this: Element, value: number) {
        if (!scroller(this)) return;
        const max = Math.max(0, this.scrollHeight - 400);
        tops.set(this, Math.min(max, Math.max(0, Number(value))));
      });
      vi.spyOn(owner("scrollTo"), "scrollTo").mockImplementation(function (this: Element, options?: ScrollToOptions | number) {
        if (typeof options === "object" && options.top !== undefined) this.scrollTop = options.top;
      });
      vi.spyOn(owner("getBoundingClientRect"), "getBoundingClientRect").mockImplementation(function (this: Element) {
        let top = 0;
        let height = 0;
        if (scroller(this)) height = 400;
        else if (this.classList.contains("transcript-window")) top = -topOf(scrollerOf(this));
        else if (this.classList.contains("transcript-slot")) {
          const start = Number.parseFloat((this as HTMLElement).style.transform.match(/-?[\d.]+/u)?.[0] ?? "0");
          top = start - topOf(scrollerOf(this));
          height = 700;
        }
        return { top, bottom: top + height, left: 0, right: 600, width: 600, height, x: 0, y: top, toJSON: () => ({}) };
      });
    }

    const conversation = (prefix: string, count: number): TranscriptItem[] =>
      Array.from({ length: count }, (_, index) => message(`${prefix}-${index}`, `${prefix} ${index}`));
    const first = conversation("read-a", 10);
    const second = conversation("read-b", 5);

    async function show(sessionId: string, items: TranscriptItem[]): Promise<HTMLElement> {
      if (!host || !root) {
        host = document.createElement("div");
        document.body.append(host);
        root = createRoot(host);
      }
      await act(async () => {
        root!.render(createElement(Transcript, { sessionId, items, onResolveTool: () => undefined }) as ReactNode);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      const element = host.querySelector(".transcript");
      if (!(element instanceof HTMLElement)) throw new Error("transcript did not mount");
      return element;
    }

    async function readOlder(element: HTMLElement, top: number): Promise<void> {
      await act(async () => {
        element.dispatchEvent(new WheelEvent("wheel", { deltaY: -300, bubbles: true, cancelable: true }));
        element.scrollTop = top;
        element.dispatchEvent(new Event("scroll", { bubbles: true }));
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, GESTURE_WINDOW_MS + 50));
      });
    }

    it("opens a session left while reading older content where the reader was", async () => {
      stubLayout();
      try {
        const element = await show("read-1", first);
        expect(element.scrollTop).toBe(7_000 - 400);
        await readOlder(element, 2_150);
        expect(element.dataset.away).toBe("true");
        await show("read-2", second);
        expect(host?.querySelector<HTMLElement>(".transcript")?.scrollTop).toBe(3_500 - 400);
        const back = await show("read-1", first);
        expect(back.scrollTop).toBe(2_150);
        expect(back.dataset.away).toBe("true");
        // The session that was left on its newest message opens on it again.
        expect((await show("read-2", second)).scrollTop).toBe(3_500 - 400);
      } finally {
        vi.restoreAllMocks();
      }
    });

    it("keeps the reading position when the transcript itself was unmounted", async () => {
      stubLayout();
      try {
        const element = await show("read-3", first);
        await readOlder(element, 1_450);
        await act(async () => {
          root?.unmount();
        });
        root = undefined;
        host?.remove();
        host = undefined;
        const back = await show("read-3", first);
        expect(back.scrollTop).toBe(1_450);
        expect(back.dataset.away).toBe("true");
      } finally {
        vi.restoreAllMocks();
      }
    });
  });

  it("loads the earlier page with the visible row and offset as its prepend anchor", async () => {
    const onLoadEarlier = vi.fn();
    const { element, scroll } = await render([message("m-anchor", "visible")], {
      hasMoreBefore: true,
      onLoadEarlier,
    });
    expect(host?.querySelector(".transcript-load-earlier")).toBeNull();
    scroll.scrollTop = 0;
    await act(async () => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -24, bubbles: true, cancelable: true }));
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    // happy-dom does not perform layout for the virtualizer, so provide the mounted
    // row geometry the real scroller reports before a user asks to load its prefix.
    const slot = document.createElement("div");
    slot.className = "transcript-slot";
    slot.dataset.index = "0";
    slot.style.transform = "translateY(0px)";
    element.append(slot);
    Object.defineProperty(slot, "offsetHeight", { configurable: true, value: 100 });
    slot.getBoundingClientRect = () => ({
      top: 0,
      bottom: 100,
      left: 0,
      right: 100,
      width: 100,
      height: 100,
      x: 0,
      y: 0,
      toJSON: () => undefined,
    });
    const loadButton = host?.querySelector<HTMLButtonElement>(
      ".transcript-load-earlier button",
    );
    if (!loadButton) throw new Error("load-earlier button did not mount");
    await act(async () => {
      loadButton.click();
    });
    expect(onLoadEarlier).toHaveBeenCalledWith({ key: "m-anchor", offset: 0 });
    expect(element.className).toContain("transcript");
    scroll.scrollTop = 300;
    await act(async () => {
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    expect(host?.querySelector(".transcript-load-earlier")).toBeNull();
  });
});
