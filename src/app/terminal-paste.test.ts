/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachTerminalFileInput,
  bracketedPasteData,
  clipboardImageFile,
  dragHasFiles,
  droppedFilePaths,
  escapeShellPath,
  pathsPasteText,
  type TerminalFileInputOptions,
} from "./terminal-paste";
import { TERMINAL_PASTE_IMAGE_MAX_BYTES } from "../../shared/terminal-ipc";

describe("escapeShellPath", () => {
  it("leaves a plain path as it is", () => {
    expect(escapeShellPath("/Users/me/pro/peacock/src/app.ts")).toBe("/Users/me/pro/peacock/src/app.ts");
    expect(escapeShellPath("/tmp/peacock-paste/paste-2026_12.10+1@2x,a:b=c%.png")).toBe(
      "/tmp/peacock-paste/paste-2026_12.10+1@2x,a:b=c%.png",
    );
  });

  it("puts a backslash before spaces and characters the shell reads as syntax", () => {
    expect(escapeShellPath("/Users/me/Desktop/Screen Shot 1.png")).toBe("/Users/me/Desktop/Screen\\ Shot\\ 1.png");
    expect(escapeShellPath("/a/(b) [c] {d} <e> 'f' \"g\" `h` $i &j ;k |l *m ?n !o #p ~q")).toBe(
      "/a/\\(b\\)\\ \\[c\\]\\ \\{d\\}\\ \\<e\\>\\ \\'f\\'\\ \\\"g\\\"\\ \\`h\\`\\ \\$i\\ \\&j\\ \\;k\\ \\|l\\ \\*m\\ \\?n\\ \\!o\\ \\#p\\ \\~q",
    );
    expect(escapeShellPath("/a\\b")).toBe("/a\\\\b");
  });

  it("keeps letters of any language, including a decomposed Hangul or accent, unescaped", () => {
    expect(escapeShellPath("/Users/me/문서/한글 파일.png")).toBe("/Users/me/문서/한글\\ 파일.png");
    expect(escapeShellPath("/tmp/cafe\u0301.txt")).toBe("/tmp/cafe\u0301.txt");
    expect(escapeShellPath("/tmp/\u1112\u1161\u11ab.txt")).toBe("/tmp/\u1112\u1161\u11ab.txt");
  });

  it("refuses a path a shell cannot be given as one line", () => {
    expect(escapeShellPath("")).toBeNull();
    expect(escapeShellPath("/tmp/a\nrm -rf ~")).toBeNull();
    expect(escapeShellPath("/tmp/a\rb")).toBeNull();
    expect(escapeShellPath("/tmp/a\u001b[201~b")).toBeNull();
    expect(escapeShellPath("/tmp/a\u007fb")).toBeNull();
  });
});

describe("pathsPasteText", () => {
  it("joins escaped paths with a space and drops the ones it cannot paste", () => {
    expect(pathsPasteText(["/a/b c.png", "/d/e.txt", "/f\ng"])).toBe("/a/b\\ c.png /d/e.txt");
    expect(pathsPasteText([])).toBe("");
    expect(pathsPasteText(["/f\ng"])).toBe("");
  });
});

const file = (name: string, type = "", size?: number): File => {
  const made = new File(["x"], name, { type });
  if (size !== undefined) Object.defineProperty(made, "size", { value: size });
  return made;
};

describe("droppedFilePaths", () => {
  it("names each file by the host and leaves out the ones it cannot name", () => {
    const files = [file("a.txt"), file("blob"), file("c.txt"), file("boom")];
    const pathForFile = (item: File): string => {
      if (item.name === "boom") throw new Error("not a file");
      return item.name === "blob" ? "" : `/drop/${item.name}`;
    };
    expect(droppedFilePaths(files, pathForFile)).toEqual(["/drop/a.txt", "/drop/c.txt"]);
    expect(droppedFilePaths(null, pathForFile)).toEqual([]);
  });
});

describe("dragHasFiles", () => {
  it("is true for a drag that carries files only", () => {
    expect(dragHasFiles({ types: ["text/plain", "Files"] })).toBe(true);
    expect(dragHasFiles({ types: ["text/plain", "text/uri-list"] })).toBe(false);
    expect(dragHasFiles(null)).toBe(false);
  });
});

function clipboard(options: {
  text?: string;
  items?: Array<{ kind: string; type: string; file?: File | null }>;
  files?: File[];
}) {
  return {
    getData: (format: string) => (format === "text/plain" ? (options.text ?? "") : ""),
    items: (options.items ?? []).map((item) => ({
      kind: item.kind,
      type: item.type,
      getAsFile: () => item.file ?? null,
    })),
    files: options.files ?? [],
  };
}

