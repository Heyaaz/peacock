/**
 * @vitest-environment happy-dom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { Transcript } from "./transcript";
import { ActiveApprovalContext } from "./use-approval-choice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function message(id: string, role: "user" | "assistant", content: string): TranscriptItem {
  return { id, sessionId: "s-1", kind: "message", role, content, createdAt: "now" };
}

const WAITING = {
  id: "call-1",
  sessionId: "s-1",
  kind: "tool",
  name: "send_email",
  description: "Send an email",
  status: "approval-required",
  createdAt: "now",
  permissionOptions: [
    { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
    { optionId: "allow_session", kind: "allow_session", name: "Allow for this session" },
    { optionId: "reject_once", kind: "reject_once", name: "Reject" },
  ],
} as unknown as TranscriptItem;

const ITEMS = [
  message("u1", "user", "첫 요청"),
  message("a1", "assistant", "첫 답"),
  message("u2", "user", "둘째 요청"),
  message("a2", "assistant", "둘째 답"),
  message("u3", "user", "셋째 요청"),
  WAITING,
];

describe("an approval card's number keys in a conversation", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  const saved = {
    height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
    width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
  };

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    // happy-dom lays nothing out: give the virtualizer a viewport and rows it can measure.
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("transcript-slot") ? 60 : 400;
      },
    });
  });
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
    for (const [name, descriptor] of [
      ["offsetHeight", saved.height],
      ["offsetWidth", saved.width],
    ] as const) {
      if (descriptor) Object.defineProperty(HTMLElement.prototype, name, descriptor);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
    }
  });

  async function render(): Promise<HTMLElement> {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(
        createElement(
          ActiveApprovalContext.Provider,
          { value: "call-1" },
          createElement(Transcript, { sessionId: "s-1", items: ITEMS, onResolveTool: () => undefined }),
        ) as ReactNode,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    const scroller = host.querySelector<HTMLElement>(".transcript");
    if (!scroller) throw new Error("transcript did not mount");
    return scroller;
  }

  const picked = () =>
    host?.querySelector<HTMLButtonElement>("button[data-approval-option][data-picked='true']")?.textContent;
  const press = (target: Element, name: string) =>
    act(() => {
      target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
    });

  it("still answers after a click on the conversation's text, which leaves the focus on the page", async () => {
    const scroller = await render();
    expect(host?.querySelector("button[data-approval-option]")).not.toBeNull();
    // A click on a message or the empty part of a card focuses the nearest focusable ancestor, or
    // <body>. The conversation is not one, so the focus stays where it was.
    expect(scroller.hasAttribute("tabindex")).toBe(false);
    await act(async () => scroller.querySelector<HTMLElement>(".message-body")?.click());
    expect(document.activeElement).toBe(document.body);
    press(document.activeElement!, "2");
    expect(picked()).toBe("이 세션 동안 허용");
  });

  it("still answers after the way back to the newest content was used from the keyboard", async () => {
    await render();
    await act(async () => host?.querySelector<HTMLButtonElement>(".transcript-rail__mark")?.click());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const latest = host!.querySelector<HTMLButtonElement>(".scroll-to-latest")!;
    await act(async () => latest.focus());
    await act(async () => latest.click());
    expect(document.activeElement).toBe(host!.querySelector(".transcript"));
    press(document.activeElement!, "3");
    expect(picked()).toBe("거절");
  });
});
