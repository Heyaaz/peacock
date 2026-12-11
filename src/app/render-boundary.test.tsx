/**
 * @vitest-environment happy-dom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { CardBoundary, PlainFailureLine, PlainTextFallback } from "./render-boundary";
import { MarkdownBody } from "./transcript-markdown";
import { TranscriptItemView } from "./transcript-item-view";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  logged.mockRestore();
});

async function render(node: ReactNode): Promise<void> {
  await act(async () => {
    root.render(node);
  });
}

function Boom({ message = "card failed" }: { message?: string }): never {
  throw new Error(message);
}

describe("CardBoundary", () => {
  it("replaces only the card that threw and leaves its neighbours", async () => {
    await render(
      createElement(
        "div",
        null,
        createElement("p", { id: "before" }, "before"),
        createElement(
          CardBoundary,
          { name: "card", fallback: createElement("p", { id: "instead" }, "instead") },
          createElement(Boom),
        ),
        createElement("p", { id: "after" }, "after"),
      ),
    );
    expect(host.querySelector("#before")?.textContent).toBe("before");
    expect(host.querySelector("#instead")?.textContent).toBe("instead");
    expect(host.querySelector("#after")?.textContent).toBe("after");
    // The failure is told to the console, not to the conversation.
    expect(logged).toHaveBeenCalledWith(
      "[peacock] a card failed to render:",
      "card",
      expect.any(Error),
      expect.any(String),
    );
  });

  it("stays on the fallback while the input is unchanged and tries again on new input", async () => {
    let attempts = 0;
    function Flaky({ ok }: { ok: boolean }) {
      attempts += 1;
      if (!ok) throw new Error("half-written");
      return createElement("p", { id: "drawn" }, "drawn");
    }
    const view = (ok: boolean, keys: unknown[]) =>
      createElement(
        CardBoundary,
        { name: "flaky", resetKeys: keys, fallback: createElement("p", { id: "instead" }, "instead") },
        createElement(Flaky, { ok }),
      );

    await render(view(false, ["v1"]));
    expect(host.querySelector("#instead")).not.toBeNull();
    const afterFirst = attempts;

    // The same input again does not draw it a second time.
    await render(view(false, ["v1"]));
    expect(attempts).toBe(afterFirst);
    expect(host.querySelector("#instead")).not.toBeNull();

    // New input: drawn again, and this time it works.
    await render(view(true, ["v2"]));
    expect(host.querySelector("#drawn")).not.toBeNull();
    expect(host.querySelector("#instead")).toBeNull();
  });

  it("ends on the plain line when the fallback fails too", async () => {
    await render(
      createElement(
        CardBoundary,
        { name: "card", fallback: createElement(Boom, { message: "fallback failed" }) },
        createElement(Boom),
      ),
    );
    expect(host.querySelector('[data-render-failed="plain"]')?.textContent).toContain(
      "이 항목을 표시하지 못했습니다.",
    );
  });
});

describe("plain fallbacks", () => {
  it("shows a message's formatting failure as the text it was written in", async () => {
    await render(createElement(PlainTextFallback, { text: "**raw**\nline two" }));
    const text = host.querySelector('[data-render-failed="text"]');
    expect(text?.textContent).toBe("**raw**\nline two");
    await render(createElement(PlainFailureLine));
    expect(host.querySelector('[role="note"]')).not.toBeNull();
  });
});

describe("markdown", () => {
  it("shows the source text when the document cannot be drawn", async () => {
    // react-markdown refuses anything but a string, which is how a bad row reaches it.
    await render(
      createElement(
        "div",
        null,
        createElement(MarkdownBody, null, "fine **bold**"),
        createElement(MarkdownBody, null, 12345 as never),
      ),
    );
    expect(host.querySelector("strong")?.textContent).toBe("bold");
    expect(host.querySelector('[data-render-failed="text"]')?.textContent).toBe("12345");
  });
});

const noop = () => undefined;

function itemView(item: unknown, props: Record<string, unknown> = {}): ReactNode {
  return createElement(TranscriptItemView, {
    item: item as TranscriptItem,
    onResolveTool: noop,
    onReadArtifact: noop,
    ...props,
  } as never);
}

const baseTool = {
  id: "call-1",
  sessionId: "session-1",
  kind: "tool",
  name: "bash",
  description: "Run the tests",
  status: "completed",
  createdAt: "now",
  output: "12 passed\nsecond line",
};

describe("transcript rows", () => {
  it("replaces a tool card that throws with one line of its name and result", async () => {
    await render(
      createElement(
        "div",
        null,
        itemView({ ...baseTool, images: {} }),
        itemView({ id: "m1", kind: "message", role: "user", content: "still here", createdAt: "now" }),
      ),
    );
    const line = host.querySelector('[data-render-failed="tool"]');
    expect(line?.textContent).toContain("Bash");
    expect(line?.textContent).toContain("완료");
    expect(line?.textContent).toContain("12 passed");
    expect(line?.textContent).not.toContain("second line");
    expect(host.querySelector(".tool-card")).toBeNull();
    expect(host.textContent).toContain("still here");
  });

  it("keeps the choices of a waiting call whose card could not be drawn", async () => {
    const onResolve = vi.fn();
    await render(
      itemView(
        {
          ...baseTool,
          status: "approval-required",
          images: {},
          permissionOptions: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "reject", name: "Reject", kind: "reject_once" },
          ],
        },
        { onResolveTool: onResolve },
      ),
    );
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".render-failed__options button")];
    expect(buttons).toHaveLength(2);
    await act(async () => {
      buttons[0]!.click();
    });
    expect(onResolve).toHaveBeenCalledWith("call-1", "allow");
  });

  it("offers no choices when the options themselves are what broke the card", async () => {
    await render(
      itemView({ ...baseTool, status: "approval-required", permissionOptions: {} }),
    );
    expect(host.querySelector('[data-render-failed="tool"]')).not.toBeNull();
    expect(host.querySelector(".render-failed__options")).toBeNull();
  });

  it("shows a failed message row's text and still draws the other rows", async () => {
    // An image entry of the wrong shape throws in the message row itself, past the markdown boundary.
    await render(
      createElement(
        "div",
        null,
        itemView({ id: "m1", kind: "message", role: "assistant", content: "the answer", createdAt: "now", images: [null] }),
        itemView({ id: "m2", kind: "message", role: "user", content: "next question", createdAt: "now" }),
      ),
    );
    const failed = host.querySelector('[data-render-failed="item"]');
    expect(failed?.textContent).toContain("the answer");
    expect(host.textContent).toContain("next question");
  });

  it("draws a row again once its data changes", async () => {
    await render(itemView({ ...baseTool, images: {} }));
    expect(host.querySelector('[data-render-failed="tool"]')).not.toBeNull();
    await render(itemView({ ...baseTool, images: undefined, output: "fixed" }));
    expect(host.querySelector('[data-render-failed="tool"]')).toBeNull();
    expect(host.querySelector(".tool-card")).not.toBeNull();
  });
});
