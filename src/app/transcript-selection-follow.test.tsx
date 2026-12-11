/**
 * @vitest-environment happy-dom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { Transcript } from "./transcript";
import {
  NO_SELECTION_HOLD,
  sentRequestTakesView,
  transcriptScrollIsOwn,
  transcriptScrollMovedUp,
  transcriptSelectionActive,
  transcriptSelectionHoldStep,
} from "./transcript-scroll";

describe("transcriptSelectionActive", () => {
  const scroller = document.createElement("div");
  const inside = document.createElement("p");
  scroller.append(inside);
  const outside = document.createElement("textarea");

  it("is a non-collapsed selection with an end in the transcript", () => {
    expect(
      transcriptSelectionActive({ isCollapsed: false, anchorNode: inside, focusNode: inside }, scroller),
    ).toBe(true);
    expect(
      transcriptSelectionActive({ isCollapsed: false, anchorNode: outside, focusNode: inside }, scroller),
    ).toBe(true);
    expect(
      transcriptSelectionActive({ isCollapsed: false, anchorNode: inside, focusNode: outside }, scroller),
    ).toBe(true);
  });

  it("is not a caret, a selection elsewhere, or nothing at all", () => {
    expect(
      transcriptSelectionActive({ isCollapsed: true, anchorNode: inside, focusNode: inside }, scroller),
    ).toBe(false);
    expect(
      transcriptSelectionActive({ isCollapsed: false, anchorNode: outside, focusNode: outside }, scroller),
    ).toBe(false);
    expect(transcriptSelectionActive({ isCollapsed: false, anchorNode: null, focusNode: null }, scroller)).toBe(
      false,
    );
    expect(transcriptSelectionActive(null, scroller)).toBe(false);
    expect(
      transcriptSelectionActive({ isCollapsed: false, anchorNode: inside, focusNode: inside }, null),
    ).toBe(false);
  });
});

describe("transcriptSelectionHoldStep", () => {
  it("claims the view from a reader who was following, and gives it back when the selection ends", () => {
    const start = transcriptSelectionHoldStep(NO_SELECTION_HOLD, { active: true, following: true });
    expect(start).toEqual({ hold: { held: true, claimedView: true }, resume: false });
    const end = transcriptSelectionHoldStep(start.hold, { active: false, following: true });
    expect(end).toEqual({ hold: NO_SELECTION_HOLD, resume: true });
  });

  it("holds without claiming for a reader who was already away, so ending it moves nothing", () => {
    const start = transcriptSelectionHoldStep(NO_SELECTION_HOLD, { active: true, following: false });
    expect(start.hold).toEqual({ held: true, claimedView: false });
    const end = transcriptSelectionHoldStep(start.hold, { active: false, following: false });
    expect(end).toEqual({ hold: NO_SELECTION_HOLD, resume: false });
  });

  it("acts on the edges only: a drag extending a held selection changes nothing", () => {
    const held = { held: true, claimedView: true };
    const step = transcriptSelectionHoldStep(held, { active: true, following: false });
    expect(step.hold).toBe(held);
    expect(step.resume).toBe(false);
  });

  it("does nothing for a selection change that was never held", () => {
    const step = transcriptSelectionHoldStep(NO_SELECTION_HOLD, { active: false, following: true });
    expect(step).toEqual({ hold: NO_SELECTION_HOLD, resume: false });
  });
});

describe("sentRequestTakesView", () => {
  it("takes the view when nothing is held, and when the reader is acting on the composer", () => {
    expect(sentRequestTakesView({ selectionHeld: false, composerFocused: false })).toBe(true);
    expect(sentRequestTakesView({ selectionHeld: false, composerFocused: true })).toBe(true);
    expect(sentRequestTakesView({ selectionHeld: true, composerFocused: true })).toBe(true);
  });

  it("leaves a held selection alone for a request the reader did not just send", () => {
    expect(sentRequestTakesView({ selectionHeld: true, composerFocused: false })).toBe(false);
  });
});

describe("transcriptScrollIsOwn", () => {
  it("is the event of a scroll the virtualizer issued, which left the view where it now is", () => {
    expect(transcriptScrollIsOwn(540, 540)).toBe(true);
    expect(transcriptScrollIsOwn(540.4, 540)).toBe(true);
  });

  it("is not the reader's scroll, or any scroll when the virtualizer issued none", () => {
    expect(transcriptScrollIsOwn(500, 540)).toBe(false);
    expect(transcriptScrollIsOwn(540, null)).toBe(false);
  });
});

describe("transcriptScrollMovedUp", () => {
  it("reads a scroll toward older content, past rounding", () => {
    expect(transcriptScrollMovedUp(600, 560)).toBe(true);
    expect(transcriptScrollMovedUp(600, 599.5)).toBe(false);
    expect(transcriptScrollMovedUp(600, 640)).toBe(false);
  });
});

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
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => scrollHeight });
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => clientHeight });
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

describe("selection pauses following", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  });

  afterEach(() => {
    document.getSelection()?.removeAllRanges();
    composer?.remove();
    composer = undefined;
    act(() => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
  });

  async function render(items: TranscriptItem[]) {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const paint = (next: TranscriptItem[], sentRequestToken = 0) => {
      root!.render(
        createElement(Transcript, {
          sessionId: "s-1",
          items: next,
          sentRequestToken,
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
    await wait(200);
    return {
      element,
      scroll,
      update: async (next: TranscriptItem[], sentRequestToken = 0) => {
        await act(async () => {
          paint(next, sentRequestToken);
        });
      },
    };
  }

  async function wait(ms: number): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  }

  async function select(element: HTMLElement): Promise<void> {
    // happy-dom lays nothing out, so the virtualizer mounts no rows: select inside the scroller
    // itself, which is where a drag over a row would put an end of the selection.
    await act(async () => {
      document.getSelection()?.selectAllChildren(element);
    });
  }

  let composer: HTMLFormElement | undefined;
  function focusComposer(): void {
    composer = document.createElement("form");
    composer.className = "composer";
    const send = document.createElement("button");
    send.type = "button";
    composer.append(send);
    document.body.append(composer);
    send.focus();
  }

  async function clearSelection(): Promise<void> {
    await act(async () => {
      document.getSelection()?.removeAllRanges();
    });
  }

  const next = [message("m-1", "hello"), message("m-2", "next")];

  it("leaves the view where it is while text is selected, and follows again when it is cleared", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    await select(element);
    scroll.scrollHeight = 1_480;
    await update(next);
    await wait(250);
    expect(scroll.scrollTop).toBe(600);

    await clearSelection();
    await wait(250);
    expect(scroll.scrollTop).toBe(scroll.bottom());
  });

  it("offers the way back to the newest content while the view is held short of it", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    expect(host?.querySelector(".scroll-to-latest[data-active='true']")).toBeNull();
    await select(element);
    expect(host?.querySelector(".scroll-to-latest[data-active='true']")).toBeNull();
    scroll.scrollHeight = 1_480;
    await update(next);
    await wait(100);
    expect(host?.querySelector(".scroll-to-latest[data-active='true']")).not.toBeNull();
  });

  it("does not stop following for a selection outside the transcript", async () => {
    const { scroll, update } = await render([message("m-1", "hello")]);
    const outside = document.createElement("p");
    outside.textContent = "composer draft";
    document.body.append(outside);
    await act(async () => {
      document.getSelection()?.selectAllChildren(outside);
    });
    scroll.scrollHeight = 1_480;
    await update(next);
    expect(scroll.scrollTop).toBe(scroll.bottom());
    outside.remove();
  });

  it("follows again when the reader sends a request, and drops the selection that would hold the reply", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    await select(element);
    scroll.scrollHeight = 1_480;
    await update(next);
    await wait(100);
    expect(scroll.scrollTop).toBe(600);

    // Sending is acting on the composer: one of its controls has focus.
    focusComposer();
    await update(next, 1);
    await wait(250);
    expect(scroll.scrollTop).toBe(scroll.bottom());
    expect(document.getSelection()?.isCollapsed).toBe(true);

    scroll.scrollHeight = 1_900;
    await update([...next, message("m-3", "reply")], 1);
    await wait(250);
    expect(scroll.scrollTop).toBe(scroll.bottom());
  });

  it("keeps the selection and the view when a held request goes out on its own", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    await select(element);
    scroll.scrollHeight = 1_480;
    await update(next);
    await wait(100);

    // The queue hands a request over when a turn ends; the reader is still in the transcript.
    await update(next, 1);
    await wait(250);
    expect(scroll.scrollTop).toBe(600);
    expect(document.getSelection()?.isCollapsed).toBe(false);

    // The selection still ends the way it always does: the view goes back to the newest content.
    await clearSelection();
    await wait(250);
    expect(scroll.scrollTop).toBe(scroll.bottom());
  });

  it("still follows a request that goes out on its own when nothing is selected", async () => {
    const { scroll, update } = await render([message("m-1", "hello")]);
    scroll.scrollTop = 200;
    scroll.scrollHeight = 1_480;
    await update(next, 1);
    await wait(250);
    expect(scroll.scrollTop).toBe(scroll.bottom());
  });

  it("leaves a reader who had already scrolled up where they are when the selection ends", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    scroll.scrollTop = 200;
    await act(async () => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -24, bubbles: true, cancelable: true }));
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await select(element);
    scroll.scrollHeight = 1_480;
    await update(next);
    await clearSelection();
    await wait(250);
    expect(scroll.scrollTop).toBe(200);
  });

  it("hands the view to a reader who scrolls up while holding the selection", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    await select(element);
    // The browser's drag-to-select scroll, with no wheel event behind it.
    scroll.scrollTop = 300;
    await act(async () => {
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    scroll.scrollHeight = 1_480;
    await update(next);
    await clearSelection();
    await wait(250);
    expect(scroll.scrollTop).toBe(300);
  });
  it("waits for the press to be released before giving the view back, so a click is not scrolled away", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    await select(element);
    scroll.scrollHeight = 1_480;
    await update(next);
    // The press on a control in the transcript ends the selection.
    await act(async () => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    await clearSelection();
    await wait(250);
    expect(scroll.scrollTop).toBe(600);

    await act(async () => {
      window.dispatchEvent(new Event("pointerup"));
    });
    await wait(250);
    expect(scroll.scrollTop).toBe(scroll.bottom());
  });

  it("owes no resume to a press that goes on to select again", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    await select(element);
    scroll.scrollHeight = 1_480;
    await update(next);
    await act(async () => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    await clearSelection();
    await select(element);
    await act(async () => {
      window.dispatchEvent(new Event("pointerup"));
    });
    await wait(250);
    expect(scroll.scrollTop).toBe(600);
    expect(document.getSelection()?.isCollapsed).toBe(false);
  });

  it("gives the view back when a selection made on the press that ended another ends in turn", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    await select(element);
    scroll.scrollHeight = 1_480;
    await update(next);
    // A second drag: its press collapses the first selection, then a new one grows.
    await act(async () => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    await clearSelection();
    await select(element);
    await act(async () => {
      window.dispatchEvent(new Event("pointerup"));
    });
    await wait(250);
    expect(scroll.scrollTop).toBe(600);

    await clearSelection();
    await wait(250);
    expect(scroll.scrollTop).toBe(scroll.bottom());
  });

  it("owes no resume to a reader who scrolled while the press was down", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    await select(element);
    scroll.scrollHeight = 1_480;
    await update(next);
    await act(async () => {
      window.dispatchEvent(new Event("pointerdown"));
    });
    await clearSelection();
    scroll.scrollTop = 300;
    await act(async () => {
      element.dispatchEvent(new WheelEvent("wheel", { deltaY: -24, bubbles: true, cancelable: true }));
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new Event("pointerup"));
    });
    await wait(250);
    expect(scroll.scrollTop).toBe(300);
  });

  it("gives the view back at once when the selection ends without a press (the keyboard)", async () => {
    const { element, scroll, update } = await render([message("m-1", "hello")]);
    await select(element);
    scroll.scrollHeight = 1_480;
    await update(next);
    await clearSelection();
    await wait(250);
    expect(scroll.scrollTop).toBe(scroll.bottom());
  });
});
