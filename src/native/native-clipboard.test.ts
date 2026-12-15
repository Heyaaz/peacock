// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { installNativeClipboard } from "./native-clipboard";

function fakeNavigator(clipboard?: Partial<Clipboard>): Navigator {
  const target = {} as Navigator;
  if (clipboard) Object.defineProperty(target, "clipboard", { value: clipboard, configurable: true });
  return target;
}

describe("installNativeClipboard", () => {
  it("routes clipboard text through the native pasteboard", async () => {
    const invoke = vi.fn(async (command: string) => (command === "native_clipboard_read" ? "붙여넣기" : undefined));
    const target = fakeNavigator({ writeText: vi.fn(), readText: vi.fn() });
    installNativeClipboard(target, invoke as never);
    await target.clipboard.writeText("복사");
    expect(invoke).toHaveBeenCalledWith("native_clipboard_write", { text: "복사" });
    await expect(target.clipboard.readText()).resolves.toBe("붙여넣기");
  });

  it("falls back to the web clipboard when the native command fails", async () => {
    const invoke = vi.fn(async () => {
      throw new Error("no native");
    });
    const writeText = vi.fn(async () => undefined);
    const target = fakeNavigator({ writeText, readText: vi.fn(async () => "web") });
    installNativeClipboard(target, invoke as never);
    await target.clipboard.writeText("x");
    expect(writeText).toHaveBeenCalledWith("x");
    await expect(target.clipboard.readText()).resolves.toBe("web");
  });

  it("provides a clipboard when the webview has none", async () => {
    const invoke = vi.fn(async () => undefined);
    const target = fakeNavigator();
    installNativeClipboard(target, invoke as never);
    await target.clipboard.writeText("y");
    expect(invoke).toHaveBeenCalledWith("native_clipboard_write", { text: "y" });
  });
});
