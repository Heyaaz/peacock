/** @vitest-environment happy-dom */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileAttachment, ImageAttachment } from "../../shared/agent-contract";
import { MAX_MESSAGE_FILES, MAX_MESSAGE_IMAGES, limitReason, unreadableReason } from "../composer-attach";
import { Composer, saveComposerQueue, type ComposerProps } from "./composer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  delete (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop;
  document.body.replaceChildren();
});

function file(name: string, type: string, size = 10): File {
  const made = new File(["x"], name, { type });
  Object.defineProperty(made, "size", { value: size });
  return made;
}

/** The desktop bridge: every file has a path, and the names in `failing` are refused by the host. */
function installBridge(failing: string[] = []) {
  const settings = {
    isNativeFile: vi.fn(() => true),
    prepareImages: vi.fn(async (files: File[]): Promise<ImageAttachment[]> => {
      if (files.some((entry) => failing.includes(entry.name))) throw new Error("host failure");
      return files.map((entry) => ({
        id: `image-${entry.name}`,
        name: entry.name,
        mimeType: entry.type,
        token: "t".repeat(43),
        data: "AAAA",
      }));
    }),
    prepareFiles: vi.fn(async (files: File[]): Promise<FileAttachment[]> => {
      if (files.some((entry) => failing.includes(entry.name))) throw new Error("host failure");
      return files.map((entry) => ({
        id: `file-${entry.name}`,
        name: entry.name,
        mimeType: entry.type || "application/octet-stream",
        size: 10,
        token: "t".repeat(43),
      }));
    }),
    discardAttachments: vi.fn(async () => undefined),
  };
  (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop = {
    settings,
    onCycleEffort: () => () => {},
  };
  return settings;
}

async function mount(overrides: Partial<ComposerProps> = {}) {
  const sessionId = overrides.sessionId ?? crypto.randomUUID();
  saveComposerQueue(sessionId, []);
  const send = vi.fn(async () => undefined);
  // The drop target is the app shell around the composer.
  const shell = document.createElement("div");
  shell.className = "app-shell";
  document.body.append(shell);
  const root = createRoot(shell);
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
    shell,
    send,
    textarea: () => shell.querySelector("textarea")!,
    rerender: (extra: Partial<ComposerProps>) =>
      act(async () => root.render(createElement(Composer, props(extra)))),
    close: async () => {
      await act(async () => root.unmount());
      saveComposerQueue(sessionId, []);
    },
  };
}

