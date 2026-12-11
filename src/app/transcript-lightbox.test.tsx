/**
 * @vitest-environment happy-dom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptItem } from "../backend/types";
import { Transcript } from "./transcript";

class NoopResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function message(id: string, content: string, images = false): TranscriptItem {
  return {
    id,
    sessionId: "s-1",
    kind: "message",
    role: "user",
    content,
    createdAt: "now",
    ...(images ? { images: [{ id: `${id}-i`, name: "shot.png", mimeType: "image/png", data: "AAAA" }] } : {}),
  } as TranscriptItem;
}

/**
 * The transcript mounts only the rows near the view. A lightbox owned by the row its picture
 * sits in would close the moment that row left the window; the transcript owns it instead.
 */
describe("the image lightbox in the transcript", () => {
  let root: Root | undefined;
  let host: HTMLDivElement | undefined;
  const saved = {
    height: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight"),
    width: Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth"),
  };

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    // happy-dom lays nothing out. Give the virtualizer a viewport so that it mounts rows.
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 800 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
      configurable: true,
      get(this: HTMLElement) {
        return this.classList.contains("transcript-slot") ? 140 : 400;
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

  async function paint(items: TranscriptItem[], sessionId = "s-1"): Promise<void> {
    await act(async () => {
      root!.render(createElement(Transcript, { sessionId, items, onResolveTool: () => undefined }) as ReactNode);
    });
  }

  const dialog = () => document.body.querySelector<HTMLElement>(".image-lightbox");

  async function open(): Promise<void> {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await paint([message("m-0", "a"), message("m-1", "with a picture", true)]);
    const picture = host.querySelector<HTMLElement>(".message-images .lightbox-trigger");
    if (!picture) throw new Error("the picture's row did not mount");
    await act(async () => picture.click());
  }

  it("opens outside the transcript, from the picture in a row", async () => {
    await open();
    expect(dialog()).not.toBeNull();
    expect(host?.querySelector(".transcript")?.contains(dialog())).toBe(false);
  });

  it("stays open when the row holding the picture leaves the transcript", async () => {
    await open();
    await paint([message("m-0", "a")]);
    expect(host?.querySelector(".message-images")).toBeNull();
    expect(dialog()).not.toBeNull();
    await act(async () => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(dialog()).toBeNull();
  });

  it("closes for another conversation", async () => {
    await open();
    await paint([message("m-0", "a")], "s-2");
    expect(dialog()).toBeNull();
  });
});
