/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileViewerPane, type FileViewerSource } from "./file-viewer-pane";

/**
 * The file pane on a phone (design M6): it reads a session's folder through the host by paths
 * relative to it, shows the folder's name instead of an absolute path, and cannot climb above it.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
});

function source(overrides: Partial<FileViewerSource> = {}): FileViewerSource & {
  listFiles: ReturnType<typeof vi.fn>;
  readFile: ReturnType<typeof vi.fn>;
} {
  return {
    rootLabel: "peacock",
    listFiles: vi.fn(async (directory: string) =>
      directory === ""
        ? { directory: "", entries: [{ name: "src", path: "src", kind: "directory" as const }, { name: "README.md", path: "README.md", kind: "file" as const }] }
        : { directory, entries: [{ name: "app.ts", path: `${directory}/app.ts`, kind: "file" as const }] },
    ),
    readFile: vi.fn(async (filePath: string) => ({ path: filePath, name: filePath, kind: "text" as const, size: 5, text: "hello" })),
    ...overrides,
  } as never;
}

async function mount(props: { source: FileViewerSource; initialDirectory?: string }): Promise<HTMLElement> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(FileViewerPane, { ...props, onClose: () => undefined }));
  });
  return container;
}

const names = (container: HTMLElement) => [...container.querySelectorAll(".file-pane__name")].map((node) => node.textContent);
const parentButton = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('button[aria-label="상위 폴더"]')!;

async function click(element: Element): Promise<void> {
  await act(async () => {
    (element as HTMLElement).click();
  });
}

describe("FileViewerPane reading a phone's session folder", () => {
  it("opens at the session folder whatever absolute folder it was handed, and never asks the desktop bridge", async () => {
    const listFiles = vi.fn();
    (window as { agentControlDesktop?: unknown }).agentControlDesktop = { mesh: { listFiles } };
    const read = source();
    const container = await mount({ source: read, initialDirectory: "/Users/me/peacock" });
    expect(read.listFiles).toHaveBeenCalledExactlyOnceWith("");
    expect(listFiles).not.toHaveBeenCalled();
    expect(names(container)).toEqual(["src", "README.md"]);
    expect(container.querySelector(".file-pane__path")?.textContent).toBe("peacock");
    expect(parentButton(container).disabled).toBe(true);
  });

  it("goes into a folder by its relative path and back up to the session folder", async () => {
    const read = source();
    const container = await mount({ source: read });
    await click(container.querySelectorAll(".file-pane__row")[0]!);
    expect(read.listFiles).toHaveBeenLastCalledWith("src");
    expect(container.querySelector(".file-pane__path")?.textContent).toBe("peacock/src");
    expect(parentButton(container).disabled).toBe(false);
    await click(parentButton(container));
    expect(read.listFiles).toHaveBeenLastCalledWith("");
    expect(names(container)).toEqual(["src", "README.md"]);
  });

  it("reads a file through the source", async () => {
    const read = source();
    const container = await mount({ source: read });
    await click(container.querySelectorAll(".file-pane__row")[1]!);
    expect(read.readFile).toHaveBeenCalledWith("README.md");
    expect(container.querySelector(".file-pane__code")?.textContent).toContain("hello");
  });

  it("says when the host sent only the first entries of a long folder", async () => {
    const read = source({
      listFiles: vi.fn(async () => ({ directory: "", entries: [{ name: "a", path: "a", kind: "file" as const }], truncated: true })),
    });
    const container = await mount({ source: read });
    expect(container.textContent).toContain("항목이 많아 앞부분만 보여 줍니다.");
  });

  it("shows the host's refusal as the pane's error", async () => {
    const read = source({ listFiles: vi.fn(async () => Promise.reject(new Error("This path is not available on remote devices"))) });
    const container = await mount({ source: read });
    expect(container.querySelector(".browser-pane__error")?.textContent).toBe("This path is not available on remote devices");
  });
});
