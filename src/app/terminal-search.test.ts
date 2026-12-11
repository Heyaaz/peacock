/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findTerminalMatches, stepSearchIndex } from "./terminal-search";
import { TerminalSearchBar } from "./terminal-search-bar";
import { TerminalContextMenu } from "./terminal-context-menu";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

describe("findTerminalMatches (B-3)", () => {
  const lines = [
    "Peacock terminal ready",
    "error: Failed to build module",
    "ERROR: retry attempt 2",
    "all 2 checks passed",
  ];

  it("finds case-insensitive matches by default and respects caseSensitive", () => {
    const insensitive = findTerminalMatches(lines, "error");
    expect(insensitive.matches).toEqual([
      { row: 1, col: 0, length: 5 },
      { row: 2, col: 0, length: 5 },
    ]);
    const sensitive = findTerminalMatches(lines, "ERROR", { caseSensitive: true });
    expect(sensitive.matches).toEqual([{ row: 2, col: 0, length: 5 }]);
  });

  it("supports regular expressions and reports invalid regex errors safely", () => {
    const numeric = findTerminalMatches(lines, "\\d+", { regex: true });
    expect(numeric.matches).toEqual([
      { row: 2, col: 21, length: 1 },
      { row: 3, col: 4, length: 1 },
    ]);
    const invalid = findTerminalMatches(lines, "[unclosed", { regex: true });
    expect(invalid.matches).toEqual([]);
    expect(invalid.error).toBeTruthy();
  });

  it("caps matches at maxMatches and marks limited=true", () => {
    const res = findTerminalMatches(["aaa aaa aaa"], "a", { maxMatches: 3 });
    expect(res.matches).toHaveLength(3);
    expect(res.limited).toBe(true);
  });

  it("wraps active search index cleanly forward and backward", () => {
    expect(stepSearchIndex(-1, 3, 1)).toBe(0);
    expect(stepSearchIndex(2, 3, 1)).toBe(0);
    expect(stepSearchIndex(0, 3, -1)).toBe(2);
    expect(stepSearchIndex(0, 0, 1)).toBe(-1);
  });
});

describe("TerminalSearchBar & TerminalContextMenu (B-3)", () => {
  it("handles Enter/Shift+Enter/Escape and match count display in TerminalSearchBar", async () => {
    const onNext = vi.fn();
    const onPrevious = vi.fn();
    const onClose = vi.fn();
    const onQueryChange = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(TerminalSearchBar, {
          query: "err",
          caseSensitive: false,
          regex: false,
          supportsRegex: true,
          matchCount: 4,
          activeIndex: 1,
          onQueryChange,
          onToggleCaseSensitive: () => undefined,
          onToggleRegex: () => undefined,
          onNext,
          onPrevious,
          onClose,
        }),
      );
    });
    expect(container.querySelector(".terminal-search-bar__count")?.textContent).toBe("2 / 4");
    const input = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onPrevious).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("renders context menu actions and disables Copy when nothing is selected", async () => {
    const onCopy = vi.fn();
    const onFind = vi.fn();
    const onSplitHorizontal = vi.fn();
    const onClose = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(TerminalContextMenu, {
          menu: { x: 100, y: 120, hasSelection: false },
          isSplit: false,
          onCopy,
          onPaste: () => undefined,
          onSelectAll: () => undefined,
          onFind,
          onClear: () => undefined,
          onSplitHorizontal,
          onSplitVertical: () => undefined,
          onCloseSplit: () => undefined,
          onClose,
        }),
      );
    });
    const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    const copyBtn = items.find((btn) => btn.textContent?.includes("복사"))!;
    expect(copyBtn.disabled).toBe(true);
    const findBtn = items.find((btn) => btn.textContent?.includes("검색"))!;
    await act(async () => findBtn.click());
    expect(onFind).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
