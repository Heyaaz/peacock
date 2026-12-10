/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_PASTED_TEXTS, PASTE_TILE_THRESHOLD } from "../composer-paste";
import { Composer, saveComposerQueue, type ComposerProps } from "./composer";
import { clearPastedTexts, pastedTextsOf } from "./composer-pastes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LONG = "log line\n".repeat(600);

afterEach(() => {
  delete (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop;
  document.body.replaceChildren();
});

async function mount(overrides: Partial<ComposerProps> = {}) {
  const sessionId = overrides.sessionId ?? crypto.randomUUID();
  saveComposerQueue(sessionId, []);
  const send = vi.fn(async () => undefined);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const props = (extra: Partial<ComposerProps>): ComposerProps => ({
    sessionId,
    running: false,
    sessionTitle: "Test",
    workspace: "/repo",
    workspaces: ["/repo"],
    commands: [],
    configOptions: [],
    runningSubmission: "queue",
    onSend: send,
    onCancel: vi.fn(async () => undefined),
    onFlushQueued: vi.fn(async () => undefined),
    onCompact: () => {},
    onNewSession: () => {},
    onWorkspaceChange: () => {},
    onConfigChange: () => {},
    onCycleThinking: () => {},
    ...overrides,
    ...extra,
  });
  await act(async () => root.render(createElement(Composer, props({}))));
  return {
    sessionId,
    node,
    send,
    textarea: () => node.querySelector("textarea")!,
    rerender: (extra: Partial<ComposerProps>) =>
      act(async () => root.render(createElement(Composer, props(extra)))),
    close: async () => {
      await act(async () => root.unmount());
      clearPastedTexts(sessionId);
      saveComposerQueue(sessionId, []);
    },
  };
}

async function type(textarea: HTMLTextAreaElement, text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.setSelectionRange(text.length, text.length);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Fires a paste and answers whether the composer took it over from the textarea. */
async function paste(
  textarea: HTMLTextAreaElement,
  clipboard: { text?: string; files?: File[] },
): Promise<boolean> {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: {
      getData: (type: string) => (type === "text/plain" ? (clipboard.text ?? "") : ""),
      files: clipboard.files ?? [],
      items: [],
    },
  });
  await act(async () => {
    textarea.dispatchEvent(event);
  });
  return event.defaultPrevented;
}

