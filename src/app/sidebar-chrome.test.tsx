/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguageMode } from "../i18n";
import { SidebarGrip, SidebarReveal } from "./sidebar-chrome";
import { sidebarToggleLabel } from "./sidebar-layout";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let shell: HTMLElement;
let sidebar: HTMLElement;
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
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
  vi.unstubAllGlobals();
});

function callbacks() {
  return {
    onWidthChange: vi.fn(),
    onWidthCommit: vi.fn(),
    onWidthReset: vi.fn(),
    onResizingChange: vi.fn(),
  };
}

/**
 * The grip beside a sidebar in a shell. The test has no layout engine, so it says how big the two are
 * on the screen: a zoomed shell draws a 292px sidebar wider than that.
 */
async function mountGrip(
  props: Partial<Parameters<typeof SidebarGrip>[0]> = {},
  sizes: { sidebarCss?: number; sidebarScreen?: number; shellScreen?: number } = {},
) {
  // The grip reads its parent element as the shell and the shell's `.sidebar` as the sidebar, so the
  // shell is the React root and the sidebar is put beside the grip once it is drawn.
  shell = document.createElement("div");
  shell.getBoundingClientRect = () => ({ width: sizes.shellScreen ?? 0 }) as DOMRect;
  document.body.append(shell);
  root = createRoot(shell);
  const fns = callbacks();
  await act(async () => {
    root!.render(createElement(SidebarGrip, { width: undefined, ...fns, ...props }));
  });
  sidebar = document.createElement("aside");
  sidebar.className = "sidebar";
  if (sizes.sidebarCss !== undefined) sidebar.style.width = `${sizes.sidebarCss}px`;
  sidebar.getBoundingClientRect = () => ({ width: sizes.sidebarScreen ?? 0 }) as DOMRect;
  shell.prepend(sidebar);
  const grip = shell.querySelector<HTMLElement>('[role="separator"]')!;
  return { grip, ...fns };
}

function pointer(grip: HTMLElement, type: string, clientX: number, extra: PointerEventInit = {}): void {
  grip.dispatchEvent(new PointerEvent(type, { clientX, pointerId: 1, button: 0, bubbles: true, cancelable: true, ...extra }));
}

async function nextFrame(): Promise<void> {
  const due = frames;
  frames = [];
  await act(async () => {
    for (const run of due) run();
  });
}