async function drop(shell: HTMLElement, files: File[]): Promise<void> {
  const event = new Event("drop", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: { files, types: ["Files"] } });
  await act(async () => {
    shell.dispatchEvent(event);
    // The files are prepared one at a time, each behind an await.
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

const lines = (root: HTMLElement) =>
  [...root.querySelectorAll(".composer-rejected li")].map((line) => line.textContent);
const imageNames = (root: HTMLElement) =>
  [...root.querySelectorAll(".composer-images img")].map((img) => img.getAttribute("alt"));
const fileNames = (root: HTMLElement) =>
  [...root.querySelectorAll(".attachment-chip > span")].map((span) => span.textContent);

describe("composer refusals", () => {
  it("lists a file that cannot be attached with its reason and attaches the rest", async () => {
    installBridge();
    const test = await mount();
    try {
      await drop(test.shell, [file("a.svg", "image/svg+xml"), file("shot.png", "image/png"), file("notes.txt", "text/plain")]);
      expect(imageNames(test.shell)).toEqual(["shot.png"]);
      expect(fileNames(test.shell)).toEqual(["notes.txt"]);
      expect(lines(test.shell)).toEqual([
        "a.svg: 지원하지 않는 형식입니다. PNG, JPEG, WebP, GIF만 첨부할 수 있습니다.",
      ]);
      expect(test.shell.querySelector(".composer-rejected")?.getAttribute("role")).toBe("alert");
    } finally {
      await test.close();
    }
  });

  it("gives each refused file its own line instead of one for the batch", async () => {
    installBridge(["bad.log"]);
    const test = await mount();
    try {
      await drop(test.shell, [
        file("a.svg", "image/svg+xml"),
        file("bad.log", "text/plain"),
        file("huge.zip", "application/zip", 30 * 1024 * 1024),
      ]);
      expect(lines(test.shell)).toEqual([
        expect.stringMatching(/^a\.svg: 지원하지 않는 형식/u),
        `bad.log: ${unreadableReason("file")}`,
        "huge.zip: 25 MiB를 넘어 첨부할 수 없습니다.",
      ]);
      expect(imageNames(test.shell)).toEqual([]);
      expect(fileNames(test.shell)).toEqual([]);
    } finally {
      await test.close();
    }
  });

  it("names the files the cap left out", async () => {
    installBridge();
    const test = await mount();
    try {
      const batch = (from: number, count: number) =>
        Array.from({ length: count }, (_, index) => file(`p${from + index}.png`, "image/png"));
      await drop(test.shell, batch(1, 4));
      expect(lines(test.shell)).toEqual([]);
      await drop(test.shell, batch(5, 4));
      expect(imageNames(test.shell)).toEqual(["p1.png", "p2.png", "p3.png", "p4.png", "p5.png", "p6.png"]);
      expect(lines(test.shell)).toEqual([
        `p7.png: ${limitReason("image")}`,
        `p8.png: ${limitReason("image")}`,
      ]);
      expect(MAX_MESSAGE_IMAGES).toBe(6);
    } finally {
      await test.close();
    }
  });

  it("counts a drop still being prepared against the cap, so two at once cannot both fill it", async () => {
    const settings = installBridge();
    const test = await mount();
    try {
      const batch = (from: number) =>
        Array.from({ length: 4 }, (_, index) => file(`p${from + index}.png`, "image/png"));
      const dropEvent = (files: File[]) => {
        const event = new Event("drop", { bubbles: true, cancelable: true });
        Object.defineProperty(event, "dataTransfer", { value: { files, types: ["Files"] } });
        return event;
      };
      await act(async () => {
        test.shell.dispatchEvent(dropEvent(batch(1)));
        test.shell.dispatchEvent(dropEvent(batch(5)));
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(imageNames(test.shell)).toHaveLength(MAX_MESSAGE_IMAGES);
      expect(lines(test.shell)).toHaveLength(2);
      // The two that would not fit were never leased, so there is nothing to give back.
      expect(settings.prepareImages).toHaveBeenCalledTimes(MAX_MESSAGE_IMAGES);
      expect(settings.discardAttachments).not.toHaveBeenCalled();
    } finally {
      await test.close();
    }
  });

  it("names the files past the file cap too, without preparing them", async () => {
    const settings = installBridge();
    const test = await mount();
    try {
      await drop(
        test.shell,
        Array.from({ length: MAX_MESSAGE_FILES + 2 }, (_, index) => file(`f${index}.txt`, "text/plain")),
      );
      expect(fileNames(test.shell)).toHaveLength(MAX_MESSAGE_FILES);
      expect(lines(test.shell)).toEqual([
        `f5.txt: ${limitReason("file")}`,
        `f6.txt: ${limitReason("file")}`,
      ]);
      expect(settings.prepareFiles).toHaveBeenCalledTimes(MAX_MESSAGE_FILES);
    } finally {
      await test.close();
    }
  });

  it("opens the attachment box for a refusal and closes it when the list is dismissed", async () => {
    installBridge();
    const test = await mount();
    try {
      const box = () => test.shell.querySelector(".composer-collapse")!;
      expect(box().hasAttribute("inert")).toBe(true);
      await drop(test.shell, [file("a.svg", "image/svg+xml")]);
      expect(box().hasAttribute("inert")).toBe(false);
      await act(async () => test.shell.querySelector<HTMLButtonElement>(".composer-rejected-dismiss")!.click());
      expect(box().hasAttribute("inert")).toBe(true);
    } finally {
      await test.close();
    }
  });

  it("closes the list with its button", async () => {
    installBridge();
    const test = await mount();
    try {
      await drop(test.shell, [file("a.svg", "image/svg+xml"), file("b.svg", "image/svg+xml")]);
      expect(lines(test.shell)).toHaveLength(2);
      const dismiss = test.shell.querySelector<HTMLButtonElement>(".composer-rejected-dismiss")!;
      expect(dismiss.getAttribute("aria-label")).toContain("2");
      await act(async () => dismiss.click());
      expect(test.shell.querySelector(".composer-rejected")).toBeNull();
    } finally {
      await test.close();
    }
  });

  it("starts a new list for the next drop and clears it when the message is sent", async () => {
    installBridge();
    const test = await mount();
    try {
      await drop(test.shell, [file("a.svg", "image/svg+xml")]);
      await drop(test.shell, [file("b.svg", "image/svg+xml")]);
      expect(lines(test.shell)).toEqual([expect.stringMatching(/^b\.svg:/u)]);
      await act(async () => {
        const textarea = test.textarea();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "hi");
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        test.textarea().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(test.send).toHaveBeenCalled();
      expect(test.shell.querySelector(".composer-rejected")).toBeNull();
    } finally {
      await test.close();
    }
  });

  it("leaves a session's refusals behind when the person moves to another", async () => {
    installBridge();
    const test = await mount();
    try {
      await drop(test.shell, [file("a.svg", "image/svg+xml")]);
      expect(lines(test.shell)).toHaveLength(1);
      await test.rerender({ sessionId: crypto.randomUUID() });
      expect(test.shell.querySelector(".composer-rejected")).toBeNull();
    } finally {
      await test.close();
    }
  });

  it("removes only the image whose button was pressed, among several read in together", async () => {
    // No desktop bridge: every image is read into the message, one after the other.
    const test = await mount();
    try {
      await drop(test.shell, [file("a.png", "image/png"), file("b.png", "image/png"), file("c.png", "image/png")]);
      expect(imageNames(test.shell)).toEqual(["a.png", "b.png", "c.png"]);
      await act(async () => test.shell.querySelector<HTMLButtonElement>('.composer-images button[aria-label="Remove a.png"]')!.click());
      expect(imageNames(test.shell)).toEqual(["b.png", "c.png"]);
    } finally {
      await test.close();
    }
  });

  it("reads images in and refuses files on a device without the desktop bridge", async () => {
    const test = await mount();
    try {
      await drop(test.shell, [file("a.png", "image/png"), file("a.txt", "text/plain")]);
      expect(imageNames(test.shell)).toEqual(["a.png"]);
      expect(lines(test.shell)).toEqual([expect.stringMatching(/^a\.txt: 원격 연결에서는/u)]);
    } finally {
      await test.close();
    }
  });
});
