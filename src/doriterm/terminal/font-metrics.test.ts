/**
 * @vitest-environment happy-dom
 */
import { afterEach, expect, it, vi } from "vitest";
import { applyFontMetrics } from "./font-metrics";

afterEach(() => {
  vi.restoreAllMocks();
});

it("keeps the appearance line height while writing native cell metrics", () => {
  const element = document.createElement("div");
  element.style.setProperty("--term-line-height", "1.15");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 8.4 } as DOMRect);
  Object.defineProperty(window, "devicePixelRatio", { configurable: true, value: 2 });

  expect(applyFontMetrics(element)).toBe(true);
  expect(element.style.getPropertyValue("--term-line-height")).toBe("1.15");
  expect(element.style.getPropertyValue("--term-device-pixel")).toBe("0.5px");
  expect(element.style.getPropertyValue("--term-native-cell-width")).toBe("8.5px");
  expect(element.style.getPropertyValue("--term-native-spacing")).toBe("0.09375px");
});
