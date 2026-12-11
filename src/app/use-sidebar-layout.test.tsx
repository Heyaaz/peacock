/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIDEBAR_OPEN_KEY, SIDEBAR_WIDTH_KEY } from "./sidebar-layout";
import { useSidebarLayout, type SidebarLayout } from "./use-sidebar-layout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;
/** The layout the hook gave the host in its last render. */
const latest: { layout?: SidebarLayout } = {};
const layout = (): SidebarLayout => latest.layout!;
let frames: Array<() => void> = [];

beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
    frames[handle - 1] = () => {};
  });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function Host({ onLayout }: { onLayout: (layout: SidebarLayout) => void }) {
  const current = useSidebarLayout();
  useEffect(() => onLayout(current));
  return null;
}

async function mount(): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(Host, { onLayout: (next) => void (latest.layout = next) }));
  });
}

/** The frame the browser draws next, and the one after it. */
async function drawFrames(count = 1): Promise<void> {
  for (let drawn = 0; drawn < count; drawn += 1) {
    const due = frames;
    frames = [];
    await act(async () => {
      for (const run of due) run();
    });
  }
}

describe("the sidebar's state", () => {
  it("starts open at the default width", async () => {
    await mount();
    expect(layout().open).toBe(true);
    expect(layout().width).toBeUndefined();
    expect(layout().still).toBe(false);
  });

  it("starts the way it was left: collapsed, at the width that was kept", async () => {
    window.localStorage.setItem(SIDEBAR_OPEN_KEY, "collapsed");
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "344");
    await mount();
    expect(layout().open).toBe(false);
    expect(layout().width).toBe(344);
  });

  it("keeps each toggle", async () => {
    await mount();
    await act(async () => layout().toggle());
    expect(layout().open).toBe(false);
    expect(window.localStorage.getItem(SIDEBAR_OPEN_KEY)).toBe("collapsed");
    await act(async () => layout().toggle());
    expect(layout().open).toBe(true);
    expect(window.localStorage.getItem(SIDEBAR_OPEN_KEY)).toBe("expanded");
  });
});

describe("a toggle from the keyboard", () => {
  it("lands at once and then lets the shell ease again", async () => {
    await mount();
    await act(async () => layout().toggle({ instant: true }));
    expect(layout().open).toBe(false);
    expect(layout().still).toBe(true);
    // not on the frame the width changes in, nor the one after it
    await drawFrames();
    expect(layout().still).toBe(true);
    await drawFrames();
    expect(layout().still).toBe(false);
  });

  it("is not what a click on the button does", async () => {
    await mount();
    await act(async () => layout().toggle());
    expect(layout().open).toBe(false);
    expect(layout().still).toBe(false);
  });
});

describe("the width", () => {
  it("follows the edge while it is dragged and is kept only when let go", async () => {
    await mount();
    await act(async () => layout().changeWidth(330));
    expect(layout().width).toBe(330);
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBeNull();
    await act(async () => layout().commitWidth(336));
    expect(layout().width).toBe(336);
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBe("336");
  });

  it("goes back to the default and forgets the kept one", async () => {
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, "400");
    await mount();
    expect(layout().width).toBe(400);
    await act(async () => layout().resetWidth());
    expect(layout().width).toBeUndefined();
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_KEY)).toBeNull();
  });

  it("holds the shell still for as long as the edge is held", async () => {
    await mount();
    await act(async () => layout().setResizing(true));
    expect(layout().still).toBe(true);
    await act(async () => layout().setResizing(false));
    expect(layout().still).toBe(false);
  });
});
