import { describe, expect, it, vi } from "vitest";
import { nativeAttachWorkspaceFiles, nativeSavePastedImage } from "./native-workspace-ops";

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

describe("nativeSavePastedImage", () => {
  it("sends the image to the native temp-file command", async () => {
    const invokeNative = vi.fn(async () => "/var/folders/x/T/peacock-paste/paste-1.png") as never;
    const bytes = new Uint8Array([137, 80, 78, 71]);
    expect(await nativeSavePastedImage("image/png", bytes.buffer, invokeNative)).toBe(
      "/var/folders/x/T/peacock-paste/paste-1.png",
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
      return "/tmp/peacock-paste/paste-2.webp";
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
