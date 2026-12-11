import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sessionShortcutForInput } from "./settings-ipc.js";
import {
  SHORTCUTS,
  SHORTCUT_GROUPS,
  comboAccelerator,
  formatCombo,
  formatShortcut,
  matchedComboIndex,
  matchesCombo,
  matchesShortcut,
  shortcut,
  shortcutAccelerators,
  shortcutGroups,
  type ShortcutCombo,
  type ShortcutDefinition,
  type ShortcutEvent,
  type ShortcutId,
} from "./shortcuts.js";

function press(key: string, init: Partial<ShortcutEvent> = {}): ShortcutEvent {
  return { key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...init };
}

describe("matchesShortcut", () => {
  it("matches the chord and nothing wider: a modifier that is not declared must not be held", () => {
    expect(matchesShortcut("openSearch", press("k", { metaKey: true }))).toBe(true);
    expect(matchesShortcut("openSearch", press("K", { metaKey: true }))).toBe(true);
    expect(matchesShortcut("openSearch", press("k"))).toBe(false);
    expect(matchesShortcut("openSearch", press("k", { metaKey: true, shiftKey: true }))).toBe(false);
    expect(matchesShortcut("openSearch", press("k", { metaKey: true, altKey: true }))).toBe(false);
    expect(matchesShortcut("openSearch", press("k", { ctrlKey: true }))).toBe(false);
    expect(matchesShortcut("openSearch", press("k", { metaKey: true, ctrlKey: true }))).toBe(false);
  });

  it("accepts Control for ⌘ only where the chord says so", () => {
    expect(matchesShortcut("findInConversation", press("f", { metaKey: true }))).toBe(true);
    expect(matchesShortcut("findInConversation", press("F", { ctrlKey: true }))).toBe(true);
    expect(matchesShortcut("findInConversation", press("f", { metaKey: true, ctrlKey: true }))).toBe(false);
    expect(matchesShortcut("findInConversation", press("g", { metaKey: true }))).toBe(false);
    expect(matchesShortcut("newSession", press("t", { ctrlKey: true }))).toBe(false);
  });

  it("reads chords that Option or Shift would change from the physical key", () => {
    // Option turns U into a dead key on macOS, so `key` is not "u".
    expect(
      matchesShortcut("toggleInbox", press("¨", { code: "KeyU", metaKey: true, altKey: true })),
    ).toBe(true);
    expect(matchesShortcut("toggleInbox", press("u", { code: "KeyU", metaKey: true }))).toBe(false);
    expect(
      matchesShortcut("sideChat", press("B", { code: "KeyB", metaKey: true, shiftKey: true })),
    ).toBe(true);
    expect(matchesShortcut("sideChat", press("b", { code: "KeyB", metaKey: true }))).toBe(false);
    // no `code` on the event (the main process has none) never matches a code chord
    expect(matchesShortcut("sideChat", press("b", { metaKey: true, shiftKey: true }))).toBe(false);
  });

  it("covers the keys without a letter: Escape, Tab, Enter, Backspace and the slash", () => {
    expect(matchesShortcut("abortRun", press("Escape"))).toBe(true);
    expect(matchesShortcut("abortRun", press("Esc"))).toBe(true);
    expect(matchesShortcut("abortRun", press("Escape", { metaKey: true }))).toBe(false);
    expect(matchesShortcut("abortRun", press("Escape", { shiftKey: true }))).toBe(false);
    expect(matchesShortcut("cycleThinking", press("Tab", { shiftKey: true }))).toBe(true);
    expect(matchesShortcut("cycleThinking", press("Tab"))).toBe(false);
    expect(matchesShortcut("cycleThinking", press("Tab", { shiftKey: true, metaKey: true }))).toBe(false);
    expect(matchesShortcut("approveTool", press("Enter", { metaKey: true }))).toBe(true);
    expect(matchesShortcut("approveTool", press("Enter", { metaKey: true, ctrlKey: true }))).toBe(false);
    expect(matchesShortcut("approveTool", press("Enter", { shiftKey: true }))).toBe(false);
    expect(matchesShortcut("approveTool", press("Enter"))).toBe(false);
    expect(matchesShortcut("rejectTool", press("Backspace", { metaKey: true }))).toBe(true);
    expect(matchesShortcut("showShortcuts", press("/", { metaKey: true }))).toBe(true);
    expect(matchesShortcut("showShortcuts", press("/"))).toBe(false);
  });

  it("reads ⌘B from the physical key, apart from ⌘⇧B, which is the side chat", () => {
    // a Korean layout writes another letter for the B key, so the letter is not what is asked
    expect(matchesShortcut("toggleSidebar", press("ㅠ", { code: "KeyB", metaKey: true }))).toBe(true);
    expect(matchesShortcut("toggleSidebar", press("b", { code: "KeyB", metaKey: true }))).toBe(true);
    expect(matchesShortcut("toggleSidebar", press("B", { code: "KeyB", metaKey: true, shiftKey: true }))).toBe(false);
    expect(matchesShortcut("sideChat", press("b", { code: "KeyB", metaKey: true }))).toBe(false);
    expect(matchesShortcut("toggleSidebar", press("b", { code: "KeyB" }))).toBe(false);
    expect(matchesShortcut("toggleSidebar", press("b", { code: "KeyB", ctrlKey: true }))).toBe(false);
    expect(matchesShortcut("toggleSidebar", press("b", { code: "KeyB", metaKey: true, altKey: true }))).toBe(false);
    // no `code` on the event (the main process has none) never matches a code chord
    expect(matchesShortcut("toggleSidebar", press("b", { metaKey: true }))).toBe(false);
  });

  it("still answers the chords that worked before matching was exact, without listing them", () => {
    // finding: ⌘⇧F and ⌃⇧F by letter, ⌥⌘F by position (Option makes the letter "ƒ")
    expect(matchesShortcut("findInConversation", press("f", { metaKey: true, shiftKey: true }))).toBe(true);
    expect(matchesShortcut("findInConversation", press("F", { ctrlKey: true, shiftKey: true }))).toBe(true);
    expect(matchesShortcut("findInConversation", press("ƒ", { code: "KeyF", metaKey: true, altKey: true }))).toBe(true);
    expect(matchesShortcut("findInConversation", press("f", { metaKey: true, altKey: true, shiftKey: true }))).toBe(false);
    // allowing: ⌘⇧↵ and ⌥⌘↵
    expect(matchesShortcut("approveTool", press("Enter", { metaKey: true, shiftKey: true }))).toBe(true);
    expect(matchesShortcut("approveTool", press("Enter", { metaKey: true, altKey: true }))).toBe(true);
    expect(matchesShortcut("approveTool", press("Enter", { metaKey: true, altKey: true, shiftKey: true }))).toBe(false);
    // rejecting: ⌘⇧⌫
    expect(matchesShortcut("rejectTool", press("Backspace", { metaKey: true, shiftKey: true }))).toBe(true);
    expect(matchesShortcut("rejectTool", press("Backspace", { metaKey: true, altKey: true }))).toBe(false);
    // an alias never turns into another shortcut's chord
    expect(matchesShortcut("approveTool", press("Backspace", { metaKey: true, shiftKey: true }))).toBe(false);
    expect(matchesShortcut("rejectTool", press("Enter", { metaKey: true, shiftKey: true }))).toBe(false);
    // and it is not a slot of its own: the slot index and the native menu only know the listed chords
    expect(matchedComboIndex("approveTool", press("Enter", { metaKey: true, shiftKey: true }))).toBeUndefined();
    expect(shortcutAccelerators("approveTool")).toEqual(["CommandOrControl+Return"]);
    expect(shortcutAccelerators("findInConversation")).toEqual(["CommandOrControl+F"]);
    expect(shortcutAccelerators("rejectTool")).toEqual(["CommandOrControl+Backspace"]);
  });

  it("tells which slot of ⌘1–⌘9 was pressed", () => {
    expect(matchedComboIndex("selectSession", press("1", { metaKey: true }))).toBe(0);
    expect(matchedComboIndex("selectSession", press("9", { metaKey: true }))).toBe(8);
    expect(matchedComboIndex("selectSession", press("0", { metaKey: true }))).toBeUndefined();
    expect(matchedComboIndex("selectSession", press("1", { metaKey: true, altKey: true }))).toBeUndefined();
  });

  it("feeds the main process's key mapper from the same declarations", () => {
    const input = (key: string, meta = true) => ({
      type: "keyDown",
      key,
      meta,
      control: false,
      alt: false,
      shift: false,
    });
    expect(sessionShortcutForInput(input("t"))).toEqual({ type: "new" });
    expect(sessionShortcutForInput(input("4"))).toEqual({ type: "select", index: 3 });
    expect(sessionShortcutForInput(input("Escape", false))).toEqual({ type: "abort" });
    // ⌘K is the renderer's shortcut, not one of the session keys
    expect(sessionShortcutForInput(input("k"))).toBeUndefined();
  });
});

