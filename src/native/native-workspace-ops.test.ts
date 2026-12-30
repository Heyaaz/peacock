import { describe, expect, it, vi } from "vitest";
import {
  nativeAttachWorkspaceFiles,
  nativePickFiles,
  nativeReadDroppedFile,
  originalPathOf,
  nativeSaveCsv,
  nativeSavePastedImage,
} from "./native-workspace-ops";

describe("nativeAttachWorkspaceFiles", () => {
  it("attaches the real size, type and resolved path of each mentioned file", async () => {
    const invokeNative = vi.fn(async (_command: string, args?: Record<string, unknown>) => ({
      path: "/work/" + String(args?.relativePath),
      name: String(args?.relativePath).split("/").at(-1),
      mimeType: String(args?.relativePath).endsWith(".ts") ? "text/typescript" : "application/octet-stream",
      size: 1234,
    })) as never;
    const attached = await nativeAttachWorkspaceFiles("/work", ["src/app.ts", "data.bin"], invokeNative);
    expect(attached).toEqual([
      expect.objectContaining({
        name: "app.ts",
        mimeType: "text/typescript",
        size: 1234,
        label: "src/app.ts",
        nativePath: "/work/src/app.ts",
      }),
      expect.objectContaining({ name: "data.bin", mimeType: "application/octet-stream", size: 1234 }),
    ]);
    expect(new Set(attached.flatMap((entry) => [entry.id, entry.token])).size).toBe(4);
    expect(invokeNative).toHaveBeenCalledWith("native_workspace_file_info", {
      workspace: "/work",
      relativePath: "src/app.ts",
    });
  });

  it("accepts at most five files and rejects malformed paths before asking the native side", async () => {
    const invokeNative = vi.fn() as never;
    await expect(
      nativeAttachWorkspaceFiles("/work", ["a", "b", "c", "d", "e", "f"], invokeNative),
    ).rejects.toThrow("Attach at most 5 files per message");
    await expect(nativeAttachWorkspaceFiles("/work", ["a\nb"], invokeNative)).rejects.toThrow("bounded path");
    await expect(nativeAttachWorkspaceFiles("/work", [""], invokeNative)).rejects.toThrow("bounded path");
    await expect(nativeAttachWorkspaceFiles("/work", "a" as never, invokeNative)).rejects.toThrow("bounded array");
    expect(invokeNative).not.toHaveBeenCalled();
  });

  it("names the file that could not be attached", async () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const invokeNative = vi.fn(async () => {
        throw "big.bin exceeds the 25 MiB limit";
      }) as never;
      await expect(nativeAttachWorkspaceFiles("/work", ["big.bin"], invokeNative)).rejects.toThrow(
        "big.bin: 파일을 첨부하지 못했습니다",
      );
      expect(quiet).toHaveBeenCalled();
      const garbled = vi.fn(async () => ({ path: 1 })) as never;
      await expect(nativeAttachWorkspaceFiles("/work", ["x"], garbled)).rejects.toThrow("x: 파일을 첨부하지 못했습니다");
    } finally {
      quiet.mockRestore();
    }
  });
});

describe("nativeReadDroppedFile", () => {
  it("builds a file from the native dropped-file command", async () => {
    const invokeNative = vi.fn(async () => ({
      name: "shot.png",
      mimeType: "image/png",
      data: "iVBORw==",
    })) as never;
    const file = await nativeReadDroppedFile("/tmp/shot.png", invokeNative);
    expect(file.name).toBe("shot.png");
    expect(file.type).toBe("image/png");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([137, 80, 78, 71]));
    expect(invokeNative).toHaveBeenCalledWith("native_read_dropped_file", { path: "/tmp/shot.png" });
    expect(originalPathOf(file)).toBe("/tmp/shot.png");
    expect(originalPathOf(new File(["x"], "pasted.txt"))).toBeUndefined();
  });

  it("returns the paths the native picker granted", async () => {
    expect(await nativePickFiles(vi.fn(async () => ["/tmp/a.md"]) as never)).toEqual(["/tmp/a.md"]);
    await expect(nativePickFiles(vi.fn(async () => [1]) as never)).rejects.toThrow("Picked files response is invalid");
  });

  it("rejects a malformed native response", async () => {
    const invokeNative = vi.fn(async () => ({ name: "shot.png" })) as never;
    await expect(nativeReadDroppedFile("/tmp/shot.png", invokeNative)).rejects.toThrow(
      "Dropped file response is invalid",
    );
  });
});

describe("nativeSaveCsv", () => {
  it("hands only a file name and the text to the native save dialog and reports a cancel", async () => {
    const invokeNative = vi.fn(async () => true) as never;
    expect(await nativeSaveCsv("usage.csv", "a,b", invokeNative)).toBe(true);
    expect(invokeNative).toHaveBeenCalledWith("native_save_csv", { name: "usage.csv", content: "a,b" });
    const cancelled = vi.fn(async () => false) as never;
    expect(await nativeSaveCsv("usage.csv", "a,b", cancelled)).toBe(false);
  });
});

describe("nativeSavePastedImage", () => {
  it("sends the image to the native temp-file command", async () => {
    const invokeNative = vi.fn(async () => "/var/folders/x/T/themis-paste/paste-1.png") as never;
    const bytes = new Uint8Array([137, 80, 78, 71]);
    expect(await nativeSavePastedImage("image/png", bytes.buffer, invokeNative)).toBe(
      "/var/folders/x/T/themis-paste/paste-1.png",
    );
    expect(invokeNative).toHaveBeenCalledWith("native_save_pasted_image", {
      mimeType: "image/png",
      data: "iVBORw==",
    });
  });

  it("encodes images larger than one base64 chunk", async () => {
    let sent = "";
    const invokeNative = vi.fn(async (_command: string, args?: Record<string, unknown>) => {
      sent = String(args?.data);
      return "/tmp/themis-paste/paste-2.webp";
    }) as never;
    const bytes = new Uint8Array(100_000).map((_, index) => index % 251);
    await nativeSavePastedImage("image/webp", bytes, invokeNative);
    const decoded = Uint8Array.from(atob(sent), (character) => character.charCodeAt(0));
    expect(decoded).toEqual(bytes);
  });

  it("refuses unsupported, empty, oversized and malformed input", async () => {
    const invokeNative = vi.fn() as never;
    await expect(nativeSavePastedImage("image/svg+xml", new ArrayBuffer(4), invokeNative)).rejects.toThrow(
      "Pasted image type is not supported",
    );
    await expect(nativeSavePastedImage("toString", new ArrayBuffer(4), invokeNative)).rejects.toThrow(
      "Pasted image type is not supported",
    );
    await expect(nativeSavePastedImage("image/png", new ArrayBuffer(0), invokeNative)).rejects.toThrow(
      "Pasted image is empty",
    );
    await expect(nativeSavePastedImage("image/png", "text", invokeNative)).rejects.toThrow(
      "Pasted image data is invalid",
    );
    await expect(
      nativeSavePastedImage("image/png", new ArrayBuffer(25 * 1024 * 1024 + 1), invokeNative),
    ).rejects.toThrow("Pasted image is too large");
    expect(invokeNative).not.toHaveBeenCalled();
    const odd = vi.fn(async () => 5) as never;
    await expect(nativeSavePastedImage("image/png", new ArrayBuffer(1), odd)).rejects.toThrow(
      "Pasted image could not be saved",
    );
  });
});
