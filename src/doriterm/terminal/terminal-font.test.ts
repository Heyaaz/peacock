/**
 * @vitest-environment happy-dom
 */
import { afterEach, expect, it, vi } from "vitest";
import type { WTerm } from "@wterm/dom";
import { attachTerminalFont, terminalRowHeight } from "./terminal-font";

afterEach(() => {
  vi.restoreAllMocks();
});

it("computes row height from fontSize and lineHeight", () => {
  expect(terminalRowHeight(14, 1.15)).toBe(16.1);
  expect(terminalRowHeight(15, 1.4)).toBe(21);
  expect(terminalRowHeight(0, 1.15)).toBeUndefined();
  expect(terminalRowHeight(14, Number.NaN)).toBeUndefined();
});

it("syncs the WTerm row height before fitting when appearance changes", () => {
  const host = document.createElement("div");
  host.style.setProperty("--terminal-font-size", "14px");
  host.style.setProperty("--terminal-line-height", "1.15");
  document.body.append(host);
  const seenRowHeights: string[] = [];
  const wt = {
    element: host,
    autoResize: true,
    fit: vi.fn(() => {
      seenRowHeights.push(host.style.getPropertyValue("--term-row-height"));
    }),
    setWideGlyphScale: vi.fn(),
  } as unknown as WTerm;

  const font = attachTerminalFont(wt);
  expect(seenRowHeights[0]).toBe("16.1px");

  host.style.setProperty("--terminal-font-size", "16px");
  host.style.setProperty("--terminal-line-height", "1.4");
  font.apply();
  expect(seenRowHeights.at(-1)).toBe("22.4px");

  font.dispose();
  host.remove();
});
