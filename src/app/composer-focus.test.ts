/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { focusComposerInput, mayFocusAfterPick } from "./composer-focus";

let wrap: HTMLDivElement | undefined;
afterEach(() => {
  wrap?.remove();
});

function mount(html: string): HTMLDivElement {
  wrap = document.createElement("div");
  wrap.innerHTML = html;
  document.body.append(wrap);
  return wrap;
}

describe("focusComposerInput", () => {
  it("puts the caret at the end of the composer's input", () => {
    const host = mount('<form class="composer"><textarea>draft</textarea></form>');
    const input = host.querySelector("textarea")!;
    expect(focusComposerInput(host)).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(5);
  });

  it("does nothing without a usable input", () => {
    const host = mount('<form class="composer"><textarea disabled></textarea></form>');
    expect(focusComposerInput(host)).toBe(false);
    expect(focusComposerInput(null)).toBe(false);
  });

  it("leaves a textarea outside the composer alone", () => {
    const host = mount("<textarea></textarea>");
    expect(focusComposerInput(host)).toBe(false);
  });
});

describe("mayFocusAfterPick", () => {
  const withDesktop = () =>
    Object.defineProperty(window, "agentControlDesktop", { configurable: true, writable: true, value: { gjc: {} } });
  const hover = (value: "hover" | "none") =>
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === `(hover: ${value})`, media: query }));

  afterEach(() => {
    delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
    vi.unstubAllGlobals();
  });

  it("is yes in the desktop app with a pointer that can hover", () => {
    withDesktop();
    hover("hover");
    expect(mayFocusAfterPick()).toBe(true);
  });

  it("is no on a screen with nothing to hover with, whose keyboard the focus would raise", () => {
    withDesktop();
    hover("none");
    expect(mayFocusAfterPick()).toBe(false);
  });

  it("is no in the remote client, which has no desktop bridge, even with a mouse", () => {
    hover("hover");
    expect(mayFocusAfterPick()).toBe(false);
  });

  it("is yes when the browser cannot say whether it hovers, in the desktop app", () => {
    withDesktop();
    vi.stubGlobal("matchMedia", undefined);
    expect(mayFocusAfterPick()).toBe(true);
  });
});
