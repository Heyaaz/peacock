/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_TERMINAL_APPEARANCE,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  adjustTerminalFontSize,
  readTerminalAppearance,
  resetTerminalFontSize,
  resolveTerminalTheme,
  sanitizeTerminalAppearance,
  writeTerminalAppearance,
} from "./terminal-prefs";
import {
  readTerminalRenderer,
  resetWebGL2SupportCache,
  writeTerminalRenderer,
} from "./terminal-renderer-pref";

afterEach(() => {
  window.localStorage.clear();
  resetWebGL2SupportCache();
  vi.restoreAllMocks();
});

describe("terminal renderer preference (B-1)", () => {
  it("defaults to ghostty-wasm when WebGL2 is supported and falls back to xterm otherwise", () => {
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
      const element = originalCreateElement(tagName);
      if (tagName === "canvas") {
        (element as HTMLCanvasElement).getContext = vi.fn().mockReturnValue({}) as never;
      }
      return element;
    }) as typeof document.createElement);
    expect(readTerminalRenderer()).toBe("ghostty-wasm");

    resetWebGL2SupportCache();
    vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
      const element = originalCreateElement(tagName);
      if (tagName === "canvas") {
        (element as HTMLCanvasElement).getContext = vi.fn().mockReturnValue(null) as never;
      }
      return element;
    }) as typeof document.createElement);
    expect(readTerminalRenderer()).toBe("xterm");
  });

  it("respects an explicit user selection over automatic detection", () => {
    writeTerminalRenderer("xterm");
    expect(readTerminalRenderer()).toBe("xterm");
    writeTerminalRenderer("ghostty-wasm");
    expect(readTerminalRenderer()).toBe("ghostty-wasm");
  });
});

describe("terminal appearance preferences (B-2)", () => {
  it("resolves auto theme preset from the app's light/dark theme", () => {
    const dark = resolveTerminalTheme("auto", "dark");
    const light = resolveTerminalTheme("auto", "light");
    expect(dark.id).toBe("ghostty-dark");
    expect(dark.isLight).toBe(false);
    expect(dark.background).toBe("#282c34");
    expect(light.id).toBe("peacock-light");
    expect(light.isLight).toBe(true);
    expect(light.background).toBe("#f7f8fa");
  });

  it("clamps and persists font size zoom, line height, and padding", () => {
    expect(readTerminalAppearance()).toEqual(DEFAULT_TERMINAL_APPEARANCE);

    const bigger = adjustTerminalFontSize(2);
    expect(bigger.fontSize).toBe(16);
    expect(readTerminalAppearance().fontSize).toBe(16);

    writeTerminalAppearance({ fontSize: 99, lineHeight: 3, padding: 100 });
    expect(readTerminalAppearance()).toEqual({
      themePreset: "auto",
      fontSize: TERMINAL_FONT_SIZE_MAX,
      lineHeight: 1.6,
      padding: 16,
    });

    const reset = resetTerminalFontSize();
    expect(reset.fontSize).toBe(DEFAULT_TERMINAL_APPEARANCE.fontSize);

    const sanitized = sanitizeTerminalAppearance({ fontSize: 2, themePreset: "unknown" });
    expect(sanitized.fontSize).toBe(TERMINAL_FONT_SIZE_MIN);
    expect(sanitized.themePreset).toBe("auto");
  });
});
