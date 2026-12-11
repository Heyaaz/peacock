/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SHORTCUTS, SHORTCUT_GROUPS, formatShortcut } from "../../shared/shortcuts";
import { setLanguageMode } from "../i18n";
import { MESSAGES } from "../i18n-messages";
import { ShortcutTable, ShortcutsDialog } from "./shortcuts-panel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  setLanguageMode("ko");
});

async function mount(node: ReturnType<typeof createElement>): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
}

describe("ShortcutTable", () => {
  it("prints every declared shortcut with its keys, grouped", () => {
    const markup = renderToStaticMarkup(createElement(ShortcutTable));
    for (const shortcut of SHORTCUTS) {
      expect(markup).toContain(shortcut.label);
      // one line for a screen reader, one cap per key on screen
      expect(markup).toContain(`aria-label="${formatShortcut(shortcut)}"`);
    }
    for (const group of ["세션 관리", "이동·검색", "대화", "작업 실행"]) expect(markup).toContain(group);
    // the keys the handlers react to, as the user reads them
    expect(markup).toContain("<kbd>⌘</kbd><kbd>K</kbd>");
    expect(markup).toContain("<kbd>⌘</kbd><kbd>/</kbd>");
    // modifiers in the order macOS menus print them
    expect(markup).toContain("<kbd>⇧</kbd><kbd>⌘</kbd><kbd>B</kbd>");
    expect(markup).toContain("<kbd>⌥</kbd><kbd>⌘</kbd><kbd>U</kbd>");
  });

  it("prints a range as its first and last chord, each in caps", async () => {
    await mount(createElement(ShortcutTable));
    const range = document.querySelector('[aria-label="⌘1–⌘9"]');
    expect(range?.querySelectorAll("kbd")).toHaveLength(4);
    expect(range?.textContent).toBe("⌘1–⌘9");
  });

  it("gives each group a heading that names its list, and a card in Settings", async () => {
    await mount(createElement(ShortcutTable, { card: true }));
    expect(document.querySelector(".shortcut-list--cards")).not.toBeNull();
    const groups = [...document.querySelectorAll<HTMLElement>(".shortcut-group")];
    expect(groups).toHaveLength(SHORTCUT_GROUPS.length);
    for (const group of groups) {
      const heading = document.getElementById(group.getAttribute("aria-labelledby")!);
      expect(heading?.tagName).toBe("H4");
      expect(group.contains(heading)).toBe(true);
    }
  });

  it("has an English line for every label and group, since the list is translated at render time", () => {
    // i18n.test.ts only sees literal t("…") calls; these arrive through t(definition.label).
    const missing = [...SHORTCUT_GROUPS.map((group) => group.label), ...SHORTCUTS.map((shortcut) => shortcut.label)].filter(
      (label) => !(label in MESSAGES),
    );
    expect(missing).toEqual([]);
  });

  it("follows the window's language", () => {
    setLanguageMode("en");
    const markup = renderToStaticMarkup(createElement(ShortcutTable));
    expect(markup).toContain("Search all conversations");
    expect(markup).toContain("Navigate and search");
    expect(markup).not.toContain("전체 대화 검색");
  });
});

describe("ShortcutsDialog", () => {
  it("is a modal dialog that lists the shortcuts and closes from its button", async () => {
    const onClose = vi.fn();
    await mount(createElement(ShortcutsDialog, { onClose }));
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.getAttribute("aria-modal")).toBe("true");
    expect(dialog?.getAttribute("aria-label")).toBe("키보드 단축키");
    expect(dialog?.textContent).toContain("전체 대화 검색");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("닫기");

    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="닫기"]')!.click());
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a click outside the dialog but not on one inside it", async () => {
    const onClose = vi.fn();
    await mount(createElement(ShortcutsDialog, { onClose }));
    const down = () => new MouseEvent("mousedown", { bubbles: true });
    await act(async () => document.querySelector(".shortcuts-dialog")!.dispatchEvent(down()));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => document.querySelector(".modal-backdrop")!.dispatchEvent(down()));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("takes Escape for itself, so a dialog underneath stays open", async () => {
    const onClose = vi.fn();
    const underneath = vi.fn();
    window.addEventListener("keydown", underneath);
    try {
      await mount(createElement(ShortcutsDialog, { onClose }));
      const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await act(async () => {
        document.body.dispatchEvent(escape);
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(escape.defaultPrevented).toBe(true);
      expect(underneath).not.toHaveBeenCalled();

      // other keys pass through untouched
      await act(async () => {
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      });
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(underneath).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", underneath);
    }
  });

  it("gives focus back to where it was opened from", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    await mount(createElement(ShortcutsDialog, { onClose: () => undefined }));
    expect(document.activeElement).not.toBe(opener);
    act(() => root?.unmount());
    root = undefined;
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
