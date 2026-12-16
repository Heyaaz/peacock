/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it } from "vitest";
import { createCompositionAwareSender } from "./terminal-composition";

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function setup(fallbackMs?: number) {
  const host = document.createElement("div");
  const textarea = document.createElement("textarea");
  host.append(textarea);
  document.body.append(host);
  const sent: string[] = [];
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
  it("does not swallow Hangul keydown before the IME commits", () => {
    const { textarea, sender } = setup();
    const received: string[] = [];
    textarea.addEventListener("keydown", (event) => received.push(event.key));
    textarea.addEventListener("compositionend", (event) => received.push(event.data));
    const press = (key: string) => textarea.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    expect(press("ㄴ")).toBe(true);
    textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    expect(press("ㅔ")).toBe(true);
    const commit = new CompositionEvent("compositionend", { bubbles: true });
    Object.defineProperty(commit, "data", { value: "네" });
    textarea.dispatchEvent(commit);
    press("a");
    expect(received).toEqual(["ㄴ", "ㅔ", "네", "a"]);
    sender.dispose();
  });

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
