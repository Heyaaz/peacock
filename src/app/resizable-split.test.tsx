/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguageMode } from "../i18n";
import { ResizableSidePanel } from "./resizable-split";
import type { SidePanelKind } from "./panel-width";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let row: HTMLElement;
let observers: Array<(entries: unknown[]) => void> = [];
let frames: Array<() => void> = [];

beforeEach(() => {
  observers = [];
  frames = [];
  // a layout engine this test does not have: it says how wide the row is and when that changes
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: (entries: unknown[]) => void) {
        observers.push(callback);
      }
      observe(): void {}
      disconnect(): void {}
      unobserve(): void {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
    frames[handle - 1] = () => {};
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  window.localStorage.clear();
  setLanguageMode("ko");
  vi.unstubAllGlobals();
});

function setRowWidth(width: number): void {
  Object.defineProperty(row, "clientWidth", { configurable: true, value: width });
}

/** The window is dragged to another width: the row's observer reports it. */
async function resizeRow(width: number): Promise<void> {
  setRowWidth(width);
  await act(async () => {
    for (const notify of observers) notify([{ contentRect: { width } }]);
  });
}

async function mount(
  room: number,
  props: { kind?: SidePanelKind; onOverlayChange?: (overlay: boolean) => void } = {},
) {
  row = document.createElement("div");
  document.body.append(row);
  setRowWidth(room);
  root = createRoot(row);
  let mounts = 0;
  const Child = () => {
    useEffect(() => {
      mounts += 1;
    }, []);
    return createElement("aside", { className: "inspector" });
  };
  await act(async () => {
    root!.render(
      <ResizableSidePanel kind={props.kind ?? "browser"} onOverlayChange={props.onOverlayChange}>
        <Child />
      </ResizableSidePanel>,
    );
  });
  return { mounts: () => mounts };
}

const handle = (): HTMLElement | null => row.querySelector<HTMLElement>('[role="separator"]');
const slot = (): HTMLElement => row.querySelector<HTMLElement>(".side-panel-slot")!;
const width = (): number => Number.parseInt(slot().style.width, 10);

async function press(key: string): Promise<void> {
  await act(async () => {
    handle()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

function pointer(type: string, clientX: number, extra: PointerEventInit = {}): void {
  handle()!.dispatchEvent(
    new PointerEvent(type, { clientX, pointerId: 1, button: 0, bubbles: true, cancelable: true, ...extra }),
  );
}

/** The frame the browser draws next: the moves folded into it are applied. */
async function nextFrame(): Promise<void> {
  const due = frames;
  frames = [];
  await act(async () => {
    for (const run of due) run();
  });
}

describe("a panel beside the conversation", () => {
  it("is drawn at its own default width, behind a grip a keyboard can reach", async () => {
    await mount(1400);
    expect(width()).toBe(440);
    const grip = handle()!;
    expect(grip.getAttribute("aria-orientation")).toBe("vertical");
    expect(grip.getAttribute("aria-label")).toBe("패널 폭 조절");
    expect(grip.getAttribute("aria-valuenow")).toBe("440");
    expect(grip.getAttribute("aria-valuemin")).toBe("320");
    expect(grip.getAttribute("aria-valuemax")).toBe("996");
    expect(grip.tabIndex).toBe(0);
    expect(slot().className).not.toContain("overlay");
  });

  it("puts the grip before the panel, in the row the conversation is in", async () => {
    await mount(1400);
    expect([...row.children].map((child) => child.className)).toEqual(["side-panel-handle", "side-panel-slot"]);
  });

  it("opens the inspector at its own width, not the browser's", async () => {
    await mount(1400, { kind: "inspector" });
    expect(width()).toBe(320);
    expect(slot().dataset.panel).toBe("inspector");
  });

  it("has the grip's name in English when English is selected", async () => {
    setLanguageMode("en");
    await mount(1400);
    expect(handle()!.getAttribute("aria-label")).toBe("Resize panel");
  });
});

describe("the width kept", () => {
  it("opens at the width kept for its own kind", async () => {
    window.localStorage.setItem("peacock.panelWidth.browser", "520");
    await mount(1400);
    expect(width()).toBe(520);
  });

  it("does not take the width kept for another kind of panel", async () => {
    window.localStorage.setItem("peacock.panelWidth.browser", "520");
    await mount(1400, { kind: "inspector" });
    expect(width()).toBe(320);
  });

  it("is held to the room without being given up: a wider window brings it back", async () => {
    window.localStorage.setItem("peacock.panelWidth.browser", "700");
    await mount(1400);
    expect(width()).toBe(700);
    await resizeRow(900);
    expect(width()).toBe(496);
    expect(window.localStorage.getItem("peacock.panelWidth.browser")).toBe("700");
    await resizeRow(1400);
    expect(width()).toBe(700);
  });
});

describe("the keyboard", () => {
  it("moves the grip the way the arrow points, and keeps the width", async () => {
    await mount(1400);
    await press("ArrowLeft");
    expect(width()).toBe(456);
    expect(handle()!.getAttribute("aria-valuenow")).toBe("456");
    expect(window.localStorage.getItem("peacock.panelWidth.browser")).toBe("456");
    await press("ArrowRight");
    await press("ArrowRight");
    expect(width()).toBe(424);
  });

  it("goes all the way with Home and End", async () => {
    await mount(1400);
    await press("Home");
    expect(width()).toBe(996);
    await press("End");
    expect(width()).toBe(320);
    expect(window.localStorage.getItem("peacock.panelWidth.browser")).toBe("320");
  });

  it("prevents the keys it handles and leaves the others", async () => {
    await mount(1400);
    const handled = new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true });
    const other = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => {
      handle()!.dispatchEvent(handled);
      handle()!.dispatchEvent(other);
    });
    expect(handled.defaultPrevented).toBe(true);
    expect(other.defaultPrevented).toBe(false);
  });
});