describe("how shortcuts are printed", () => {
  it("prints each shortcut the way the rest of the app writes it", () => {
    const printed = Object.fromEntries(SHORTCUTS.map((shortcut) => [shortcut.id, formatShortcut(shortcut)]));
    expect(printed).toEqual({
      newSession: "⌘T",
      selectSession: "⌘1–⌘9",
      openSearch: "⌘K",
      toggleInbox: "⌥⌘U",
      showShortcuts: "⌘/",
      toggleSidebar: "⌘B",
      findInConversation: "⌘F",
      sideChat: "⌘⇧B",
      cycleThinking: "⇧⇥",
      abortRun: "Esc",
      approveTool: "⌘↵",
      rejectTool: "⌘⌫",
    });
  });

  it("prints none of the aliases", () => {
    expect(formatShortcut(shortcut("findInConversation"))).toBe("⌘F");
    for (const definition of SHORTCUTS as readonly ShortcutDefinition[])
      for (const alias of definition.aliases ?? []) expect(formatShortcut(definition)).not.toContain(formatCombo(alias));
  });

  it("formats a single chord", () => {
    expect(formatCombo({ meta: true, key: "t" })).toBe("⌘T");
    expect(formatCombo({ meta: true, alt: true, shift: true, key: "x" })).toBe("⌥⌘⇧X");
  });

  it("turns chords into Electron accelerators for the native menu", () => {
    expect(shortcutAccelerators("newSession")).toEqual(["CommandOrControl+T"]);
    expect(shortcutAccelerators("selectSession")).toEqual(
      Array.from({ length: 9 }, (_, index) => `CommandOrControl+${index + 1}`),
    );
    expect(comboAccelerator({ meta: true, alt: true, code: "KeyU" })).toBe("CommandOrControl+Alt+U");
    expect(comboAccelerator({ meta: true, key: "Enter" })).toBe("CommandOrControl+Return");
    expect(comboAccelerator({ shift: true, key: "Tab" })).toBe("Shift+Tab");
    expect(comboAccelerator({ meta: true, key: "ArrowUp" })).toBeUndefined();
  });
});

