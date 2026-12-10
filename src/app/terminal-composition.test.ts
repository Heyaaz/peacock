/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it } from "vitest";
import { createCompositionAwareSender } from "./terminal-composition";

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A host with a textarea that, like xterm's CompositionHelper, sends composed text from a 0 ms timeout. */
function setup(fallbackMs?: number) {
  const host = document.createElement("div");
  const textarea = document.createElement("textarea");
  host.append(textarea);
  document.body.append(host);
  const sent: string[] = [];
  // happy-dom leaves CompositionEvent.data empty, so the committed syllable is fixed here.
  textarea.addEventListener("compositionend", () => {
    setTimeout(() => sent.push("ㅋ"), 0);
  });
  const sender = createCompositionAwareSender(host, (data) => sent.push(data), fallbackMs === undefined ? {} : { fallbackMs });
  return { host, textarea, sent, sender };
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("createCompositionAwareSender", () => {
  it("sends a shortcut typed during a composition after the composed text", async () => {
    const { textarea, sent, sender } = setup();
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    sender.send("\x1b\r");
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    await tick(5);
    expect(sent).toEqual(["ㅋ", "\x1b\r"]);
  });

  it("sends a shortcut that follows a just-finished composition after its text", async () => {
    const { textarea, sent, sender } = setup();
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    textarea.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    sender.send("\x1b\r");
    await tick(5);
    expect(sent).toEqual(["ㅋ", "\x1b\r"]);
  });

  it("sends in order without a composition", async () => {
    const { sent, sender } = setup();
    sender.send("a");
    sender.send("b");
    await tick(5);
    expect(sent).toEqual(["a", "b"]);
  });

  it("does not hold a shortcut forever when compositionend never comes", async () => {
    const { textarea, sent, sender } = setup(10);
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    sender.send("\x1b\r");
    await tick(5);
    expect(sent).toEqual([]);
    await tick(30);
    expect(sent).toEqual(["\x1b\r"]);
  });

  it("sends nothing after dispose", async () => {
    const { sent, sender } = setup();
    sender.send("x");
    sender.dispose();
    await tick(5);
    expect(sent).toEqual([]);
  });
});
