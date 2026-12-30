/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileViewerPane, type FileViewerSource } from "./file-viewer-pane";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const KEY = "themis.filePane.treeShare";
let root: Root | undefined;
let container: HTMLElement;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  window.localStorage.clear();
  vi.restoreAllMocks();
});

async function mount(): Promise<void> {
  const source: FileViewerSource = {
    rootLabel: "themis",
    listFiles: async () => ({
      directory: "",
      entries: [
        { name: "README.md", path: "README.md", kind: "file" },
        { name: "app.ts", path: "app.ts", kind: "file" },
      ],
    }) as never,
    readFile: async (path) => ({
      path,
      name: path,
      kind: path.endsWith(".md") ? "markdown" : "text",
      size: 5,
      text: "# Title",
    }) as never,
  };
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(FileViewerPane, { source, onClose: () => undefined })));
}

const body = () => container.querySelector<HTMLElement>(".file-pane__body")!;
const divider = () => container.querySelector<HTMLElement>('[role="separator"]');
const share = () => body().style.getPropertyValue("--file-tree-share");

async function open(index = 0): Promise<void> {
  await act(async () => container.querySelectorAll<HTMLElement>(".file-pane__row")[index]!.click());
}

function layOut(bodyHeight: number, treeHeight: number): void {
  const rect = (height: number) => () => ({ height }) as DOMRect;
  body().getBoundingClientRect = rect(bodyHeight);
  container.querySelector<HTMLElement>(".file-pane__tree")!.getBoundingClientRect = rect(treeHeight);
}

async function pointer(type: string, clientY: number, pointerId = 1): Promise<void> {
  await act(async () => {
    divider()!.dispatchEvent(new PointerEvent(type, { clientY, pointerId, button: 0, bubbles: true, cancelable: true }));
  });
}

async function press(key: string): Promise<void> {
  await act(async () => {
    divider()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

describe("the line between the file list and the open file", () => {
  it("is there only while a file is open, and leaves the list the whole pane before that", async () => {
    await mount();
    expect(divider()).toBeNull();
    expect(body().className).toBe("file-pane__body");
    await open();
    expect(divider()?.getAttribute("aria-orientation")).toBe("horizontal");
    expect(body().className).toContain("file-pane__body--split");
    expect(share()).toBe("30%");
  });

  it("follows a drag, and is remembered only when it is let go", async () => {
    await mount();
    await open();
    layOut(1000, 300);
    await pointer("pointerdown", 400);
    await pointer("pointermove", 250);
    expect(share()).toBe("15%");
    expect(window.localStorage.getItem(KEY)).toBeNull();
    await pointer("pointerup", 200);
    expect(share()).toBe("10%");
    expect(window.localStorage.getItem(KEY)).toBe("10");
  });

  it("starts a drag from where the line is drawn when the pane is too short for the kept height", async () => {
    window.localStorage.setItem(KEY, "80");
    await mount();
    await open();
    layOut(200, 100);
    await pointer("pointerdown", 100);
    await pointer("pointermove", 80);
    expect(share()).toBe("40%");
  });

  it("goes back when the drag is taken away, and ignores another finger", async () => {
    await mount();
    await open();
    layOut(1000, 300);
    await pointer("pointerdown", 400);
    await pointer("pointermove", 900, 2);
    expect(share()).toBe("30%");
    await pointer("pointermove", 600);
    expect(share()).toBe("50%");
    await pointer("pointercancel", 600);
    expect(share()).toBe("30%");
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });

  it("moves with the keyboard inside its limits, and a double-click restores the default", async () => {
    await mount();
    await open();
    await press("ArrowDown");
    expect(share()).toBe("35%");
    await press("Home");
    await press("ArrowUp");
    expect(share()).toBe("10%");
    await press("End");
    expect(window.localStorage.getItem(KEY)).toBe("80");
    await act(async () => {
      divider()!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(share()).toBe("30%");
    expect(window.localStorage.getItem(KEY)).toBeNull();
  });

  it("comes back at the remembered height, and ignores a stored value that is not a number", async () => {
    window.localStorage.setItem(KEY, "55");
    await mount();
    await open();
    expect(share()).toBe("55%");
    act(() => root?.unmount());
    window.localStorage.setItem(KEY, "wide");
    await mount();
    await open();
    expect(share()).toBe("30%");
  });
});

describe("opening a file from the list", () => {
  it("keeps the chosen row in view when the list gets shorter", async () => {
    const seen: string[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      seen.push(this.textContent ?? "");
    });
    await mount();
    await open(1);
    expect(seen).toEqual(["app.ts"]);
  });

  it("shows a Markdown document as a document first, not halved with its source", async () => {
    await mount();
    await open();
    expect(container.querySelector(".file-pane__md-preview")).not.toBeNull();
    expect(container.querySelector(".file-pane__code")).toBeNull();
  });
});