describe("clipboardImageFile", () => {
  const png = file("image.png", "image/png");

  it("finds the image of a clipboard that has no text", () => {
    expect(clipboardImageFile(clipboard({ items: [{ kind: "file", type: "image/png", file: png }] }))).toBe(png);
    expect(clipboardImageFile(clipboard({ files: [png] }))).toBe(png);
  });

  it("is a text paste whenever the clipboard has text", () => {
    expect(
      clipboardImageFile(clipboard({ text: "a file name", items: [{ kind: "file", type: "image/png", file: png }] })),
    ).toBeNull();
  });

  it("ignores an image type the terminal does not take, and entries that are not files", () => {
    const tiff = file("image.tiff", "image/tiff");
    const svg = file("image.svg", "image/svg+xml");
    expect(clipboardImageFile(clipboard({ items: [{ kind: "file", type: "image/tiff", file: tiff }], files: [svg] }))).toBeNull();
    expect(clipboardImageFile(clipboard({ items: [{ kind: "string", type: "image/png" }] }))).toBeNull();
    expect(clipboardImageFile(clipboard({}))).toBeNull();
    expect(clipboardImageFile(null)).toBeNull();
  });

  it("takes png, jpeg, gif and webp", () => {
    for (const type of ["image/png", "image/jpeg", "image/gif", "image/webp"]) {
      const image = file("i", type);
      expect(clipboardImageFile(clipboard({ items: [{ kind: "file", type, file: image }] }))).toBe(image);
    }
  });
});

describe("bracketedPasteData", () => {
  it("passes text through unless the program asked for bracketed paste", () => {
    expect(bracketedPasteData("/a/b", false)).toBe("/a/b");
  });

  it("wraps text in the paste markers and keeps ESC out of it", () => {
    expect(bracketedPasteData("/a/b", true)).toBe("\x1b[200~/a/b\x1b[201~");
    expect(bracketedPasteData("/a\x1b[201~rm", true)).toBe("\x1b[200~/a[201~rm\x1b[201~");
  });
});

