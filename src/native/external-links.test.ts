// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { installExternalLinks } from "./external-links";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

describe("installExternalLinks", () => {
  it("sends web links opened with window.open to the system browser", () => {
    const open = vi.fn(async () => undefined);
    dispose = installExternalLinks(window, open);
    expect(window.open("https://github.com/Heyaaz/peacock", "_blank")).toBeNull();
    expect(open).toHaveBeenCalledWith("https://github.com/Heyaaz/peacock");
  });

  it("sends clicks on external anchors to the system browser and leaves in-app links alone", () => {
    const open = vi.fn(async () => undefined);
    dispose = installExternalLinks(window, open);
    document.body.innerHTML = '<a id="out" href="https://example.com/a" target="_blank"><span id="inner">x</span></a><a id="in" href="#local">y</a>';
    const outClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.getElementById("inner")!.dispatchEvent(outClick);
    expect(outClick.defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledWith("https://example.com/a");
    const inClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.getElementById("in")!.dispatchEvent(inClick);
    expect(inClick.defaultPrevented).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("never lets a relative link replace the app, but keeps downloads", () => {
    const open = vi.fn(async () => undefined);
    dispose = installExternalLinks(window, open);
    document.body.innerHTML = '<a id="doc" href="docs/PLAN.md">d</a><a id="save" href="docs/PLAN.md" download>s</a>';
    const doc = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.getElementById("doc")!.dispatchEvent(doc);
    const save = new MouseEvent("click", { bubbles: true, cancelable: true });
    document.getElementById("save")!.dispatchEvent(save);
    expect(doc.defaultPrevented).toBe(true);
    expect(save.defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });

  it("ignores non-web schemes and insecure HTTP links", () => {
    const open = vi.fn(async () => undefined);
    dispose = installExternalLinks(window, open);
    document.body.innerHTML = '<a id="m" href="mailto:a@b.c">m</a><a id="h" href="http://example.com/a">h</a>';
    for (const id of ["m", "h"]) {
      const click = new MouseEvent("click", { bubbles: true, cancelable: true });
      document.getElementById(id)!.dispatchEvent(click);
    }
    window.open("http://example.com/a", "_blank");
    expect(open).not.toHaveBeenCalled();
  });
});
