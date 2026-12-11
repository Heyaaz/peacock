/** @vitest-environment happy-dom */
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Collapse, collapseTarget } from "./collapse";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A ResizeObserver the test can fire, since the DOM here has no layout to resize. */
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];
  readonly callback: () => void;
  constructor(callback: () => void) {
    this.callback = callback;
    FakeResizeObserver.instances.push(this);
  }
  observe = vi.fn();
  disconnect = vi.fn();
}

let contentHeight = 80;

function install(): void {
  FakeResizeObserver.instances = [];
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => contentHeight);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  contentHeight = 80;
  document.body.replaceChildren();
});

async function mount(open: boolean) {
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const render = (next: boolean) =>
    act(async () =>
      root.render(
        createElement(Collapse, { open: next, children: next ? createElement("p", null, "row") : null }),
      ),
    );
  await render(open);
  const box = () => node.querySelector<HTMLElement>(".composer-collapse")!;
  return { render, box, root, node };
}

describe("collapseTarget", () => {
  it("is nothing when closed, the measured height when open, and auto when open but unmeasured", () => {
    expect(collapseTarget(false, 80)).toBe(0);
    expect(collapseTarget(true, 80)).toBe(80);
    expect(collapseTarget(true, 0)).toBe("auto");
  });
});

describe("Collapse", () => {
  it("starts closed at zero height and inert", async () => {
    install();
    const test = await mount(false);
    expect(test.box().style.height).toBe("0px");
    expect(test.box().hasAttribute("inert")).toBe(true);
    expect(test.node.querySelector("p")).toBeNull();
  });

  it("starts open at the height its content measures", async () => {
    install();
    const test = await mount(true);
    expect(test.box().style.height).toBe("80px");
    expect(test.box().hasAttribute("inert")).toBe(false);
    expect(test.node.querySelector("p")?.textContent).toBe("row");
  });

  it("grows from nothing to the measured height when it opens, and back when it closes", async () => {
    install();
    const test = await mount(false);
    expect(test.box().style.height).toBe("0px");
    contentHeight = 112;
    await test.render(true);
    expect(test.box().style.height).toBe("112px");
    await test.render(false);
    // The content has already gone, yet the box leaves from a real number rather than snapping.
    expect(test.box().style.height).toBe("0px");
    expect(test.box().hasAttribute("inert")).toBe(true);
  });

  it("measures again on every open, since what goes in is a different size each time", async () => {
    install();
    const test = await mount(false);
    contentHeight = 40;
    await test.render(true);
    expect(test.box().style.height).toBe("40px");
    await test.render(false);
    contentHeight = 150;
    await test.render(true);
    expect(test.box().style.height).toBe("150px");
  });

  it("follows the content when it changes size while open", async () => {
    install();
    const test = await mount(true);
    const observer = FakeResizeObserver.instances[0]!;
    expect(observer.observe).toHaveBeenCalledTimes(1);
    contentHeight = 140;
    await act(async () => observer.callback());
    expect(test.box().style.height).toBe("140px");
  });

  it("ignores the observer once closed, so the emptied box does not overwrite its height", async () => {
    install();
    const test = await mount(true);
    await test.render(false);
    const observer = FakeResizeObserver.instances[0]!;
    contentHeight = 0;
    await act(async () => observer.callback());
    expect(test.box().style.height).toBe("0px");
    // And opening again measures afresh rather than reusing the zero.
    contentHeight = 64;
    await test.render(true);
    expect(test.box().style.height).toBe("64px");
  });

  it("never clips open content to nothing when it cannot be measured", async () => {
    install();
    contentHeight = 0;
    const test = await mount(true);
    expect(test.box().style.height).toBe("auto");
  });

  it("disconnects its observer when it unmounts", async () => {
    install();
    const test = await mount(true);
    await act(async () => test.root.unmount());
    expect(FakeResizeObserver.instances[0]!.disconnect).toHaveBeenCalled();
  });

  it("works where there is no ResizeObserver", async () => {
    vi.stubGlobal("ResizeObserver", undefined);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => 50);
    const test = await mount(true);
    expect(test.box().style.height).toBe("50px");
  });
});

describe("collapse stylesheet", () => {
  const css = readFileSync("src/App.css", "utf8");

  it("eases the height", () => {
    expect(css).toMatch(/\.composer-collapse \{[^}]*overflow: hidden;[^}]*transition: height /u);
  });

  it("respects the reduced-motion preference by not animating", () => {
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.composer-collapse \{\s*transition: none;/u,
    );
  });
});
