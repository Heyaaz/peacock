/** @vitest-environment happy-dom */
import { act, createElement, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAppShellFileDrop } from "./use-composer-dom-effects";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const hoisted = vi.hoisted(() => ({
  handlers: [] as Array<(event: { payload: unknown }) => Promise<void> | void>,
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: async (handler: (event: { payload: unknown }) => Promise<void> | void) => {
      hoisted.handlers.push(handler);
      return () => undefined;
    },
  }),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => hoisted.invoke(...args),
}));

function Harness(props: {
  onDrop: (files: FileList | readonly File[]) => Promise<void>;
  onError: (message: string) => void;
  formClass?: string;
}) {
  const ref = useRef<HTMLFormElement>(null);
  useAppShellFileDrop(ref, useState(false)[1], props.onDrop, props.onError, false);
  return (
    <div className="app-shell">
      <form ref={ref} className={props.formClass} />
      <div className="drop-point" />
    </div>
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  hoisted.handlers.length = 0;
  hoisted.invoke.mockReset();
  vi.restoreAllMocks();
});

function answerReads(refusals: Record<string, string> = {}): void {
  hoisted.invoke.mockImplementation(async (_command: string, args: { path: string }) => {
    const refused = refusals[args.path];
    if (refused) throw refused;
    const name = args.path.split("/").at(-1)!;
    const mimeType = name.endsWith(".png")
      ? "image/png"
      : name.endsWith(".md")
        ? "text/markdown"
        : "application/octet-stream";
    return { name, mimeType, data: "aGVsbG8=" };
  });
}

async function mountNative(formClass?: string) {
  vi.stubGlobal("agentControlDesktop", { nativeRuntime: true });
  const onDrop = vi.fn(async (_files: FileList | readonly File[]) => undefined);
  const onError = vi.fn();
  const node = document.createElement("div");
  document.body.append(node);
  const root = createRoot(node);
  await act(async () => root.render(createElement(Harness, { onDrop, onError, formClass })));
  await act(async () => Promise.resolve());
  vi.spyOn(document, "elementFromPoint").mockReturnValue(node.querySelector(".drop-point"));
  const drop = async (paths: string[]) => {
    await act(async () => {
      await hoisted.handlers.at(-1)!({ payload: { type: "drop", paths, position: { x: 1, y: 1 } } });
    });
  };
  return { drop, onDrop, onError, unmount: () => act(async () => root.unmount()) };
}