describe("the grip on the sidebar's edge", () => {
  it("is a vertical separator a keyboard can reach, with its bounds", async () => {
    const { grip } = await mountGrip();
    expect(grip.getAttribute("role")).toBe("separator");
    expect(grip.getAttribute("aria-orientation")).toBe("vertical");
    expect(grip.getAttribute("aria-label")).toBe("사이드바 폭 조절");
    expect(grip.getAttribute("aria-valuenow")).toBe("292");
    expect(grip.getAttribute("aria-valuemin")).toBe("180");
    expect(grip.getAttribute("aria-valuemax")).toBe("480");
    expect(grip.tabIndex).toBe(0);
  });

  it("reports the width that was chosen", async () => {
    const { grip } = await mountGrip({ width: 344 });
    expect(grip.getAttribute("aria-valuenow")).toBe("344");
  });

  it("has its name in English when English is selected", async () => {
    setLanguageMode("en");
    const { grip } = await mountGrip();
    expect(grip.getAttribute("aria-label")).toBe("Resize sidebar");
    expect(grip.getAttribute("title")).toBe("Drag to resize the sidebar. Double-click to restore the default width.");
  });

  it("is moved by the arrow keys, the way the edge is seen, and keeps each width", async () => {
    const { grip, onWidthCommit } = await mountGrip({ width: 300 });
    await act(async () => {
      grip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(onWidthCommit).toHaveBeenLastCalledWith(316);
    await act(async () => {
      grip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(onWidthCommit).toHaveBeenLastCalledWith(284);
    await act(async () => {
      grip.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    });
    expect(onWidthCommit).toHaveBeenLastCalledWith(180);
    await act(async () => {
      grip.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
    });
    expect(onWidthCommit).toHaveBeenLastCalledWith(480);
  });

  it("prevents the keys it handles and leaves the others", async () => {
    const { grip, onWidthCommit } = await mountGrip();
    const handled = new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true });
    const other = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => {
      grip.dispatchEvent(handled);
      grip.dispatchEvent(other);
    });
    expect(handled.defaultPrevented).toBe(true);
    expect(other.defaultPrevented).toBe(false);
    expect(onWidthCommit).toHaveBeenCalledTimes(1);
  });

  it("goes back to the default width on a double-click", async () => {
    const { grip, onWidthReset } = await mountGrip({ width: 420 });
    await act(async () => {
      grip.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
    });
    expect(onWidthReset).toHaveBeenCalledTimes(1);
  });
});

describe("dragging the edge", () => {
  it("widens the sidebar as the edge moves right, a frame at a time, and keeps the width when let go", async () => {
    const { grip, onWidthChange, onWidthCommit, onResizingChange } = await mountGrip();
    await act(async () => pointer(grip, "pointerdown", 300));
    expect(onResizingChange).toHaveBeenLastCalledWith(true);
    await act(async () => {
      pointer(grip, "pointermove", 320);
      pointer(grip, "pointermove", 340);
    });
    // both moves are folded into the one frame, at the latest position
    expect(onWidthChange).not.toHaveBeenCalled();
    await nextFrame();
    expect(onWidthChange).toHaveBeenCalledTimes(1);
    expect(onWidthChange).toHaveBeenLastCalledWith(332);
    await act(async () => pointer(grip, "pointerup", 350));
    expect(onWidthCommit).toHaveBeenCalledTimes(1);
    expect(onWidthCommit).toHaveBeenCalledWith(342);
    expect(onResizingChange).toHaveBeenLastCalledWith(false);
  });

  it("narrows it as the edge moves left, down to the floor", async () => {
    const { grip, onWidthCommit } = await mountGrip();
    await act(async () => pointer(grip, "pointerdown", 300));
    await act(async () => pointer(grip, "pointermove", 280));
    await act(async () => pointer(grip, "pointerup", 100));
    expect(onWidthCommit).toHaveBeenCalledWith(180);
  });

  it("keeps nothing for a click that did not move", async () => {
    const { grip, onWidthCommit, onWidthChange, onResizingChange } = await mountGrip();
    await act(async () => pointer(grip, "pointerdown", 300));
    await act(async () => pointer(grip, "pointerup", 300));
    expect(onWidthCommit).not.toHaveBeenCalled();
    expect(onWidthChange).not.toHaveBeenCalled();
    expect(onResizingChange).toHaveBeenLastCalledWith(false);
  });

  it("keeps nothing for a drag that is cancelled", async () => {
    const { grip, onWidthCommit, onResizingChange } = await mountGrip();
    await act(async () => pointer(grip, "pointerdown", 300));
    await act(async () => pointer(grip, "pointermove", 380));
    await act(async () => pointer(grip, "pointercancel", 380));
    expect(onWidthCommit).not.toHaveBeenCalled();
    expect(onResizingChange).toHaveBeenLastCalledWith(false);
    // and a frame that was waiting for the move does nothing
    await nextFrame();
  });

  it("ignores a press that is not the primary button", async () => {
    const { grip, onResizingChange } = await mountGrip();
    await act(async () => pointer(grip, "pointerdown", 300, { button: 2 }));
    expect(onResizingChange).not.toHaveBeenCalled();
  });

  it("starts from the width the sidebar is drawn at, not the one that was chosen", async () => {
    // chosen 400 in a window that holds it to 320: the edge is under the pointer at 320
    const { grip, onWidthCommit } = await mountGrip({ width: 400 }, { sidebarCss: 320, sidebarScreen: 320, shellScreen: 1600 });
    await act(async () => pointer(grip, "pointerdown", 320));
    await act(async () => pointer(grip, "pointermove", 340));
    await act(async () => pointer(grip, "pointerup", 340));
    expect(onWidthCommit).toHaveBeenCalledWith(340);
  });

  it("divides the pointer's movement by the zoom the shell is drawn at", async () => {
    // 1.1x: the 292px sidebar is 321.2px on the screen
    const { grip, onWidthCommit } = await mountGrip({}, { sidebarCss: 292, sidebarScreen: 321.2, shellScreen: 1760 });
    await act(async () => pointer(grip, "pointerdown", 321));
    await act(async () => pointer(grip, "pointermove", 365));
    await act(async () => pointer(grip, "pointerup", 365));
    expect(onWidthCommit).toHaveBeenCalledWith(332);
  });

  it("stops at 40% of the window, measured in the shell's own pixels", async () => {
    // a 990px-wide window at 1.1x is 900 of the shell's: 40% of it is 360
    const { grip, onWidthCommit } = await mountGrip({}, { sidebarCss: 292, sidebarScreen: 321.2, shellScreen: 990 });
    await act(async () => pointer(grip, "pointerdown", 321));
    await act(async () => pointer(grip, "pointermove", 900));
    await act(async () => pointer(grip, "pointerup", 900));
    expect(onWidthCommit).toHaveBeenCalledWith(360);
  });
});

describe("the button that brings a collapsed sidebar back", () => {
  it("names what it does with the key that does the same", () => {
    expect(sidebarToggleLabel(false)).toBe("사이드바 펼치기 (⌘B)");
    expect(sidebarToggleLabel(true)).toBe("사이드바 접기 (⌘B)");
    setLanguageMode("en");
    expect(sidebarToggleLabel(false)).toBe("Expand sidebar (⌘B)");
    expect(sidebarToggleLabel(true)).toBe("Collapse sidebar (⌘B)");
  });

  it("is a labelled button that toggles", async () => {
    const onToggle = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(SidebarReveal, { onToggle }));
    });
    const button = host.querySelector<HTMLButtonElement>(".sidebar-reveal button")!;
    expect(button.getAttribute("aria-label")).toBe("사이드바 펼치기 (⌘B)");
    expect(button.title).toBe("사이드바 펼치기 (⌘B)");
    await act(async () => button.click());
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});
