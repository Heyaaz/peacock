/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { withMentionText } from "../composer-mentions";
import { Composer, saveComposerQueue, type ComposerProps } from "./composer";

/**
 * `@` on a phone (design M6): the host suggests a local session's file names, and the chosen
 * name goes into the draft as text. Nothing of the Mac is attached from a phone.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function mount(overrides: Partial<ComposerProps> = {}) {
  const sessionId = crypto.randomUUID();
  saveComposerQueue(sessionId, []);
  const send = vi.fn(async () => undefined);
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
        onSend: send,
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
  const textarea = node.querySelector("textarea")!;
  return {
    sessionId,
    node,
    textarea,
    send,
    close: async () => {
      await act(async () => root.unmount());
      node.remove();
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

async function press(textarea: HTMLTextAreaElement, key: string): Promise<void> {
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

const options = (node: HTMLElement) =>
  [...node.querySelectorAll(".mention-palette [role=option]")].map((option) => option.getAttribute("title") ?? "");

describe("withMentionText", () => {
  it("writes the chosen path where the token was, with one space after it", () => {
    expect(withMentionText("look at @ren", { start: 8, end: 12, query: "ren" }, "src/renderer.ts")).toEqual({
      value: "look at @src/renderer.ts ",
      caret: 25,
    });
    expect(withMentionText("@ren please", { start: 0, end: 4, query: "ren" }, "a.ts")).toEqual({
      value: "@a.ts please",
      caret: 6,
    });
  });
});

describe("composer @ mentions on a phone", () => {
  it("suggests the host's names and writes the chosen one into the draft instead of attaching it", async () => {
    const listMentionFiles = vi.fn(async () => ({ files: ["README.md", "src/app/renderer.ts"], truncated: false, source: "git" as const }));
    const test = await mount({ listMentionFiles });
    try {
      await type(test.textarea, "fix @ren");
      expect(listMentionFiles).toHaveBeenCalledWith(test.sessionId);
      expect(options(test.node)).toEqual(["src/app/renderer.ts"]);
      await press(test.textarea, "Enter");
      expect(test.textarea.value).toBe("fix @src/app/renderer.ts ");
      expect(test.node.querySelector(".attachment-chip")).toBeNull();
      expect(test.node.querySelector(".mention-palette")).toBeNull();
      expect(test.send).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it("leaves @ as plain text on a view-only device and where no list is offered", async () => {
    const listMentionFiles = vi.fn(async () => ({ files: ["README.md"], truncated: false, source: "git" as const }));
    const viewOnly = await mount({ listMentionFiles, readOnly: true });
    const plain = await mount();
    try {
      await type(plain.textarea, "@REA");
      expect(plain.node.querySelector(".mention-palette")).toBeNull();
      expect(listMentionFiles).not.toHaveBeenCalled();
      expect(viewOnly.node.querySelector(".mention-palette")).toBeNull();
    } finally {
      await viewOnly.close();
      await plain.close();
    }
  });
});
