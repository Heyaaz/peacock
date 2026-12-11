/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { AgentConfigOption } from "../backend/types";
import { Composer, saveComposerQueue, type ComposerProps } from "./composer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MODEL: AgentConfigOption = {
  id: "model",
  name: "모델",
  category: "model",
  type: "select",
  currentValue: "gpt-a",
  options: [{ value: "gpt-a", name: "GPT A", kind: "model" }],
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

const COMMANDS = [
  { name: "compact", description: "압축" },
  { name: "new", description: "새 세션" },
  { name: "model", description: "모델" },
  { name: "effort", description: "추론" },
  { name: "steer", description: "지시" },
  { name: "abort", description: "중단" },
];

async function mount(overrides: Partial<ComposerProps> = {}, withCallbacks = true) {
  const sessionId = crypto.randomUUID();
  saveComposerQueue(sessionId, []);
  const send = vi.fn(async () => undefined);
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  const callbacks: Partial<ComposerProps> = withCallbacks
    ? {
        onCompact: vi.fn(),
        onNewSession: vi.fn(),
        onWorkspaceChange: vi.fn(),
        onConfigChange: vi.fn(),
        onCycleThinking: vi.fn(),
      }
    : {};
  await act(async () =>
    root.render(
      createElement(Composer, {
        sessionId,
        running: false,
        sessionTitle: "Test",
        workspace: "/repo",
        workspaces: ["/repo", "/other"],
        commands: COMMANDS,
        configOptions: [MODEL, THINKING],
        modelDisplay: "GPT A",
        usagePercent: 12.3,
        runningSubmission: "queue",
        onSend: send,
        onCancel: vi.fn(async () => undefined),
        onFlushQueued: vi.fn(async () => undefined),
        ...callbacks,
        ...overrides,
      }),
    ),
  );
  return {
    node,
    send,
    callbacks,
    close: async () => {
      await act(async () => root.unmount());
      node.remove();
      saveComposerQueue(sessionId, []);
    },
  };
}

async function type(node: HTMLElement, text: string): Promise<void> {
  const input = node.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const paletteNames = (node: HTMLElement): string[] =>
  [...node.querySelectorAll(".command-palette-item")].map((item) =>
    /\/[a-z:]+/u.exec(item.textContent ?? "")?.[0] ?? "",
  );

describe("the composer on a backend that cannot compact, start, switch folders, or change the model", () => {
  it("keeps the desktop's controls and commands when it is given the callbacks", async () => {
    const test = await mount();
    try {
      expect(test.node.querySelector(".workspace-switcher")).not.toBeNull();
      expect(test.node.querySelector(".composer-model > button")).not.toBeNull();
      expect(test.node.querySelector(".composer-model__label")).toBeNull();
      await type(test.node, "/");
      expect(paletteNames(test.node)).toEqual(
        expect.arrayContaining(["/compact", "/new", "/model", "/effort"]),
      );
    } finally {
      await test.close();
    }
  });

  it("draws no folder switcher and no model button, but still says which model it is on", async () => {
    const test = await mount({}, false);
    try {
      expect(test.node.querySelector(".workspace-switcher")).toBeNull();
      expect(test.node.querySelector(".composer-model > button")).toBeNull();
      const label = test.node.querySelector(".composer-model__label");
      expect(label?.textContent).toContain("GPT A");
      expect(label?.textContent).toContain("컨텍스트 12.3%");
      expect(label?.tagName).toBe("SPAN");
    } finally {
      await test.close();
    }
  });

  it("does not list /compact, /new, /model or /effort, and leaves the rest of the palette alone", async () => {
    const test = await mount({}, false);
    try {
      await type(test.node, "/");
      expect(paletteNames(test.node)).toEqual(expect.arrayContaining(["/steer", "/abort"]));
      expect(paletteNames(test.node)).not.toContain("/compact");
      expect(paletteNames(test.node)).not.toContain("/new");
      expect(paletteNames(test.node)).not.toContain("/model");
      expect(paletteNames(test.node)).not.toContain("/effort");
    } finally {
      await test.close();
    }
  });

  it("answers a typed /model with the reason instead of sending it to the model", async () => {
    const test = await mount({}, false);
    try {
      await type(test.node, "/model gpt-b");
      const form = test.node.querySelector("form")!;
      await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
      expect(test.send).not.toHaveBeenCalled();
      expect(test.node.textContent).toContain("데스크톱 앱에서만");
    } finally {
      await test.close();
    }
  });

  it("leaves ⇧⇥ to the browser where the effort cannot be stepped", async () => {
    const shiftTab = () => new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    const onCycleThinking = vi.fn();
    const withKey = await mount({ onCycleThinking });
    try {
      const taken = shiftTab();
      await act(async () => {
        window.dispatchEvent(taken);
      });
      expect(onCycleThinking).toHaveBeenCalledTimes(1);
      expect(taken.defaultPrevented).toBe(true);
    } finally {
      await withKey.close();
    }
    const without = await mount({}, false);
    try {
      const left = shiftTab();
      await act(async () => {
        window.dispatchEvent(left);
      });
      expect(left.defaultPrevented).toBe(false);
    } finally {
      await without.close();
    }
  });
});
