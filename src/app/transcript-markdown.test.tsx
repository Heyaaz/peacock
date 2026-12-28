/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";

const parsed = vi.hoisted(() => ({ texts: [] as string[] }));

vi.mock("react-markdown", () => ({
  default: ({ children }: { children: string }) => {
    parsed.texts.push(String(children));
    return createElement("div", { "data-markdown": "" }, String(children));
  },
}));

import { TranscriptItemView } from "./transcript";
import {
  STREAMING_PENDING_THROTTLE_CHARS,
  STREAMING_PENDING_THROTTLE_MS,
} from "./transcript-markdown";

const noop = () => undefined;

function assistant(content: string, streaming = false): TranscriptItem {
  return {
    id: "m-1",
    sessionId: "s-1",
    kind: "message",
    role: "assistant",
    content,
    streaming,
    createdAt: "now",
  };
}

function view(item: TranscriptItem) {
  return createElement(TranscriptItemView, {
    item,
    onResolveTool: noop,
    onReadArtifact: noop as never,
  });
}

describe("assistant markdown is parsed once per closed block", () => {
  let root: Root;
  let host: HTMLDivElement;

  afterEach(() => {
    vi.useRealTimers();
    act(() => root?.unmount());
    host?.remove();
    parsed.texts.length = 0;
  });

  async function mount(node: ReturnType<typeof createElement>): Promise<void> {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root.render(node);
    });
  }

  it("does not parse a finished answer again when its row's parent renders", async () => {
    const item = assistant("**done**");
    function Parent() {
      const [tick, setTick] = useState(0);
      return createElement(
        "div",
        null,
        createElement("button", { type: "button", onClick: () => setTick((n) => n + 1) }, String(tick)),
        view(item),
      );
    }
    await mount(createElement(Parent));
    expect(parsed.texts).toEqual(["**done**"]);

    await act(async () => {
      host.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(parsed.texts).toEqual(["**done**"]);
  });

  it("parses the new block and the streaming tail without reparsing closed blocks", async () => {
    function Parent() {
      const [content, setContent] = useState("**a**\n\n");
      return createElement(
        "div",
        null,
        createElement(
          "button",
          {
            type: "button",
            onClick: () => setContent((current) =>
              current.endsWith("partial") ? current : `${current}**b**\n\npartial`,
            ),
          },
          "grow",
        ),
        view(assistant(content, true)),
      );
    }
    await mount(createElement(Parent));
    expect(parsed.texts).toEqual(["**a**\n\n"]);

    await act(async () => {
      host.querySelector("button")!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(parsed.texts).toEqual(["**a**\n\n", "**b**\n\n", "partial"]);
    expect(host.textContent).toContain("partial");
  });

  it("throttles reparsing of a long streaming list and flushes when settled or finished", async () => {
    vi.useFakeTimers();
    const listItem = (index: number) =>
      `- list item ${index}: ${"x".repeat(48)}\n`;
    const initialCount = Math.ceil(STREAMING_PENDING_THROTTLE_CHARS / 60) + 5;
    let initial = "";
    for (let i = 1; i <= initialCount; i += 1) initial += listItem(i);

    await mount(view(assistant(initial, true)));
    expect(parsed.texts).toHaveLength(1);

    let current = initial;
    for (let step = 1; step <= 10; step += 1) {
      vi.advanceTimersByTime(10);
      current += listItem(initialCount + step);
      await act(async () => {
        root.render(view(assistant(current, true)));
      });
    }
    expect(parsed.texts).toHaveLength(1);

    await act(async () => {
      vi.advanceTimersByTime(STREAMING_PENDING_THROTTLE_MS);
    });
    expect(parsed.texts).toHaveLength(2);
    expect(parsed.texts[1]).toBe(current);
    expect(host.textContent).toContain(`list item ${initialCount + 10}`);

    const withMore = `${current}${listItem(initialCount + 11)}`;
    await act(async () => {
      vi.advanceTimersByTime(10);
      root.render(view(assistant(withMore, true)));
    });
    expect(parsed.texts).toHaveLength(2);

    const committed = `${withMore}\nNext paragraph`;
    await act(async () => {
      vi.advanceTimersByTime(10);
      root.render(view(assistant(committed, true)));
    });
    expect(parsed.texts).toEqual([
      initial,
      current,
      `${withMore}\n`,
      "Next paragraph",
    ]);
    expect(host.textContent).toContain("Next paragraph");

    await act(async () => {
      root.render(view(assistant(committed, false)));
    });
    expect(parsed.texts.at(-1)).toBe(committed);
  });
});