async function press(textarea: HTMLTextAreaElement, key: string): Promise<void> {
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

async function click(element: Element | null | undefined): Promise<void> {
  await act(async () => {
    (element as HTMLElement).click();
  });
}

const tiles = (node: HTMLElement) => [...node.querySelectorAll(".paste-tile")];

describe("composer paste", () => {
  it("leaves a short text to the textarea", async () => {
    const test = await mount();
    try {
      expect(await paste(test.textarea(), { text: "just a line" })).toBe(false);
      expect(tiles(test.node)).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it("holds a text over 4,000 characters as a tile and leaves the box alone", async () => {
    const test = await mount();
    try {
      await type(test.textarea(), "look at this");
      expect(await paste(test.textarea(), { text: LONG })).toBe(true);
      expect(test.textarea().value).toBe("look at this");
      expect(tiles(test.node)).toHaveLength(1);
      expect(test.node.querySelector(".paste-tile-label")?.textContent).toBe("붙여넣은 텍스트");
      expect(test.node.querySelector(".paste-tile small")?.textContent).toBe("601줄 · 5,400자");
      expect(test.node.querySelector("[role=status]")?.textContent).toContain("붙여넣은 텍스트");
    } finally {
      await test.close();
    }
  });

  it("numbers the tiles after the first and stops holding at the cap", async () => {
    const test = await mount();
    try {
      for (let held = 0; held < MAX_PASTED_TEXTS; held += 1)
        expect(await paste(test.textarea(), { text: LONG })).toBe(true);
      expect([...test.node.querySelectorAll(".paste-tile-label")].map((node) => node.textContent)).toEqual([
        "붙여넣은 텍스트",
        "붙여넣은 텍스트 2",
        "붙여넣은 텍스트 3",
        "붙여넣은 텍스트 4",
        "붙여넣은 텍스트 5",
      ]);
      expect(await paste(test.textarea(), { text: LONG })).toBe(false);
      expect(tiles(test.node)).toHaveLength(MAX_PASTED_TEXTS);
    } finally {
      await test.close();
    }
  });

  it("puts the text back in the box when its tile is pressed", async () => {
    const test = await mount();
    try {
      await type(test.textarea(), "look:");
      await paste(test.textarea(), { text: LONG });
      await click(test.node.querySelector(".paste-tile-open"));
      expect(test.textarea().value).toBe(`look:\n${LONG}`);
      expect(tiles(test.node)).toEqual([]);
      expect(pastedTextsOf(test.sessionId)).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it("drops a tile without a trace when its remove button is pressed", async () => {
    const test = await mount();
    try {
      await paste(test.textarea(), { text: LONG });
      await click(test.node.querySelector(".paste-tile-remove"));
      expect(tiles(test.node)).toEqual([]);
      expect(test.textarea().value).toBe("");
      // Nothing is left to send.
      expect(test.node.querySelector(".send-button:not(.send-button--stop)")).toBeNull();
    } finally {
      await test.close();
    }
  });

  it("sends the typed words and the held paste as one message, then clears the tile", async () => {
    const test = await mount();
    try {
      await type(test.textarea(), "why did it fail?");
      await paste(test.textarea(), { text: LONG });
      await press(test.textarea(), "Enter");
      expect(test.send).toHaveBeenCalledTimes(1);
      expect(test.send).toHaveBeenCalledWith({
        text: `why did it fail?\n\n${LONG.trimEnd()}`,
        images: [],
        files: [],
      });
      expect(tiles(test.node)).toEqual([]);
      expect(test.textarea().value).toBe("");
    } finally {
      await test.close();
    }
  });

  it("lets a paste alone be sent", async () => {
    const test = await mount();
    try {
      await paste(test.textarea(), { text: LONG });
      expect(test.node.querySelector(".send-button:not(.send-button--stop)")).not.toBeNull();
      await press(test.textarea(), "Enter");
      expect(test.send).toHaveBeenCalledWith({ text: LONG.trimEnd(), images: [], files: [] });
    } finally {
      await test.close();
    }
  });

  it("treats a draft holding a paste like one with an attachment, not as a command", async () => {
    // `/review` alone is fired at the runtime at once, even in a running turn; with a paste beside
    // it the draft is a prompt, held for the turn's end like one with a picture.
    const test = await mount({ running: true, commands: [{ name: "review", description: "Review a target" }] });
    try {
      await type(test.textarea(), "/review src");
      await paste(test.textarea(), { text: LONG });
      await press(test.textarea(), "Enter");
      expect(test.send).not.toHaveBeenCalled();
      expect(test.node.querySelector(".composer-queue-items")?.textContent).toContain("/review src");
    } finally {
      await test.close();
    }
  });

  it("reads commands from what was typed, so a paste that starts with ! or / is just text", async () => {
    const test = await mount({ running: true, commands: [{ name: "!", description: "Run a shell command" }, { name: "review", description: "Review a target" }] });
    try {
      await paste(test.textarea(), { text: `!ls\n${LONG}` });
      await press(test.textarea(), "Enter");
      // Held for the turn's end like any message, not fired at once as a `!command`.
      expect(test.send).not.toHaveBeenCalled();
      expect(test.node.querySelector(".composer-queue-items")?.textContent).toContain("!ls");
    } finally {
      await test.close();
    }
  });

  it("keeps each session's tiles to itself", async () => {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const test = await mount({ sessionId: first });
    try {
      await paste(test.textarea(), { text: LONG });
      expect(tiles(test.node)).toHaveLength(1);
      await test.rerender({ sessionId: second });
      expect(tiles(test.node)).toEqual([]);
      await test.rerender({ sessionId: first });
      expect(tiles(test.node)).toHaveLength(1);
    } finally {
      clearPastedTexts(second);
      await test.close();
    }
  });

  it("attaches a pasted screenshot the way a drop does", async () => {
    const test = await mount();
    try {
      const picture = new File([new Uint8Array([1, 2, 3])], "image.png", { type: "image/png" });
      expect(await paste(test.textarea(), { files: [picture] })).toBe(true);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(test.node.querySelector('.composer-images img[alt="image.png"]')).not.toBeNull();
      expect(test.textarea().value).toBe("");
    } finally {
      await test.close();
    }
  });

  it("types the text of a clipboard that also carries a picture of it", async () => {
    const test = await mount();
    try {
      const picture = new File([new Uint8Array([1])], "image.png", { type: "image/png" });
      expect(await paste(test.textarea(), { text: "42", files: [picture] })).toBe(false);
      expect(test.node.querySelector(".composer-images")).toBeNull();
    } finally {
      await test.close();
    }
  });

  it("uses the same threshold the rules do", () => {
    expect(PASTE_TILE_THRESHOLD).toBe(4_000);
  });
});
