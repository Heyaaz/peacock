/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { moveSidebarFocus, sidebarFocusAfterToggle, sidebarToggleOrigin, useSidebarToggles } from "./sidebar-focus";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("sidebarFocusAfterToggle", () => {
  it("hands the focus from the button that closes the sidebar to the one that opens it, and back", () => {
    for (const focusIn of ["sidebar", "reveal", "elsewhere"] as const) {
      expect(sidebarFocusAfterToggle({ by: "button", open: false, focusIn })).toBe("reveal");
      expect(sidebarFocusAfterToggle({ by: "button", open: true, focusIn })).toBe("collapse");
    }
  });

  it("closes with the key from the sidebar into the composer, and from anywhere else leaves it be", () => {
    expect(sidebarFocusAfterToggle({ by: "key", open: false, focusIn: "sidebar" })).toBe("composer");
    expect(sidebarFocusAfterToggle({ by: "key", open: false, focusIn: "elsewhere" })).toBe("none");
    expect(sidebarFocusAfterToggle({ by: "key", open: false, focusIn: "reveal" })).toBe("none");
  });

  it("opens with the key from the button that is going away onto the one that closes it", () => {
    expect(sidebarFocusAfterToggle({ by: "key", open: true, focusIn: "reveal" })).toBe("collapse");
    expect(sidebarFocusAfterToggle({ by: "key", open: true, focusIn: "elsewhere" })).toBe("none");
    expect(sidebarFocusAfterToggle({ by: "key", open: true, focusIn: "sidebar" })).toBe("none");
  });
});

let wrap: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = undefined;
  wrap?.remove();
  wrap = undefined;
});

function mountHtml(html: string): HTMLDivElement {
  wrap = document.createElement("div");
  wrap.innerHTML = html;
  document.body.append(wrap);
  return wrap;
}

const SIDEBAR = '<aside class="sidebar"><div class="sidebar-titlebar"><button class="sidebar-collapse"></button></div><input /></aside>';
const REVEAL = '<div class="sidebar-reveal"><button></button></div>';
const COMPOSER = '<div class="composer"><textarea>draft</textarea></div>';

describe("sidebarToggleOrigin", () => {
  it("tells the sidebar, the button that opens it, and everything else apart", () => {
    const host = mountHtml(SIDEBAR + REVEAL + "<textarea id='elsewhere'></textarea>");
    host.querySelector<HTMLInputElement>("aside input")!.focus();
    expect(sidebarToggleOrigin(document, "key")).toEqual({ by: "key", focusIn: "sidebar" });
    host.querySelector<HTMLButtonElement>(".sidebar-reveal button")!.focus();
    expect(sidebarToggleOrigin(document, "key")).toEqual({ by: "key", focusIn: "reveal" });
    host.querySelector<HTMLTextAreaElement>("#elsewhere")!.focus();
    expect(sidebarToggleOrigin(document, "button")).toEqual({ by: "button", focusIn: "elsewhere" });
  });
});

describe("moveSidebarFocus", () => {
  it("puts the focus where the rule says", () => {
    const host = mountHtml(SIDEBAR + REVEAL + COMPOSER);
    expect(moveSidebarFocus(document, "reveal")).toBe(true);
    expect(document.activeElement).toBe(host.querySelector(".sidebar-reveal button"));
    expect(moveSidebarFocus(document, "collapse")).toBe(true);
    expect(document.activeElement).toBe(host.querySelector(".sidebar-collapse"));
    expect(moveSidebarFocus(document, "composer")).toBe(true);
    expect(document.activeElement).toBe(host.querySelector(".composer textarea"));
  });

  it("falls back to the button that opens the sidebar when there is no composer to take the focus", () => {
    const host = mountHtml(SIDEBAR + REVEAL);
    expect(moveSidebarFocus(document, "composer")).toBe(true);
    expect(document.activeElement).toBe(host.querySelector(".sidebar-reveal button"));
  });

  it("leaves the focus alone for \"none\" and when the button it names is not drawn", () => {
    const host = mountHtml(SIDEBAR + "<textarea id='kept'></textarea>");
    const kept = host.querySelector<HTMLTextAreaElement>("#kept")!;
    kept.focus();
    expect(moveSidebarFocus(document, "none")).toBe(false);
    expect(moveSidebarFocus(document, "reveal")).toBe(false);
    expect(document.activeElement).toBe(kept);
  });
});

describe("useSidebarToggles", () => {
  const toggled = vi.fn();

  /** A sidebar that is drawn open or closed the way the shell draws it, with the hook's two toggles. */
  function Host() {
    const [open, setOpen] = useState(true);
    const { toggleByClick, toggleByKey } = useSidebarToggles(open, (options) => {
      toggled(options);
      setOpen((current) => !current);
    });
    return createElement(
      "div",
      null,
      createElement(
        "aside",
        { className: "sidebar" },
        createElement(
          "div",
          { className: "sidebar-titlebar" },
          createElement("button", { className: "sidebar-collapse", onClick: toggleByClick }),
        ),
        createElement("input", { className: "field" }),
      ),
      open ? null : createElement("div", { className: "sidebar-reveal" }, createElement("button", { onClick: toggleByClick })),
      createElement("div", { className: "composer" }, createElement("textarea")),
      createElement("button", { className: "key", onClick: () => toggleByKey({ instant: true }) }),
    );
  }

  async function mount(): Promise<HTMLDivElement> {
    wrap = document.createElement("div");
    document.body.append(wrap);
    root = createRoot(wrap);
    await act(async () => root!.render(createElement(Host)));
    toggled.mockClear();
    return wrap;
  }

  it("moves the focus to the other button once the sidebar has changed, not before", async () => {
    const host = await mount();
    host.querySelector<HTMLButtonElement>(".sidebar-collapse")!.focus();
    await act(async () => host.querySelector<HTMLButtonElement>(".sidebar-collapse")!.click());
    expect(document.activeElement).toBe(host.querySelector(".sidebar-reveal button"));
    await act(async () => host.querySelector<HTMLButtonElement>(".sidebar-reveal button")!.click());
    expect(document.activeElement).toBe(host.querySelector(".sidebar-collapse"));
  });

  it("reads where the focus was when the key was pressed, and passes the key's instant on", async () => {
    const host = await mount();
    host.querySelector<HTMLInputElement>(".field")!.focus();
    // the stand-in for the key is a button, which takes the focus when it is clicked for real, so
    // the origin is read in the handler before that matters: it is the sidebar's field here
    const key = host.querySelector<HTMLButtonElement>(".key")!;
    await act(async () => {
      key.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(toggled).toHaveBeenCalledWith({ instant: true });
    expect(document.activeElement).toBe(host.querySelector(".composer textarea"));
  });

  it("does not touch the focus when nothing asked for the change", async () => {
    const host = await mount();
    const field = host.querySelector<HTMLInputElement>(".field")!;
    field.focus();
    await act(async () => root!.render(createElement(Host)));
    expect(document.activeElement).toBe(field);
  });
});