describe("useAppShellFileDrop native runtime", () => {
  it("accepts a webview File drop even when native paths are unavailable", async () => {
    vi.stubGlobal("agentControlDesktop", { nativeRuntime: true });
    const node = document.createElement("div");
    document.body.append(node);
    const root = createRoot(node);
    const onDrop = vi.fn(async () => undefined);
    await act(async () => root.render(createElement(Harness, { onDrop, onError: vi.fn() })));
    const files = [new File(["png"], "image.png", { type: "image/png" })];
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files, types: ["Files"] } });
    await act(async () => { node.querySelector("form")!.dispatchEvent(event); });
    await act(async () => root.unmount());
    expect(onDrop).toHaveBeenCalledWith(files);
  });

  it("reads dropped images using the logical webview position", async () => {
    vi.stubGlobal("agentControlDesktop", { nativeRuntime: true });
    vi.stubGlobal("devicePixelRatio", 2);
    hoisted.invoke.mockResolvedValue({ name: "shot.png", mimeType: "image/png", data: "iVBORw==" });
    const onDrop = vi.fn(async (_files: FileList | readonly File[]) => undefined);
    const onError = vi.fn();
    const node = document.createElement("div");
    document.body.append(node);
    const root = createRoot(node);
    await act(async () => root.render(createElement(Harness, { onDrop, onError })));
    await act(async () => Promise.resolve());
    const target = node.querySelector(".drop-point")!;
    const point = vi.spyOn(document, "elementFromPoint").mockReturnValue(target);
    const handler = hoisted.handlers[0]!;
    await act(async () => {
      await handler({ payload: { type: "drop", paths: ["/tmp/shot.png"], position: { x: 120, y: 240 } } });
    });
    expect(point).toHaveBeenCalledWith(120, 240);
    expect(onError).not.toHaveBeenCalled();
    expect(onDrop).toHaveBeenCalledTimes(1);
    const files = onDrop.mock.calls[0]![0];
    expect(files[0]?.name).toBe("shot.png");
    expect(files[0]?.type).toBe("image/png");
    expect(hoisted.invoke).toHaveBeenCalledWith("native_read_dropped_file", { path: "/tmp/shot.png" });
    await act(async () => root.unmount());
  });

  it("attaches files that are not images through the same handler", async () => {
    answerReads();
    const { drop, onDrop, onError, unmount } = await mountNative();
    await drop(["/tmp/notes.md", "/tmp/shot.png", "/tmp/archive"]);
    expect(onError).not.toHaveBeenCalled();
    expect(onDrop).toHaveBeenCalledTimes(1);
    const files = onDrop.mock.calls[0]![0];
    expect(Array.from(files, (file) => [file.name, file.type])).toEqual([
      ["notes.md", "text/markdown"],
      ["shot.png", "image/png"],
      ["archive", "application/octet-stream"],
    ]);
    await unmount();
  });

  it("says why each refused file was not attached and keeps the rest", async () => {
    answerReads({
      "/tmp/folder": "folder",
      "/tmp/link.txt": "symlink",
      "/tmp/empty.txt": "empty",
      "/tmp/huge.zip": "too-large",
      "/tmp/huge.png": "too-large",
      "/tmp/gone.txt": "unreadable",
      "/tmp/gone.png": "unreadable",
    });
    const { drop, onDrop, onError, unmount } = await mountNative();
    await drop([
      "/tmp/folder",
      "/tmp/link.txt",
      "/tmp/empty.txt",
      "/tmp/huge.zip",
      "/tmp/huge.png",
      "/tmp/gone.txt",
      "/tmp/gone.png",
      "/tmp/kept.txt",
    ]);
    expect(Array.from(onDrop.mock.calls[0]![0], (file) => file.name)).toEqual(["kept.txt"]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      [
        "folder: 폴더는 첨부할 수 없습니다.",
        "link.txt: 심볼릭 링크는 첨부할 수 없습니다.",
        "empty.txt: 빈 파일은 첨부할 수 없습니다.",
        "huge.zip: 25 MiB를 넘어 첨부할 수 없습니다.",
        "huge.png: 10 MiB를 넘어 첨부할 수 없습니다.",
        "gone.txt: 파일을 읽지 못했습니다. 폴더이거나 이동·삭제됐을 수 있습니다.",
        "gone.png: 이미지를 읽지 못했습니다. 이동·삭제됐거나 읽는 중 바뀌었을 수 있습니다.",
      ].join("\n"),
    );
    await unmount();
  });

  it("stops reading at the message limits and names what it left out", async () => {
    answerReads({ "/tmp/0.dir": "folder" });
    const { drop, onDrop, onError, unmount } = await mountNative();
    const documents = Array.from({ length: 7 }, (_, index) => `/tmp/${index + 1}.txt`);
    const images = Array.from({ length: 8 }, (_, index) => `/tmp/${index + 1}.png`);
    await drop(["/tmp/0.dir", ...documents, ...images]);
    expect(hoisted.invoke.mock.calls.map((call) => (call[1] as { path: string }).path)).toEqual([
      "/tmp/0.dir",
      ...documents.slice(0, 5),
      ...images.slice(0, 6),
    ]);
    expect(onDrop.mock.calls[0]![0]).toHaveLength(11);
    expect(onError).toHaveBeenCalledExactlyOnceWith(
      [
        "0.dir: 폴더는 첨부할 수 없습니다.",
        "6.txt: 메시지당 파일은 최대 5개라 추가하지 못했습니다",
        "7.txt: 메시지당 파일은 최대 5개라 추가하지 못했습니다",
        "7.png: 메시지당 이미지는 최대 6장이라 추가하지 못했습니다",
        "8.png: 메시지당 이미지는 최대 6장이라 추가하지 못했습니다",
      ].join("\n"),
    );
    await unmount();
  });

  it("reads only images for the terminal chat composer and says so", async () => {
    answerReads();
    const { drop, onDrop, onError, unmount } = await mountNative("composer composer--terminal-agent");
    await drop(["/tmp/notes.md", "/tmp/shot.png"]);
    expect(hoisted.invoke).toHaveBeenCalledExactlyOnceWith("native_read_dropped_file", { path: "/tmp/shot.png" });
    expect(Array.from(onDrop.mock.calls[0]![0], (file) => file.name)).toEqual(["shot.png"]);
    expect(onError).toHaveBeenCalledExactlyOnceWith("notes.md: 터미널 채팅에는 이미지만 첨부할 수 있습니다.");
    await unmount();
  });
});
