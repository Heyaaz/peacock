/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it } from "vitest";
import { focusComposerInput } from "./composer-focus";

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
