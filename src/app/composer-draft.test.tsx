/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileAttachment } from "../../shared/agent-contract";
import {
  DRAFT_KEPT_MS,
  DRAFT_SAVE_DELAY_MS,
  draftKey,
  forgetDraftClaims,
  readStoredDraft,
} from "../composer-draft-store";
import type { DraftAttachmentRef } from "../composer-draft-store";
import { Composer, saveComposerQueue, type ComposerProps } from "./composer";
import { clearPastedTexts } from "./composer-pastes";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = Date.UTC(2026, 11, 11, 12);
const LONG = "log line\n".repeat(600);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(NOW);
  window.localStorage.clear();
  // A new page has claimed nothing yet.
  forgetDraftClaims();
});

afterEach(() => {
  vi.useRealTimers();
  delete (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop;
  window.localStorage.clear();
  document.body.replaceChildren();
});

function seed(
  sessionId: string,
  draft: { text?: string; pastes?: string[]; attachments?: DraftAttachmentRef[]; savedAt?: number },
): void {
  window.localStorage.setItem(
    draftKey(sessionId),
    JSON.stringify({
      version: 1,
      text: draft.text ?? "",
      pastes: draft.pastes ?? [],
      attachments: draft.attachments ?? [],
      savedAt: draft.savedAt ?? NOW,
    }),
  );
}

const stored = (sessionId: string) => readStoredDraft(sessionId, window.localStorage, NOW);

async function mount(overrides: Partial<ComposerProps> = {}) {
  const sessionId = overrides.sessionId ?? crypto.randomUUID();
  saveComposerQueue(sessionId, []);
  const send = vi.fn(async () => undefined);
  const node = document.createElement("div");
  // The drop target is the app shell around the composer.
  node.className = "app-shell";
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

async function paste(textarea: HTMLTextAreaElement, text: string): Promise<void> {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { getData: (kind: string) => (kind === "text/plain" ? text : ""), files: [], items: [] },
  });
  await act(async () => {
    textarea.dispatchEvent(event);
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

const tiles = (node: HTMLElement) => node.querySelectorAll(".paste-tile").length;
const lines = (node: HTMLElement) =>
  [...node.querySelectorAll(".composer-rejected li")].map((line) => line.textContent);

describe("a draft kept across a restart", () => {
  it("is put back the first time its session is shown, with its pastes", async () => {
    const id = crypto.randomUUID();
    seed(id, { text: "half written", pastes: [LONG] });
    const test = await mount({ sessionId: id });
    try {
      expect(test.textarea().value).toBe("half written");
      expect(tiles(test.node)).toBe(1);
      expect(test.node.querySelector(".send-button:not(.send-button--stop)")).not.toBeNull();
      // Restoring is not an edit: the stored draft is neither lost nor made to look new.
      await advance(DRAFT_SAVE_DELAY_MS * 3);
      expect(stored(id)).toMatchObject({ text: "half written", pastes: [LONG], savedAt: NOW });
    } finally {
      await test.close();
    }
  });

  it("is not put back after 30 days, and is forgotten", async () => {
    const id = crypto.randomUUID();
    seed(id, { text: "stale", savedAt: NOW - DRAFT_KEPT_MS - 1 });
    const test = await mount({ sessionId: id });
    try {
      expect(test.textarea().value).toBe("");
      expect(window.localStorage.getItem(draftKey(id))).toBeNull();
    } finally {
      await test.close();
    }
  });

  it("is put back once: clearing it afterwards is not undone by the stored copy", async () => {
    const id = crypto.randomUUID();
    seed(id, { text: "half written" });
    const test = await mount({ sessionId: id });
    try {
      await type(test.textarea(), "");
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(window.localStorage.getItem(draftKey(id))).toBeNull();
      await test.close();
      const again = await mount({ sessionId: id });
      expect(again.textarea().value).toBe("");
      await again.close();
    } finally {
      await test.close().catch(() => undefined);
    }
  });
});

describe("keeping the draft as it is typed", () => {
  it("writes after the last key, not on every key", async () => {
    const test = await mount();
    try {
      await type(test.textarea(), "h");
      await type(test.textarea(), "half");
      expect(window.localStorage.getItem(draftKey(test.sessionId))).toBeNull();
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(test.sessionId)?.text).toBe("half");
    } finally {
      await test.close();
    }
  });

  it("keeps a held paste with the words", async () => {
    const test = await mount();
    try {
      await type(test.textarea(), "look");
      await paste(test.textarea(), LONG);
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(test.sessionId)).toMatchObject({ text: "look", pastes: [LONG] });
    } finally {
      await test.close();
    }
  });

  it("forgets the draft when it is emptied", async () => {
    const test = await mount();
    try {
      await type(test.textarea(), "oops");
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(test.sessionId)).toBeDefined();
      await type(test.textarea(), "");
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(window.localStorage.getItem(draftKey(test.sessionId))).toBeNull();
    } finally {
      await test.close();
    }
  });

  it("forgets the draft the moment its message is sent", async () => {
    const test = await mount();
    try {
      await type(test.textarea(), "hello");
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(test.sessionId)?.text).toBe("hello");
      await act(async () => {
        test.textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(test.send).toHaveBeenCalledTimes(1);
      expect(window.localStorage.getItem(draftKey(test.sessionId))).toBeNull();
      await advance(DRAFT_SAVE_DELAY_MS * 3);
      expect(window.localStorage.getItem(draftKey(test.sessionId))).toBeNull();
    } finally {
      await test.close();
    }
  });

  it("forgets a sent draft even when the write for it was still waiting", async () => {
    const test = await mount();
    try {
      await type(test.textarea(), "quick");
      await act(async () => {
        test.textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      await advance(DRAFT_SAVE_DELAY_MS * 3);
      expect(window.localStorage.getItem(draftKey(test.sessionId))).toBeNull();
    } finally {
      await test.close();
    }
  });

  it("writes a session's draft before moving to another, and never files it under the new one", async () => {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const test = await mount({ sessionId: first });
    try {
      await type(test.textarea(), "for the first");
      await paste(test.textarea(), LONG);
      // No timer has run: the move itself must write it.
      await test.rerender({ sessionId: second });
      expect(stored(first)).toMatchObject({ text: "for the first", pastes: [LONG] });
      expect(test.textarea().value).toBe("");
      expect(tiles(test.node)).toBe(0);
      await advance(DRAFT_SAVE_DELAY_MS * 3);
      expect(window.localStorage.getItem(draftKey(second))).toBeNull();
      // Typing in the second does not disturb the first.
      await type(test.textarea(), "for the second");
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(second)?.text).toBe("for the second");
      expect(stored(first)?.text).toBe("for the first");
    } finally {
      clearPastedTexts(second);
      await test.close();
    }
  });

  it("brings back the second session's stored draft when it is first shown", async () => {
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    seed(second, { text: "waiting in the second", pastes: [LONG] });
    const test = await mount({ sessionId: first });
    try {
      await type(test.textarea(), "typing in the first");
      await test.rerender({ sessionId: second });
      expect(test.textarea().value).toBe("waiting in the second");
      expect(tiles(test.node)).toBe(1);
      await test.rerender({ sessionId: first });
      expect(test.textarea().value).toBe("typing in the first");
      expect(tiles(test.node)).toBe(0);
    } finally {
      clearPastedTexts(second);
      await test.close();
    }
  });

  it("writes what is waiting when the composer goes away", async () => {
    const test = await mount();
    await type(test.textarea(), "last words");
    await test.close();
    expect(stored(test.sessionId)?.text).toBe("last words");
  });
});

function installWorkspace(present: string[]) {
  const attachWorkspaceFiles = vi.fn(async (_session: string, paths: string[]): Promise<FileAttachment[]> => {
    if (!present.includes(paths[0]!)) throw new Error("no such file");
    return paths.map((path) => ({
      id: `file-${path}`,
      name: path.slice(path.lastIndexOf("/") + 1),
      mimeType: "text/plain",
      size: 4,
      token: "t".repeat(43),
      label: path,
    }));
  });
  (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop = {
    gjc: { attachWorkspaceFiles, listWorkspaceFiles: vi.fn(async () => ({ files: [], truncated: false, source: "git" })) },
    settings: { discardAttachments: vi.fn(async () => undefined) },
    onCycleEffort: () => () => {},
  };
  return attachWorkspaceFiles;
}

/** The desktop bridge for files dropped on the composer: every file has a path and is accepted. */
function installBridge() {
  installWorkspace([]);
  const settings = (window as unknown as { agentControlDesktop: { settings: Record<string, unknown> } }).agentControlDesktop.settings;
  settings.isNativeFile = () => true;
  settings.prepareFiles = async (files: File[]) =>
    files.map((file) => ({ id: `file-${file.name}`, name: file.name, mimeType: "text/plain", size: 1, token: "t".repeat(43) }));
  settings.prepareImages = async (files: File[]) =>
    files.map((file) => ({ id: `image-${file.name}`, name: file.name, mimeType: file.type, token: "t".repeat(43), data: "AAAA" }));
}

async function dropFiles(shell: HTMLElement, files: File[]): Promise<void> {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { types: ["Files"], files } });
  await act(async () => {
    shell.dispatchEvent(event);
    await Promise.resolve();
  });
}

describe("attachments in a kept draft", () => {
  const attachments: DraftAttachmentRef[] = [
    { kind: "file", name: "a.ts", label: "src/a.ts" },
    { kind: "file", name: "gone.ts", label: "src/gone.ts" },
    { kind: "image", name: "shot.png" },
    { kind: "file", name: "dropped.log" },
  ];

  it("leases an @ file again, and names every other one to attach again", async () => {
    const attach = installWorkspace(["src/a.ts"]);
    const id = crypto.randomUUID();
    seed(id, { text: "see these", attachments });
    const test = await mount({ sessionId: id });
    try {
      await advance(0);
      expect(attach).toHaveBeenCalledWith(id, ["src/a.ts"]);
      expect(attach).toHaveBeenCalledWith(id, ["src/gone.ts"]);
      expect(attach).toHaveBeenCalledTimes(2);
      expect([...test.node.querySelectorAll(".attachment-chip > span")].map((span) => span.textContent)).toEqual([
        "src/a.ts",
      ]);
      expect(lines(test.node)).toEqual([
        "src/gone.ts: 파일을 찾지 못했습니다. 다시 첨부하세요.",
        "shot.png: 앱을 다시 시작하거나 새로 고친 뒤에는 되살릴 수 없습니다. 다시 첨부하세요.",
        "dropped.log: 앱을 다시 시작하거나 새로 고친 뒤에는 되살릴 수 없습니다. 다시 첨부하세요.",
      ]);
      expect(test.textarea().value).toBe("see these");
      // What is back is kept, and so is what is still to be attached again: the stored draft goes on
      // naming it, in the draft written as it was restored and after.
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(id)).toMatchObject({ savedAt: NOW, attachments });
    } finally {
      await test.close();
    }
  });

  it("names every attachment to attach again where there are no workspace files", async () => {
    const id = crypto.randomUUID();
    seed(id, { text: "", attachments: [{ kind: "file", name: "a.ts", label: "src/a.ts" }] });
    const test = await mount({ sessionId: id });
    try {
      await advance(0);
      expect(lines(test.node)).toEqual([
        expect.stringMatching(/^src\/a\.ts: 앱을 다시 시작하거나/u),
      ]);
    } finally {
      await test.close();
    }
  });

  it("names what is not back in the draft written as it is restored, before anything is asked for again", async () => {
    const id = crypto.randomUUID();
    const refs: DraftAttachmentRef[] = [
      { kind: "image", name: "shot.png" },
      { kind: "file", name: "dropped.log" },
    ];
    seed(id, { text: "", attachments: refs });
    const test = await mount({ sessionId: id });
    try {
      // The write that follows the restore, and every later one, still names both.
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(id)?.attachments).toEqual(refs);
      await type(test.textarea(), "typing meanwhile");
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(id)).toMatchObject({ text: "typing meanwhile", attachments: refs });
    } finally {
      await test.close();
    }
  });

  it("stops naming a file once it is attached again, and does not bring the name back when it is removed", async () => {
    installBridge();
    const id = crypto.randomUUID();
    seed(id, {
      text: "",
      attachments: [
        { kind: "image", name: "shot.png" },
        { kind: "file", name: "dropped.log" },
      ],
    });
    const test = await mount({ sessionId: id });
    try {
      await advance(DRAFT_SAVE_DELAY_MS);
      await dropFiles(test.node, [new File(["x"], "dropped.log", { type: "text/plain" })]);
      await advance(DRAFT_SAVE_DELAY_MS);
      // The new attachment answers for the old name: one entry for it, and the image still to come.
      expect(stored(id)?.attachments).toEqual([
        { kind: "file", name: "dropped.log" },
        { kind: "image", name: "shot.png" },
      ]);
      await act(async () =>
        test.node.querySelector<HTMLButtonElement>('.attachment-chip button[aria-label="Remove dropped.log"]')!.click(),
      );
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(id)?.attachments).toEqual([{ kind: "image", name: "shot.png" }]);
    } finally {
      await test.close();
    }
  });

  it("forgets what was still to be attached once the message is sent", async () => {
    const id = crypto.randomUUID();
    seed(id, { text: "words", attachments: [{ kind: "image", name: "shot.png" }] });
    const test = await mount({ sessionId: id });
    try {
      await advance(DRAFT_SAVE_DELAY_MS);
      await act(async () => {
        test.textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(window.localStorage.getItem(draftKey(id))).toBeNull();
      await type(test.textarea(), "the next message");
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(id)).toMatchObject({ text: "the next message", attachments: [] });
    } finally {
      await test.close();
    }
  });

  it("stops naming what was not back once the list that says so is closed", async () => {
    const id = crypto.randomUUID();
    seed(id, {
      text: "words",
      attachments: [
        { kind: "image", name: "shot.png" },
        { kind: "file", name: "dropped.log" },
      ],
    });
    const test = await mount({ sessionId: id });
    try {
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(lines(test.node)).toHaveLength(2);
      expect(stored(id)?.attachments).toHaveLength(2);
      await act(async () =>
        test.node.querySelector<HTMLButtonElement>(".composer-rejected-dismiss")!.click(),
      );
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(lines(test.node)).toEqual([]);
      expect(stored(id)).toMatchObject({ text: "words", attachments: [] });
      // Nor do later changes bring the names back.
      await type(test.textarea(), "more words");
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(id)).toMatchObject({ text: "more words", attachments: [] });
    } finally {
      await test.close();
    }
  });

  it("forgets a draft that was only those names once the list that says so is closed, so a restart does not ask again", async () => {
    const id = crypto.randomUUID();
    seed(id, { text: "", attachments: [{ kind: "image", name: "shot.png" }] });
    const test = await mount({ sessionId: id });
    try {
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(window.localStorage.getItem(draftKey(id))).not.toBeNull();
      await act(async () =>
        test.node.querySelector<HTMLButtonElement>(".composer-rejected-dismiss")!.click(),
      );
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(window.localStorage.getItem(draftKey(id))).toBeNull();
    } finally {
      await test.close();
    }
  });

  it("keeps naming what was not back while the list is open, as another session is shown and back", async () => {
    const id = crypto.randomUUID();
    seed(id, { text: "", attachments: [{ kind: "image", name: "shot.png" }] });
    const test = await mount({ sessionId: id });
    try {
      await advance(DRAFT_SAVE_DELAY_MS);
      await test.rerender({ sessionId: crypto.randomUUID() });
      await test.rerender({ sessionId: id });
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(id)?.attachments).toEqual([{ kind: "image", name: "shot.png" }]);
    } finally {
      await test.close();
    }
  });

  it("keeps the names of what is attached, so the next page can ask for it again", async () => {
    installWorkspace([]);
    const settings = (window as unknown as { agentControlDesktop: { settings: Record<string, unknown> } }).agentControlDesktop.settings;
    settings.isNativeFile = () => true;
    settings.prepareFiles = async (files: File[]) =>
      files.map((file) => ({ id: `file-${file.name}`, name: file.name, mimeType: "text/plain", size: 1, token: "t".repeat(43) }));
    settings.prepareImages = async (files: File[]) =>
      files.map((file) => ({ id: `image-${file.name}`, name: file.name, mimeType: file.type, token: "t".repeat(43), data: "AAAA" }));
    const test = await mount();
    try {
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", {
        value: {
          types: ["Files"],
          files: [new File(["x"], "notes.txt", { type: "text/plain" }), new File(["x"], "shot.png", { type: "image/png" })],
        },
      });
      await act(async () => {
        test.node.dispatchEvent(event);
        await Promise.resolve();
      });
      await advance(DRAFT_SAVE_DELAY_MS);
      expect(stored(test.sessionId)).toMatchObject({
        text: "",
        attachments: [
          { kind: "image", name: "shot.png" },
          { kind: "file", name: "notes.txt" },
        ],
      });
    } finally {
      await test.close();
    }
  });
});