describe("a double-click", () => {
  it("puts the panel back at its default width and forgets the kept one", async () => {
    window.localStorage.setItem("peacock.panelWidth.browser", "620");
    await mount(1400);
    expect(width()).toBe(620);
    await act(async () => {
      handle()!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    expect(width()).toBe(440);
    expect(window.localStorage.getItem("peacock.panelWidth.browser")).toBeNull();
  });
});

describe("dragging", () => {
  it("widens the panel as the grip moves left, a frame at a time, and keeps the width when let go", async () => {
    await mount(1400);
    await act(async () => pointer("pointerdown", 900));
    await act(async () => {
      pointer("pointermove", 880);
      pointer("pointermove", 850);
      pointer("pointermove", 800);
    });
    // three moves, one frame of work
    expect(frames).toHaveLength(1);
    expect(width()).toBe(440);
    await nextFrame();
    expect(width()).toBe(540);
    expect(handle()!.hasAttribute("data-dragging")).toBe(true);
    // nothing is kept while it is held
    expect(window.localStorage.getItem("peacock.panelWidth.browser")).toBeNull();
    await act(async () => pointer("pointerup", 800));
    expect(width()).toBe(540);
    expect(handle()!.hasAttribute("data-dragging")).toBe(false);
    expect(window.localStorage.getItem("peacock.panelWidth.browser")).toBe("540");
  });

  it("stops at the conversation's floor and at the panel's", async () => {
    await mount(1400);
    await act(async () => pointer("pointerdown", 900));
    await act(async () => pointer("pointermove", -2000));
    await nextFrame();
    expect(width()).toBe(996);
    await act(async () => pointer("pointermove", 5000));
    await nextFrame();
    expect(width()).toBe(320);
    await act(async () => pointer("pointerup", 5000));
    expect(window.localStorage.getItem("peacock.panelWidth.browser")).toBe("320");
  });

  it("counts the shell's zoom, read from how large the panel is drawn", async () => {
    await mount(1400);
    // 440 CSS pixels drawn at 1.1: 484 screen pixels
    slot().getBoundingClientRect = () => ({ width: 484 }) as DOMRect;
    await act(async () => pointer("pointerdown", 900));
    await act(async () => pointer("pointermove", 790));
    await nextFrame();
    expect(width()).toBe(540);
  });

  it("goes back to what it was when the drag is cancelled", async () => {
    await mount(1400);
    await act(async () => pointer("pointerdown", 900));
    await act(async () => pointer("pointermove", 800));
    await nextFrame();
    expect(width()).toBe(540);
    await act(async () => pointer("pointercancel", 800));
    expect(width()).toBe(440);
    expect(window.localStorage.getItem("peacock.panelWidth.browser")).toBeNull();
  });

  it("does not keep the width for a click that did not move", async () => {
    window.localStorage.setItem("peacock.panelWidth.browser", "700");
    await mount(900);
    expect(width()).toBe(496);
    await act(async () => pointer("pointerdown", 500));
    await act(async () => pointer("pointerup", 500));
    expect(window.localStorage.getItem("peacock.panelWidth.browser")).toBe("700");
  });

  it("ignores the other mouse buttons", async () => {
    await mount(1400);
    await act(async () => pointer("pointerdown", 900, { button: 2 }));
    await act(async () => pointer("pointermove", 800));
    expect(frames).toHaveLength(0);
  });
});

describe("a window too narrow for both", () => {
  it("lays the panel over the conversation, with no grip", async () => {
    const onOverlayChange = vi.fn();
    await mount(700, { onOverlayChange });
    expect(handle()).toBeNull();
    expect(slot().className).toContain("side-panel-slot--overlay");
    expect(width()).toBe(440);
    expect(onOverlayChange).toHaveBeenLastCalledWith(true);
  });

  it("is never wider than the room", async () => {
    window.localStorage.setItem("peacock.panelWidth.browser", "600");
    await mount(500);
    expect(width()).toBe(500);
  });

  it("tells whether it is over the conversation as the window changes, and without remounting the panel", async () => {
    const onOverlayChange = vi.fn();
    const { mounts } = await mount(1400, { onOverlayChange });
    const element = slot();
    expect(onOverlayChange).toHaveBeenLastCalledWith(false);
    await resizeRow(700);
    expect(onOverlayChange).toHaveBeenLastCalledWith(true);
    expect(handle()).toBeNull();
    await resizeRow(1400);
    expect(onOverlayChange).toHaveBeenLastCalledWith(false);
    expect(handle()).not.toBeNull();
    // the same element, mounted once: a page in the browser is not reloaded by the window changing
    expect(slot()).toBe(element);
    expect(mounts()).toBe(1);
    expect(slot().querySelector(".inspector")).not.toBeNull();
    expect(onOverlayChange.mock.calls.map(([overlay]) => overlay)).toEqual([false, true, false]);
  });

  it("fits at exactly the room both need", async () => {
    await mount(724);
    expect(handle()).not.toBeNull();
    expect(width()).toBe(320);
    await resizeRow(723);
    expect(handle()).toBeNull();
  });

  it("lets go of a drag in progress when the grip goes away", async () => {
    await mount(1400);
    await act(async () => pointer("pointerdown", 900));
    await act(async () => pointer("pointermove", 800));
    await nextFrame();
    await resizeRow(700);
    expect(width()).toBe(440);
    expect(window.localStorage.getItem("peacock.panelWidth.browser")).toBeNull();
  });
});

describe("a row that is not laid out", () => {
  it("is not judged: the panel sits beside the conversation at its default width", async () => {
    const onOverlayChange = vi.fn();
    await mount(0, { onOverlayChange });
    expect(handle()).not.toBeNull();
    expect(width()).toBe(440);
    expect(onOverlayChange).toHaveBeenLastCalledWith(false);
  });
});

describe("closing the panel", () => {
  it("tells the caller it no longer covers anything", async () => {
    const onOverlayChange = vi.fn();
    await mount(700, { onOverlayChange });
    expect(onOverlayChange).toHaveBeenLastCalledWith(true);
    act(() => root!.unmount());
    root = undefined;
    expect(onOverlayChange).toHaveBeenLastCalledWith(false);
  });
});

describe("other panels in the row", () => {
  /** A fixed panel the way the diff is: it takes the width it is drawn at and does not grow. */
  function fixedPanel(drawnAt: number, init: { grows?: boolean; position?: string; hidden?: boolean } = {}): HTMLElement {
    const element = document.createElement("aside");
    element.className = "diff-panel";
    Object.defineProperty(element, "offsetWidth", { configurable: true, value: drawnAt });
    if (init.grows) element.style.flexGrow = "1";
    if (init.position) element.style.position = init.position;
    if (init.hidden) element.hidden = true;
    return element;
  }

  async function mountPanels(rowWidth: number, ...kinds: SidePanelKind[]): Promise<void> {
    row = document.createElement("div");
    document.body.append(row);
    setRowWidth(rowWidth);
    root = createRoot(row);
    await act(async () => {
      root!.render(
        <>
          {kinds.map((kind) => (
            <ResizableSidePanel key={kind} kind={kind}>
              <aside className="inspector" />
            </ResizableSidePanel>
          ))}
        </>,
      );
    });
  }

  const slots = (): HTMLElement[] => [...row.querySelectorAll<HTMLElement>(".side-panel-slot")];
  const overlays = (): boolean[] => slots().map((element) => element.className.includes("--overlay"));

  /** The panels draw their widths into the elements this test mounted: they have no layout engine to do it. */
  function drawSlotsAtTheirWidths(): void {
    for (const element of slots())
      Object.defineProperty(element, "offsetWidth", { configurable: true, value: Number.parseInt(element.style.width, 10) });
  }

  it("leaves a panel beside the conversation when the diff's width still leaves the conversation its floor", async () => {
    await mount(1180, { kind: "inspector" });
    row.append(fixedPanel(420));
    await resizeRow(1180);
    // 1180 - 420 = 760, which is 724 and more
    expect(handle()).not.toBeNull();
    expect(handle()!.getAttribute("aria-valuemax")).toBe("356");
  });

  it("lays a panel over the conversation when the panels beside it leave the conversation under its floor", async () => {
    const onOverlayChange = vi.fn();
    await mount(1100, { kind: "browser", onOverlayChange });
    expect(handle()).not.toBeNull();
    // the diff takes 300 and still leaves 800, and a second fixed panel takes what the rest would need
    row.append(fixedPanel(300));
    await resizeRow(1100);
    expect(handle()).not.toBeNull();
    row.append(fixedPanel(300));
    await resizeRow(1100);
    expect(handle()).toBeNull();
    expect(slot().className).toContain("side-panel-slot--overlay");
    expect(onOverlayChange).toHaveBeenLastCalledWith(true);
    // laid over the conversation it is as wide as it would be beside, not cut to what is left
    expect(width()).toBe(440);
  });

  it("does not count the conversation, a panel laid over the row, or one that is hidden", async () => {
    await mount(900, { kind: "browser" });
    row.prepend(fixedPanel(600, { grows: true }));
    row.append(fixedPanel(500, { position: "absolute" }));
    row.append(fixedPanel(500, { hidden: true }));
    row.append(fixedPanel(0));
    await resizeRow(900);
    expect(handle()).not.toBeNull();
    expect(handle()!.getAttribute("aria-valuemax")).toBe("496");
  });

  it("notices a panel opened beside it, though the row itself did not change", async () => {
    await mount(1100, { kind: "browser" });
    expect(handle()).not.toBeNull();
    await act(async () => {
      row.append(fixedPanel(500));
      // the row's size is the same; only its set of children changed
      await Promise.resolve();
    });
    await resizeRow(1100);
    expect(handle()).toBeNull();
    // and notices it go away
    await act(async () => {
      row.querySelector(".diff-panel")!.remove();
      await Promise.resolve();
    });
    await resizeRow(1100);
    expect(handle()).not.toBeNull();
  });

  it("makes the later of two panels give way, so the conversation keeps its floor with both open", async () => {
    // the inspector is earlier in the row than the browser: 1180 leaves room for it and a conversation...
    await mountPanels(1180, "inspector", "browser");
    drawSlotsAtTheirWidths();
    await resizeRow(1180);
    expect(overlays()).toEqual([false, false]);
    // ...but not once the diff takes 420 as well: the browser, the later one, is laid over the conversation
    row.append(fixedPanel(420));
    await resizeRow(1180);
    drawSlotsAtTheirWidths();
    await resizeRow(1180);
    expect(overlays()).toEqual([false, true]);
  });

  it("settles: two panels that cannot both fit are not each laid over and then beside again", async () => {
    window.localStorage.setItem("peacock.panelWidth.inspector", "500");
    window.localStorage.setItem("peacock.panelWidth.browser", "500");
    await mountPanels(1100, "inspector", "browser");
    const seen: string[] = [];
    for (let pass = 0; pass < 6; pass += 1) {
      drawSlotsAtTheirWidths();
      await resizeRow(1100);
      seen.push(overlays().join());
    }
    // the first panel keeps the room it asked for and the second gives way; the answer stops changing
    expect(seen.slice(2)).toEqual(Array(4).fill("false,true"));
  });
});
