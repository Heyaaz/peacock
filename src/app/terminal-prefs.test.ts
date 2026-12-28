/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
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
  useResolvedTerminalTheme,
  writeTerminalAppearance,
} from "./terminal-prefs";
import {
  readTerminalRenderer,
  resetWebGL2SupportCache,
  writeTerminalRenderer,
} from "./terminal-renderer-pref";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

afterEach(() => {
  window.localStorage.clear();
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-palette");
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
    expect(light.id).toBe("themis-light");
    expect(light.isLight).toBe(true);
    expect(light.background).toBe("#f7f8fa");
  });

  it("resolves auto from the app's frost and midnight palettes, not just light/dark", () => {
    const frost = resolveTerminalTheme("auto", "light", "frost");
    expect(frost.id).toBe("frost");
    expect(frost.isLight).toBe(true);
    expect(frost.xterm.white).not.toBe("#d7e9ee");
    expect(frost.xterm.brightWhite).not.toBe("#ffffff");
    expect(frost.ghostty.palette[7]).not.toBe(0xd7e9ee);
    expect(frost.ghostty.palette[15]).not.toBe(0xffffff);
    expect(resolveTerminalTheme("auto", "dark", "midnight").id).toBe("midnight");
    expect(resolveTerminalTheme("auto", "dark", "midnight").isLight).toBe(false);
    expect(resolveTerminalTheme("auto", "light").id).toBe("themis-light");
    expect(resolveTerminalTheme("auto", "dark").id).toBe("ghostty-dark");
  });

  it("keeps a light preset saved under its old name", () => {
    expect(sanitizeTerminalAppearance({ themePreset: "peacock-light" }).themePreset).toBe("themis-light");
  });

  it("clamps and persists font size zoom, line height, and padding", () => {
    expect(readTerminalAppearance()).toEqual(DEFAULT_TERMINAL_APPEARANCE);

    const bigger = adjustTerminalFontSize(2);
    expect(bigger.fontSize).toBe(15);
    expect(readTerminalAppearance().fontSize).toBe(15);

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

  it("follows frost and midnight palette changes live", async () => {
    const seen: string[] = [];
    function Probe() {
      seen.push(useResolvedTerminalTheme("auto").id);
      return null;
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(createElement(Probe));
    });
    expect(seen.at(-1)).toBe("ghostty-dark");

    await act(async () => {
      document.documentElement.dataset.theme = "light";
      document.documentElement.dataset.palette = "frost";
      await Promise.resolve();
    });
    expect(seen.at(-1)).toBe("frost");

    await act(async () => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.dataset.palette = "midnight";
      await Promise.resolve();
    });
    expect(seen.at(-1)).toBe("midnight");

    await act(async () => root.unmount());
    host.remove();
  });
});
