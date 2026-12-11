/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from "node:fs";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { Transcript } from "./transcript";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function message(id: string, role: "user" | "assistant", content: string): TranscriptItem {
  return { id, sessionId: "s-1", kind: "message", role, content, createdAt: "now" };
}

const CONVERSATION = [
  message("u1", "user", "첫 요청"),
  message("a1", "assistant", "첫 답"),
  message("u2", "user", "둘째 요청"),
  message("a2", "assistant", "둘째 답"),
  message("u3", "user", "셋째 요청"),
  message("a3", "assistant", "셋째 답"),
];

function bindScroll(element: HTMLElement) {
  let scrollTop = 600;
  Object.defineProperty(element, "scrollHeight", { configurable: true, get: () => 1_000 });
  Object.defineProperty(element, "clientHeight", { configurable: true, get: () => 400 });
  Object.defineProperty(element, "scrollTop", {
    configurable: true,
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Number(value);
    },
  });
}

describe("the way back to the newest content", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
  });
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
  });

  async function wait(ms: number): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, ms));
    });
  }

  async function render(): Promise<void> {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(Transcript, {
          sessionId: "s-1",
          items: CONVERSATION,
          onResolveTool: () => undefined,
        }) as ReactNode,
      );
    });
    const element = host.querySelector(".transcript");
    if (!(element instanceof HTMLElement)) throw new Error("transcript did not mount");
    bindScroll(element);
    await wait(150);
  }

  const button = () => host?.querySelector<HTMLButtonElement>(".scroll-to-latest") ?? null;

  it("is an icon-only round button, named for a screen reader", async () => {
    await render();
    const latest = button();
    expect(latest).not.toBeNull();
    expect(latest?.getAttribute("aria-label")).toBe("최신 내용으로");
    expect(latest?.textContent).toBe("");
    expect(latest?.querySelector("svg")).not.toBeNull();
  });

  it("is drawn but out of reach while the view follows the newest content", async () => {
    // Kept in the page (not mounted on demand) so it can leave with a transition as it arrives with one.
    await render();
    expect(button()?.dataset.active).toBe("false");
    expect(button()?.hasAttribute("inert")).toBe(true);
    expect(host?.querySelector(".transcript")?.hasAttribute("data-away")).toBe(false);
  });

  it("comes into reach, with the scroller's foot fading, once the view leaves the newest content, and goes again on use", async () => {
    await render();
    await act(async () => host?.querySelector<HTMLButtonElement>(".transcript-rail__mark")?.click());
    await wait(50);
    expect(button()?.dataset.active).toBe("true");
    expect(button()?.hasAttribute("inert")).toBe(false);
    expect(host?.querySelector(".transcript")?.getAttribute("data-away")).toBe("true");
    // Beside the scroller: inside it, the foot's fade would fade the button too.
    expect(host?.querySelector(".transcript")?.contains(button())).toBe(false);

    await act(async () => button()?.click());
    await wait(300);
    expect(button()?.dataset.active).toBe("false");
    expect(host?.querySelector(".transcript")?.hasAttribute("data-away")).toBe(false);
  });

  it("keeps the focus in the conversation when the button is pressed, since it is out of reach afterwards", async () => {
    // Pressed from the keyboard (or clicked), the button holds the focus. It goes inert once the view
    // follows again, and a focus left on it fell to <body>: the next key went nowhere.
    await render();
    await act(async () => host?.querySelector<HTMLButtonElement>(".transcript-rail__mark")?.click());
    await wait(50);
    await act(async () => button()?.focus());
    expect(document.activeElement).toBe(button());
    await act(async () => button()?.click());
    await wait(300);
    expect(button()?.hasAttribute("inert")).toBe(true);
    expect(document.activeElement).toBe(host?.querySelector(".transcript"));
    expect(document.activeElement).not.toBe(document.body);
  });

  it("does not take the focus from somewhere else when it is used", async () => {
    await render();
    await act(async () => host?.querySelector<HTMLButtonElement>(".transcript-rail__mark")?.click());
    await wait(50);
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    await act(async () => elsewhere.focus());
    await act(async () => button()?.click());
    await wait(100);
    expect(document.activeElement).toBe(elsewhere);
    elsewhere.remove();
  });

  it("is focusable only while the button's press has left the focus on it, and not otherwise", async () => {
    // Focusable at rest, a click in the conversation would take the focus off <body> and the number
    // keys of an approval card, which read it, would stop answering.
    await render();
    const scroller = host?.querySelector(".transcript");
    expect(scroller?.hasAttribute("tabindex")).toBe(false);
    await act(async () => host?.querySelector<HTMLButtonElement>(".transcript-rail__mark")?.click());
    await wait(50);
    await act(async () => button()?.focus());
    await act(async () => button()?.click());
    await wait(100);
    expect(document.activeElement).toBe(scroller);
    expect(scroller?.getAttribute("tabindex")).toBe("-1");
    // And not for longer than the focus is there.
    const elsewhere = document.createElement("input");
    document.body.append(elsewhere);
    await act(async () => elsewhere.focus());
    expect(scroller?.hasAttribute("tabindex")).toBe(false);
    elsewhere.remove();
  });

  it("leaves no ring around the whole conversation when it has the focus", () => {
    expect(readFileSync("src/App.css", "utf8")).toMatch(/\.transcript:focus \{\s*outline: none;/u);
  });
});

describe("the way back to the newest content, stylesheet", () => {
  const css = readFileSync("src/App.css", "utf8");
  const tokens = readFileSync("src/index.css", "utf8");

  function rule(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return new RegExp(`^${escaped} \\{([^}]*)\\}`, "mu").exec(css)?.[1] ?? "";
  }

  it("rises over 200ms on the shared ease-out, from below and a little small", () => {
    expect(tokens).toMatch(/--ease-out:\s*cubic-bezier\(0\.23, 1, 0\.32, 1\)/u);
    const shown = rule(".scroll-to-latest");
    expect(shown).toMatch(/border-radius: 50%/u);
    expect(shown).toMatch(/translate 200ms var\(--ease-out\)/u);
    expect(shown).toMatch(/opacity 200ms var\(--ease-out\)/u);
    const away = rule('.scroll-to-latest[data-active="false"]');
    expect(away).toMatch(/translate: 0 100%/u);
    expect(away).toMatch(/scale: 0\.95/u);
    expect(away).toMatch(/visibility: hidden/u);
  });

  it("only fades for reduced motion: nothing travels or changes size", () => {
    const block = /@media \(prefers-reduced-motion: reduce\) \{\s*\/\* Fade only[^*]*\*\/([\s\S]*?)\n\}\n/u.exec(css)?.[1] ?? "";
    expect(block).toMatch(/translate: none/u);
    expect(block).toMatch(/scale: 1/u);
    expect(block).not.toMatch(/translate 200ms/u);
    expect(block).toMatch(/opacity 200ms/u);
  });

  it("fades the scroller's foot only while away, so a mask never sits on it otherwise", () => {
    const away = rule('.transcript[data-away="true"]');
    expect(away).toMatch(/mask-image: linear-gradient\(to bottom, #000 calc\(100% - var\(--transcript-fade\)\), transparent\)/u);
    expect(rule(".transcript")).not.toMatch(/mask-image/u);
  });
});
