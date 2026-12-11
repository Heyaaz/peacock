/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from "node:fs";
import { createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { newestReplyId } from "../transcript-utils";
import { Transcript, TranscriptItemView } from "./transcript";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function message(id: string, role: "user" | "assistant", content: string): TranscriptItem {
  return { id, sessionId: "s-1", kind: "message", role, content, createdAt: "now" } as TranscriptItem;
}

const noop = () => undefined;

function renderItem(item: TranscriptItem, newestReply?: boolean): string {
  return renderToStaticMarkup(
    createElement(TranscriptItemView, {
      item,
      newestReply,
      onResolveTool: noop,
      onReadArtifact: noop,
    } as never),
  );
}

describe("which message keeps its copy button on view", () => {
  it("is the newest answer that has words to copy", () => {
    const items = [
      message("u1", "user", "질문 1"),
      message("a1", "assistant", "답 1"),
      message("u2", "user", "질문 2"),
      message("a2", "assistant", "답 2"),
      message("u3", "user", "질문 3"),
    ];
    // A question the agent has not answered yet is not an answer: the last answer stays.
    expect(newestReplyId(items)).toBe("a2");
    expect(newestReplyId(items.slice(0, 2))).toBe("a1");
  });

  it("skips an answer with nothing in it to copy, and a conversation with no answer", () => {
    expect(newestReplyId([message("a1", "assistant", "답"), message("a2", "assistant", "   ")])).toBe("a1");
    expect(newestReplyId([message("u1", "user", "질문")])).toBeUndefined();
    expect(newestReplyId([])).toBeUndefined();
  });
});

describe("message copy button and time", () => {
  it("rests out of sight under the person's own messages", () => {
    const markup = renderItem(message("u1", "user", "질문"));
    expect(markup).toContain("message-meta message-meta--on-hover");
    expect(markup).toContain("user-time");
  });

  it("rests out of sight under an older answer, and stays on view under the newest", () => {
    const older = renderItem(message("a1", "assistant", "답"), false);
    expect(older).toContain("message-meta--assistant message-meta--on-hover");
    const newest = renderItem(message("a2", "assistant", "답"), true);
    expect(newest).toContain("message-meta message-meta--assistant");
    expect(newest).not.toContain("message-meta--on-hover");
  });
});

describe("the transcript hands the newest answer its button", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  const saved = {
    height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
    width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
  };

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    // happy-dom lays nothing out. Give the virtualizer a 400px viewport and rows it can measure.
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

  it("marks every other message as resting until hover", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const items = [
      message("u1", "user", "질문 1"),
      message("a1", "assistant", "답 1"),
      message("u2", "user", "질문 2"),
      message("a2", "assistant", "답 2"),
    ];
    await act(async () => {
      root!.render(
        createElement(Transcript, {
          sessionId: "s-1",
          items,
          onResolveTool: noop,
        }) as ReactNode,
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    const metas = [...host.querySelectorAll(".message-meta")];
    // One row per message that has a button: the three that rest, and the newest answer that does not.
    expect(metas).toHaveLength(4);
    const resting = metas.filter((meta) => meta.classList.contains("message-meta--on-hover"));
    expect(resting).toHaveLength(3);
    const kept = metas.filter((meta) => !meta.classList.contains("message-meta--on-hover"));
    expect(kept).toHaveLength(1);
    expect(kept[0]?.classList.contains("message-meta--assistant")).toBe(true);
    expect(kept[0]?.closest(".transcript-entry")?.id).toBe("transcript-a2");
  });
});

describe("message copy stylesheet", () => {
  const css = readFileSync("src/App.css", "utf8");

  it("hides the resting row only where a pointer can bring it back", () => {
    // Outside `@media (hover: hover)` the row would be hidden on a touch screen with nothing to reveal it.
    const hoverBlock = /@media \(hover: hover\) \{([\s\S]*?)\n\}\n/u.exec(css)?.[1] ?? "";
    expect(hoverBlock).toMatch(/\.message-meta--on-hover \{[^}]*opacity: 0/u);
    expect(hoverBlock).toMatch(/\.message:hover \.message-meta--on-hover,\s*\.message:focus-within \.message-meta--on-hover \{[^}]*opacity: 1/u);
    const everywhere = css.replace(/@media[^{]*\{[\s\S]*?\n\}\n/gu, "");
    expect(everywhere).not.toMatch(/\.message-meta--on-hover[^{]*\{[^}]*opacity: 0/u);
  });

  it("drops the fade for reduced motion", () => {
    expect(css).toMatch(/@media \(hover: hover\) and \(prefers-reduced-motion: reduce\) \{\s*\.message-meta--on-hover \{\s*transition: none;/u);
  });
});
