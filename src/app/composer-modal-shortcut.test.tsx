/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer, saveComposerQueue, type ComposerProps } from "./composer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  delete (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop;
  document.body.replaceChildren();
});

async function mount(overrides: Partial<ComposerProps> = {}) {
  const sessionId = crypto.randomUUID();
  saveComposerQueue(sessionId, []);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  await act(async () =>
    root.render(
      createElement(Composer, {
        sessionId,
        running: false,
        sessionTitle: "Test",
        workspace: "/repo",
        workspaces: ["/repo"],
        commands: [],
        configOptions: [],
        runningSubmission: "queue",
        onSend: vi.fn(async () => undefined),
        onCancel: vi.fn(async () => undefined),
        onFlushQueued: vi.fn(async () => undefined),
        onCompact: () => {},
        onNewSession: () => {},
        onWorkspaceChange: () => {},
        onConfigChange: () => {},
        onCycleThinking: () => {},
        ...overrides,
      }),
    ),
  );
  return {
    textarea: node.querySelector("textarea")!,
    close: async () => {
      await act(async () => root.unmount());
      saveComposerQueue(sessionId, []);
    },
  };
}

/** Presses Shift+Tab on `target` and answers whether anything took the key. */
async function shiftTab(target: Element): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

function dialog(): { dialog: HTMLElement; button: HTMLButtonElement } {
  const box = document.createElement("div");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  const button = document.createElement("button");
  box.append(button);
  document.body.append(box);
  return { dialog: box, button };
}

describe("the effort shortcut", () => {
  it("cycles the thinking level on Shift+Tab in the composer", async () => {
    const cycle = vi.fn();
    const test = await mount({ onCycleThinking: cycle });
    try {
      const event = await shiftTab(test.textarea);
      expect(cycle).toHaveBeenCalledTimes(1);
      expect(event.defaultPrevented).toBe(true);
    } finally {
      await test.close();
    }
  });

  it("leaves Shift+Tab inside a dialog to the dialog, so focus can move and the level is not changed", async () => {
    const cycle = vi.fn();
    const test = await mount({ onCycleThinking: cycle });
    const { button } = dialog();
    try {
      button.focus();
      const event = await shiftTab(button);
      expect(cycle).not.toHaveBeenCalled();
      expect(event.defaultPrevented).toBe(false);
    } finally {
      await test.close();
    }
  });

  it("applies to the dialog itself and to whatever is nested in it", async () => {
    const cycle = vi.fn();
    const test = await mount({ onCycleThinking: cycle });
    const { dialog: box } = dialog();
    const nested = document.createElement("span");
    const deeper = document.createElement("a");
    nested.append(deeper);
    box.append(nested);
    try {
      for (const target of [box, nested, deeper]) {
        expect((await shiftTab(target)).defaultPrevented).toBe(false);
      }
      expect(cycle).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it("leaves Shift+Tab alone with a dialog open even when the key is pressed outside it", async () => {
    // Clicking the picture in the image viewer leaves the focus on the page behind, not in the dialog.
    const cycle = vi.fn();
    const test = await mount({ onCycleThinking: cycle });
    dialog();
    try {
      for (const target of [document.body, test.textarea]) {
        expect((await shiftTab(target)).defaultPrevented).toBe(false);
      }
      expect(cycle).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it("is not stopped by a dialog that is not modal", async () => {
    const cycle = vi.fn();
    const test = await mount({ onCycleThinking: cycle });
    const plain = document.createElement("div");
    plain.setAttribute("role", "dialog");
    document.body.append(plain);
    try {
      expect((await shiftTab(test.textarea)).defaultPrevented).toBe(true);
      expect(cycle).toHaveBeenCalledTimes(1);
    } finally {
      await test.close();
    }
  });

  it("cycles again once the dialog is gone", async () => {
    const cycle = vi.fn();
    const test = await mount({ onCycleThinking: cycle });
    const { dialog: box, button } = dialog();
    try {
      await shiftTab(button);
      expect(cycle).not.toHaveBeenCalled();
      box.remove();
      await shiftTab(test.textarea);
      expect(cycle).toHaveBeenCalledTimes(1);
    } finally {
      await test.close();
    }
  });
});
