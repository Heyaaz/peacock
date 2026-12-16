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
}) {
  const ref = useRef<HTMLFormElement>(null);
  useAppShellFileDrop(ref, useState(false)[1], props.onDrop, props.onError, false);
  return (
    <div className="app-shell">
      <form ref={ref} />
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
    expect(hoisted.invoke).toHaveBeenCalledWith("native_read_dropped_image", { path: "/tmp/shot.png" });
    await act(async () => root.unmount());
  });
});
