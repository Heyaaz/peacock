/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useState, type ChangeEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { focusComposerForSteer, focusComposerInput } from "./composer-focus";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let wrap: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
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

describe("focusComposerForSteer", () => {
  /** A composer whose textarea is controlled, as the real one is; `mirror` shows what its state holds. */
  async function controlled(initial: string): Promise<{ input: HTMLTextAreaElement; state: () => string }> {
    wrap = document.createElement("div");
    document.body.append(wrap);
    root = createRoot(wrap);
    function Draft() {
      const [value, setValue] = useState(initial);
      return createElement(
        "form",
        { className: "composer" },
        createElement("textarea", { value, onChange: (event: ChangeEvent<HTMLTextAreaElement>) => setValue(event.target.value) }),
        createElement("output", null, value),
      );
    }
    await act(async () => root!.render(createElement(Draft)));
    return { input: wrap.querySelector("textarea")!, state: () => wrap!.querySelector("output")!.textContent ?? "" };
  }

  it("prefills /steer where a plain submission would wait for the turn to end", async () => {
    const { input, state } = await controlled("");
    await act(async () => void focusComposerForSteer(wrap!, { runningSubmission: "queue", hasPending: false }));
    expect(input.value).toBe("/steer ");
    // The composer's own state took it, as a typed edit, not only the DOM.
    expect(state()).toBe("/steer ");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(7);
  });

  it("puts the prefix in front of what is already typed, with the caret at the end", async () => {
    const { input, state } = await controlled("try the other API");
    await act(async () => void focusComposerForSteer(wrap!, { runningSubmission: "queue", hasPending: false }));
    expect(state()).toBe("/steer try the other API");
    expect(input.selectionStart).toBe("/steer try the other API".length);
  });

  it("does not double a prefix, and turns an explicit queue into a steer", async () => {
    const steering = await controlled("/steer already");
    await act(async () => void focusComposerForSteer(wrap!, { runningSubmission: "queue", hasPending: true }));
    expect(steering.state()).toBe("/steer already");
    act(() => root?.unmount());
    wrap?.remove();
    const queued = await controlled("/queue later");
    await act(async () => void focusComposerForSteer(wrap!, { runningSubmission: "queue", hasPending: false }));
    expect(queued.state()).toBe("/steer later");
  });

  it("only focuses when a plain submission already steers", async () => {
    const { input, state } = await controlled("draft");
    await act(async () => void focusComposerForSteer(wrap!, { runningSubmission: "steer", hasPending: false }));
    expect(state()).toBe("draft");
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(5);
  });

  it("prefills in steer mode too while something is held ahead, which a plain submission would join", async () => {
    const { state } = await controlled("");
    await act(async () => void focusComposerForSteer(wrap!, { runningSubmission: "steer", hasPending: true }));
    expect(state()).toBe("/steer ");
  });

  it("does nothing without a usable input", () => {
    const host = mount('<form class="composer"><textarea disabled></textarea></form>');
    expect(focusComposerForSteer(host, { runningSubmission: "queue", hasPending: false })).toBe(false);
    expect(host.querySelector("textarea")!.value).toBe("");
  });
});