describe("registry", () => {
  const signature = (combo: ShortcutCombo): string =>
    [
      combo.meta ? "meta" : "",
      combo.orCtrl ? "ctrl" : "",
      combo.alt ? "alt" : "",
      combo.shift ? "shift" : "",
      combo.code ?? combo.key?.toLowerCase() ?? "",
    ].join("+");

  it("declares each shortcut once, with a chord, in a known group", () => {
    const ids = SHORTCUTS.map((shortcut) => shortcut.id);
    expect(new Set(ids).size).toBe(ids.length);
    const groups = new Set(SHORTCUT_GROUPS.map((group) => group.id));
    const declared: readonly ShortcutDefinition[] = SHORTCUTS;
    for (const shortcut of declared) {
      expect(groups.has(shortcut.group), shortcut.id).toBe(true);
      expect(shortcut.combos.length, shortcut.id).toBeGreaterThan(0);
      for (const combo of [...shortcut.combos, ...(shortcut.aliases ?? [])])
        expect(combo.key !== undefined || combo.code !== undefined, shortcut.id).toBe(true);
    }
  });

  it("gives no two shortcuts the same chord, aliases included", () => {
    const seen = new Map<string, string>();
    for (const shortcut of SHORTCUTS)
      for (const combo of [...shortcut.combos, ...((shortcut as ShortcutDefinition).aliases ?? [])]) {
        const key = signature(combo);
        expect(seen.get(key), `${shortcut.id} repeats ${key}`).toBeUndefined();
        seen.set(key, shortcut.id);
      }
  });

  it("matches a chord with at most one shortcut", () => {
    const events: ShortcutEvent[] = [
      press("k", { metaKey: true }),
      press("f", { metaKey: true }),
      press("Enter", { metaKey: true }),
      press("Tab", { shiftKey: true }),
      press("Escape"),
      press("/", { metaKey: true }),
      { ...press("b", { metaKey: true }), code: "KeyB" },
      { ...press("B", { metaKey: true, shiftKey: true }), code: "KeyB" },
      press("5", { metaKey: true }),
      press("f", { metaKey: true, shiftKey: true }),
      press("Enter", { metaKey: true, altKey: true }),
      press("Backspace", { metaKey: true, shiftKey: true }),
    ];
    for (const event of events)
      expect(SHORTCUTS.filter((shortcut) => matchesShortcut(shortcut.id, event)).length).toBe(1);
  });

  it("lists every shortcut once, grouped in display order", () => {
    const listed = shortcutGroups().flatMap((group) => group.shortcuts.map((shortcut) => shortcut.id));
    expect([...listed].sort()).toEqual(SHORTCUTS.map((shortcut) => shortcut.id).sort());
  });

  it("matchesCombo ignores an event's key when the chord names a code", () => {
    expect(matchesCombo({ meta: true, code: "KeyU" }, { ...press("x", { metaKey: true }), code: "KeyU" })).toBe(true);
  });
});

function productionSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : productionSources(file);
    return /\.(?:ts|tsx)$/u.test(entry.name) && !entry.name.includes(".test.") ? [file] : [];
  });
}

describe("the registry and the handlers stay in step", () => {
  const root = path.join(import.meta.dirname, "..");
  const registry = path.join(root, "shared", "shortcuts.ts");
  const sources = ["src", "electron", "shared"]
    .flatMap((directory) => productionSources(path.join(root, directory)))
    .filter((file) => file !== registry)
    .map((file) => ({ file: path.relative(root, file), text: readFileSync(file, "utf8") }));

  it("reads every declared shortcut in a handler or in the native menu", () => {
    // A row in the list that nothing acts on would promise a key that does nothing.
    const unread = SHORTCUTS.map((shortcut) => shortcut.id).filter(
      (id: ShortcutId) =>
        !sources.some(({ text }) =>
          new RegExp(`(?:matchesShortcut|matchedComboIndex|shortcutAccelerators)\\(\\s*["']${id}["']`, "u").test(text),
        ),
    );
    expect(unread).toEqual([]);
  });

  it("has no handler that checks a letter key, a physical key or an accelerator on its own", () => {
    // A shortcut checked by hand never reaches the list. These are the spellings the
    // handlers used before the registry; a new one must be declared in shared/shortcuts.ts
    // and read through matchesShortcut instead. Keys that act inside one control (Enter,
    // the arrows, Escape on a dialog's own field) are not shortcuts and are not looked for.
    const byHand = [
      /\.code\s*[!=]==\s*["'`](?:Key|Digit)/u,
      /toLowerCase\(\)\s*[!=]==\s*["'][a-z0-9/,.[\]]["']/u,
      /\.key\s*[!=]==\s*["'][a-zA-Z0-9/,.]["']/u,
      /accelerator:\s*[`"']/u,
    ];
    const found = sources.flatMap(({ file, text }) =>
      text
        .split("\n")
        .map((line, index) => ({ line, at: `${file}:${index + 1}` }))
        .filter(({ line }) => byHand.some((pattern) => pattern.test(line)))
        .map(({ at, line }) => `${at}: ${line.trim()}`),
    );
    expect(found).toEqual([]);
  });
});