describe("attachTerminalFileInput", () => {
  let cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const remove of cleanup) remove();
    cleanup = [];
    document.body.replaceChildren();
  });

  function mount(overrides: Partial<TerminalFileInputOptions> = {}) {
    const shell = document.createElement("div");
    const host = document.createElement("div");
    const inner = document.createElement("textarea");
    host.append(inner);
    shell.append(host);
    document.body.append(shell);
    const seenByShell: string[] = [];
    for (const type of ["dragenter", "dragover", "dragleave", "drop", "paste"])
      shell.addEventListener(type, () => seenByShell.push(type));
    const options = {
      pathForFile: vi.fn((item: File) => (item.name.startsWith("no-path") ? "" : `/drop/${item.name}`)),
      savePastedImage: vi.fn(async (_type: string, _data: ArrayBuffer) => "/tmp/peacock-paste/paste-1.png"),
      canPaste: vi.fn(() => true),
      paste: vi.fn(),
      focus: vi.fn(),
      onError: vi.fn(),
      ...overrides,
    } satisfies TerminalFileInputOptions;
    const detach = attachTerminalFileInput(host, options);
    cleanup.push(detach);
    return { shell, host, inner, options, seenByShell, detach };
  }

  function dragEvent(type: string, init: { types?: string[]; files?: File[] } = {}): Event & { dataTransfer: { dropEffect: string } } {
    const event = new Event(type, { bubbles: true, cancelable: true });
    const dataTransfer = { types: init.types ?? ["Files"], files: init.files ?? [], dropEffect: "none" };
    Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
    return event as Event & { dataTransfer: { dropEffect: string } };
  }

  function pasteEvent(data: ReturnType<typeof clipboard>): Event {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: data });
    return event;
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("saves an image dropped without a filesystem path before pasting it", async () => {
    const { inner, options } = mount();
    inner.dispatchEvent(dragEvent("drop", { files: [file("no-path.png", "image/png")] }));
    await settle();
    expect(options.paste).toHaveBeenCalledWith("/tmp/peacock-paste/paste-1.png");
  });

  it("pastes the escaped paths of dropped files and keeps the drop from the app shell", () => {
    const { inner, options, seenByShell } = mount();
    const drop = dragEvent("drop", { files: [file("a b.png"), file("no-path.blob"), file("c.txt")] });
    inner.dispatchEvent(drop);
    expect(options.paste).toHaveBeenCalledWith("/drop/a\\ b.png /drop/c.txt");
    expect(options.focus).toHaveBeenCalled();
    expect(drop.defaultPrevented).toBe(true);
    expect(seenByShell).toEqual([]);
  });

  it("takes the whole drag of files away from the app shell, so its composer never lights up", () => {
    const { inner, options, seenByShell } = mount();
    const enter = dragEvent("dragenter");
    const over = dragEvent("dragover");
    const leave = dragEvent("dragleave");
    inner.dispatchEvent(enter);
    inner.dispatchEvent(over);
    inner.dispatchEvent(leave);
    expect(enter.defaultPrevented).toBe(true);
    expect(over.defaultPrevented).toBe(true);
    expect(over.dataTransfer.dropEffect).toBe("copy");
    expect(seenByShell).toEqual([]);
    expect(options.paste).not.toHaveBeenCalled();
  });

  it("shows a drop is not possible while no local shell can take it, and pastes nothing", () => {
    const { inner, options, seenByShell } = mount({ canPaste: vi.fn(() => false) });
    const over = dragEvent("dragover");
    inner.dispatchEvent(over);
    expect(over.dataTransfer.dropEffect).toBe("none");
    const drop = dragEvent("drop", { files: [file("a.txt")] });
    inner.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(options.paste).not.toHaveBeenCalled();
    expect(options.pathForFile).not.toHaveBeenCalled();
    expect(seenByShell).toEqual([]);
  });

  it("leaves a drag that is not files alone", () => {
    const { inner, options, seenByShell } = mount();
    for (const type of ["dragenter", "dragover", "dragleave", "drop"]) {
      const event = dragEvent(type, { types: ["text/plain"] });
      inner.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(seenByShell).toEqual(["dragenter", "dragover", "dragleave", "drop"]);
    expect(options.paste).not.toHaveBeenCalled();
  });

  it("saves a pasted image and pastes its path", async () => {
    const { inner, options, seenByShell } = mount();
    const image = file("image.png", "image/png");
    const event = pasteEvent(clipboard({ items: [{ kind: "file", type: "image/png", file: image }] }));
    inner.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    await settle();
    expect(options.savePastedImage).toHaveBeenCalledWith("image/png", expect.any(ArrayBuffer));
    expect(options.paste).toHaveBeenCalledWith("/tmp/peacock-paste/paste-1.png");
    expect(options.focus).toHaveBeenCalled();
    expect(seenByShell).toEqual([]);
  });

  it("leaves a paste with text to the emulator", async () => {
    const { inner, options, seenByShell } = mount();
    const event = pasteEvent(
      clipboard({ text: "ls", items: [{ kind: "file", type: "image/png", file: file("i.png", "image/png") }] }),
    );
    inner.dispatchEvent(event);
    await settle();
    expect(event.defaultPrevented).toBe(false);
    expect(seenByShell).toEqual(["paste"]);
    expect(options.savePastedImage).not.toHaveBeenCalled();
    expect(options.paste).not.toHaveBeenCalled();
  });

  it("does not send an image over the size limit to main", async () => {
    const { inner, options } = mount();
    const big = file("big.png", "image/png", TERMINAL_PASTE_IMAGE_MAX_BYTES + 1);
    inner.dispatchEvent(pasteEvent(clipboard({ files: [big] })));
    await settle();
    expect(options.savePastedImage).not.toHaveBeenCalled();
    expect(options.paste).not.toHaveBeenCalled();
  });

  it("reports an image main refused and pastes nothing", async () => {
    const failure = new Error("too large");
    const { inner, options } = mount({ savePastedImage: vi.fn(async () => Promise.reject(failure)) });
    inner.dispatchEvent(pasteEvent(clipboard({ files: [file("i.png", "image/png")] })));
    await settle();
    expect(options.onError).toHaveBeenCalledWith(failure);
    expect(options.paste).not.toHaveBeenCalled();
  });

  it("swallows an image paste while no local shell can take it", async () => {
    const { inner, options, seenByShell } = mount({ canPaste: vi.fn(() => false) });
    const event = pasteEvent(clipboard({ files: [file("i.png", "image/png")] }));
    inner.dispatchEvent(event);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(options.savePastedImage).not.toHaveBeenCalled();
    expect(seenByShell).toEqual([]);
  });

  it("pastes nothing when the shell goes away while the image is being saved", async () => {
    let live = true;
    const { inner, options } = mount({ canPaste: vi.fn(() => live) });
    inner.dispatchEvent(pasteEvent(clipboard({ files: [file("i.png", "image/png")] })));
    live = false;
    await settle();
    expect(options.savePastedImage).toHaveBeenCalled();
    expect(options.paste).not.toHaveBeenCalled();
  });

  it("stops listening, and drops a paste still being saved, once detached", async () => {
    const { inner, options, seenByShell, detach } = mount();
    inner.dispatchEvent(pasteEvent(clipboard({ files: [file("i.png", "image/png")] })));
    detach();
    await settle();
    expect(options.paste).not.toHaveBeenCalled();
    const drop = dragEvent("drop", { files: [file("a.txt")] });
    inner.dispatchEvent(drop);
    expect(drop.defaultPrevented).toBe(false);
    expect(seenByShell).toEqual(["drop"]);
  });
});
