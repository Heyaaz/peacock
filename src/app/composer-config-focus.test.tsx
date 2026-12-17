/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentConfigOption } from "../backend/types";
import { Composer, saveComposerQueue, type ComposerProps } from "./composer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MODEL: AgentConfigOption = {
  id: "model",
  name: "모델",
  category: "model",
  type: "select",
  currentValue: "gpt-a",
  options: [
    { value: "gpt-a", name: "GPT A", kind: "model" },
    { value: "gpt-b", name: "GPT B", kind: "model" },
  ],
};

const THINKING: AgentConfigOption = {
  id: "thinking",
  name: "추론",
  category: "thought_level",
  type: "select",
  currentValue: "low",
  options: [
    { value: "low", name: "low" },
    { value: "high", name: "high" },
  ],
};

async function mount(overrides: Partial<ComposerProps> = {}) {
  const sessionId = crypto.randomUUID();
  saveComposerQueue(sessionId, []);
  const onConfigChange = vi.fn();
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
        commands: [{ name: "effort", description: "Reasoning effort" }],
        configOptions: [MODEL, THINKING],
        runningSubmission: "queue",
        onSend: vi.fn(async () => undefined),
        onCancel: vi.fn(async () => undefined),
        onFlushQueued: vi.fn(async () => undefined),
        onCompact: () => {},
        onNewSession: () => {},
        onWorkspaceChange: () => {},
        onConfigChange,
        onCycleThinking: () => {},
        ...overrides,
      }),
    ),
  );
  return {
    node,
    onConfigChange,
    close: async () => {
      await act(async () => root.unmount());
      node.remove();
      saveComposerQueue(sessionId, []);
    },
  };
}

async function nextFrame(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

function inDesktopApp(hover: boolean = true): void {
  Object.defineProperty(window, "agentControlDesktop", {
    configurable: true,
    writable: true,
    value: { gjc: {}, onCycleEffort: () => () => undefined },
  });
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: hover ? query === "(hover: hover)" : query === "(hover: none)", media: query }));
}

describe("composer after a model or reasoning pick", () => {
  beforeEach(() => inDesktopApp());
  afterEach(() => {
    delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
    vi.unstubAllGlobals();
  });

  async function pickGptB(test: Awaited<ReturnType<typeof mount>>): Promise<void> {
    await act(async () => test.node.querySelector<HTMLButtonElement>(".composer-model > button")!.click());
    const row = [...test.node.querySelectorAll<HTMLElement>(".model-catalog-row")].find(
      (entry) => entry.textContent?.includes("gpt-b") || entry.textContent?.includes("GPT B"),
    );
    expect(row).toBeDefined();
    await act(async () => {
      row!.setAttribute("tabindex", "-1");
      row!.focus();
      row!.click();
    });
    await nextFrame();
    expect(test.onConfigChange).toHaveBeenCalledWith("model", "gpt-b");
    expect(test.node.querySelector(".model-catalog-picker")).toBeNull();
  }

  it("leaves the focus alone on a screen with nothing to hover with, so no keyboard comes up", async () => {
    inDesktopApp(false);
    const test = await mount();
    try {
      await pickGptB(test);
      expect(document.activeElement).not.toBe(test.node.querySelector("textarea"));
    } finally {
      await test.close();
    }
  });

  it("leaves the focus alone in the remote client, which has no desktop bridge", async () => {
    delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
    const test = await mount();
    try {
      await pickGptB(test);
      expect(document.activeElement).not.toBe(test.node.querySelector("textarea"));
    } finally {
      await test.close();
    }
  });

  it("gives the focus back to the message box when a model is chosen", async () => {
    const test = await mount();
    try {
      await act(async () => test.node.querySelector<HTMLButtonElement>(".composer-model > button")!.click());
      const picker = test.node.querySelector(".model-catalog-picker");
      expect(picker).not.toBeNull();
      const row = [...test.node.querySelectorAll<HTMLElement>(".model-catalog-row")].find((entry) =>
        entry.textContent?.includes("gpt-b") || entry.textContent?.includes("GPT B"),
      );
      expect(row).toBeDefined();
      await act(async () => {
        row!.setAttribute("tabindex", "-1");
        row!.focus();
        row!.click();
      });
      await nextFrame();
      expect(test.onConfigChange).toHaveBeenCalledWith("model", "gpt-b");
      expect(test.node.querySelector(".model-catalog-picker")).toBeNull();
      expect(document.activeElement).toBe(test.node.querySelector("textarea"));
    } finally {
      await test.close();
    }
  });

  it("gives the focus back to the message box when a reasoning level is chosen", async () => {
    const test = await mount();
    try {
      const textarea = test.node.querySelector("textarea")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "/effort");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => test.node.querySelector<HTMLButtonElement>(".command-palette-item")!.click());
      const menu = test.node.querySelector(".config-option-menu--effort");
      expect(menu).not.toBeNull();
      const high = [...menu!.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "high");
      await act(async () => {
        high!.focus();
        high!.click();
      });
      await nextFrame();
      expect(test.onConfigChange).toHaveBeenCalledWith("thinking", "high");
      expect(test.node.querySelector(".config-option-menu--effort")).toBeNull();
      expect(document.activeElement).toBe(test.node.querySelector("textarea"));
    } finally {
      await test.close();
    }
  });

  it("leaves the focus where it is for a thinking level picked inside the open model menu", async () => {
    const test = await mount();
    try {
      await act(async () => test.node.querySelector<HTMLButtonElement>(".composer-model > button")!.click());
      const level = [...test.node.querySelectorAll<HTMLButtonElement>(".model-catalog-thinking button")].find(
        (button) => button.textContent === "high",
      );
      await act(async () => {
        level!.focus();
        level!.click();
      });
      await nextFrame();
      expect(test.onConfigChange).toHaveBeenCalledWith("thinking", "high");
      expect(test.node.querySelector(".model-catalog-picker")).not.toBeNull();
      expect(document.activeElement).not.toBe(test.node.querySelector("textarea"));
    } finally {
      await test.close();
    }
  });
});

describe("composer model menu", () => {
  beforeEach(() => inDesktopApp());
  afterEach(() => {
    delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
    vi.unstubAllGlobals();
  });

  it("asks for the model list when the menu opens with only the current model", async () => {
    const onModelMenuOpen = vi.fn();
    const test = await mount({
      configOptions: [{ ...MODEL, options: [MODEL.options![0]!] }, THINKING],
      onModelMenuOpen,
    });
    try {
      await act(async () => test.node.querySelector<HTMLButtonElement>(".composer-model > button")!.click());
      expect(onModelMenuOpen).toHaveBeenCalledTimes(1);
    } finally {
      await test.close();
    }
  });

  it("does not ask again when the model list is already loaded", async () => {
    const onModelMenuOpen = vi.fn();
    const test = await mount({ onModelMenuOpen });
    try {
      await act(async () => test.node.querySelector<HTMLButtonElement>(".composer-model > button")!.click());
      expect(onModelMenuOpen).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });
});
