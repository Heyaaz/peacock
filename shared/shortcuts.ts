/**
 * Peacock's keyboard shortcuts, declared once.
 *
 * Every handler decides whether a key press is its shortcut by asking this registry
 * (`matchesShortcut`), the main process builds the native menu's accelerators from it
 * (`shortcutAccelerators`), and the shortcut list (⌘/, Settings › 일반) prints it. A shortcut
 * that is not declared here has no handler, and one that is declared is read by a handler:
 * shortcuts.test.ts fails otherwise.
 *
 * Only app-wide shortcuts belong here. Keys that act inside one focused control -- Enter in
 * the composer, the arrows in a menu, Escape closing the dialog it is pressed in -- stay with
 * that control.
 */

/**
 * One physical key chord. Modifiers match exactly: a chord that does not name a modifier
 * does not fire while it is held, so ⌘⇧F is not ⌘F.
 */
export interface ShortcutCombo {
  /** `KeyboardEvent.key`, compared without case. */
  key?: string;
  /**
   * `KeyboardEvent.code`, used instead of `key` where Option or Shift changes what `key`
   * reports (⌥U is a dead key on macOS, so `key` is not "u").
   */
  code?: string;
  meta?: boolean;
  /** Control stands in for ⌘, for the shortcuts that always took either. Needs `meta`. */
  orCtrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export type ShortcutGroupId = "session" | "navigate" | "conversation" | "run";

/** The groups in the order the list shows them; the label is Korean source text for `t()`. */
export const SHORTCUT_GROUPS: readonly { id: ShortcutGroupId; label: string }[] = [
  { id: "session", label: "세션 관리" },
  { id: "navigate", label: "이동·검색" },
  { id: "conversation", label: "대화" },
  { id: "run", label: "작업 실행" },
];

export interface ShortcutDefinition {
  id: string;
  group: ShortcutGroupId;
  /** Korean source text; the screens pass it through `t()`. */
  label: string;
  /** Every chord that triggers it. More than one when the chords are slots (⌘1–⌘9). */
  combos: readonly ShortcutCombo[];
  /** Print the first and last chord (⌘1–⌘9) instead of listing them all. */
  range?: true;
  /**
   * Chords that also trigger it without being listed: the key presses that worked before chords
   * were matched exactly (⌘⇧F finding, ⌘⇧↵ allowing). They are not printed, not in the native
   * menu and not counted as slots; they only keep an old habit working.
   */
  aliases?: readonly ShortcutCombo[];
}

/** ⌘1–⌘9 open the first nine rows of the session list. */
export const SESSION_SHORTCUT_SLOTS = 9;

export const SHORTCUTS = [
  { id: "newSession", group: "session", label: "새 세션", combos: [{ meta: true, key: "t" }] },
  {
    id: "selectSession",
    group: "session",
    label: "세션 1~9로 이동",
    combos: Array.from({ length: SESSION_SHORTCUT_SLOTS }, (_, index) => ({
      meta: true,
      key: String(index + 1),
    })),
    range: true,
  },
  { id: "openSearch", group: "navigate", label: "전체 대화 검색", combos: [{ meta: true, key: "k" }] },
  {
    id: "toggleInbox",
    group: "navigate",
    label: "Inbox 열기·닫기",
    combos: [{ meta: true, alt: true, code: "KeyU" }],
  },
  { id: "showShortcuts", group: "navigate", label: "단축키 목록", combos: [{ meta: true, key: "/" }] },
  {
    id: "toggleSidebar",
    group: "navigate",
    label: "사이드바 접기·펼치기",
    // By position: a Korean or other non-Latin layout writes another letter for the B key
    combos: [{ meta: true, code: "KeyB" }],
  },
  {
    id: "findInConversation",
    group: "conversation",
    label: "이 대화에서 찾기",
    combos: [{ meta: true, orCtrl: true, key: "f" }],
    // ⌘⇧F and ⌃⇧F by letter; ⌥⌘F by position, because Option makes the letter "ƒ"
    aliases: [
      { meta: true, orCtrl: true, shift: true, key: "f" },
      { meta: true, orCtrl: true, alt: true, code: "KeyF" },
    ],
  },
  {
    id: "sideChat",
    group: "conversation",
    label: "사이드 채팅 열기·닫기",
    combos: [{ meta: true, shift: true, code: "KeyB" }],
  },
  { id: "cycleThinking", group: "conversation", label: "사고 수준 바꾸기", combos: [{ shift: true, key: "Tab" }] },
  { id: "abortRun", group: "run", label: "실행 중인 작업 중단", combos: [{ key: "Escape" }] },
  {
    id: "approveTool",
    group: "run",
    label: "승인 대기 중인 도구 허용",
    combos: [{ meta: true, key: "Enter" }],
    aliases: [
      { meta: true, shift: true, key: "Enter" },
      { meta: true, alt: true, key: "Enter" },
    ],
  },
  {
    id: "rejectTool",
    group: "run",
    label: "승인 대기 중인 도구 거절",
    combos: [{ meta: true, key: "Backspace" }],
    aliases: [{ meta: true, shift: true, key: "Backspace" }],
  },
] as const satisfies readonly ShortcutDefinition[];

export type ShortcutId = (typeof SHORTCUTS)[number]["id"];

const BY_ID: ReadonlyMap<string, ShortcutDefinition> = new Map(
  SHORTCUTS.map((definition): [string, ShortcutDefinition] => [definition.id, definition]),
);

export function shortcut(id: ShortcutId): ShortcutDefinition {
  return BY_ID.get(id)!;
}

/** The slice of a `KeyboardEvent` a chord is checked against; also what the main process has. */
export interface ShortcutEvent {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

function normalizeKey(key: string): string {
  const lower = key.toLowerCase();
  return lower === "esc" ? "escape" : lower;
}

export function matchesCombo(combo: ShortcutCombo, event: ShortcutEvent): boolean {
  const commandHeld = combo.meta
    ? (event.metaKey && !event.ctrlKey) || (combo.orCtrl === true && event.ctrlKey && !event.metaKey)
    : !event.metaKey && !event.ctrlKey;
  if (!commandHeld) return false;
  if (event.altKey !== (combo.alt === true) || event.shiftKey !== (combo.shift === true)) return false;
  if (combo.code !== undefined) return event.code === combo.code;
  return combo.key !== undefined && normalizeKey(event.key) === normalizeKey(combo.key);
}

/** The index, within the shortcut's chords, of the one `event` is; undefined when it is none. */
export function matchedComboIndex(id: ShortcutId, event: ShortcutEvent): number | undefined {
  const index = shortcut(id).combos.findIndex((combo) => matchesCombo(combo, event));
  return index < 0 ? undefined : index;
}

export function matchesShortcut(id: ShortcutId, event: ShortcutEvent): boolean {
  if (matchedComboIndex(id, event) !== undefined) return true;
  return shortcut(id).aliases?.some((combo) => matchesCombo(combo, event)) ?? false;
}

function keyLabel(combo: ShortcutCombo): string {
  const code = combo.code?.match(/^Key([A-Z])$/u)?.[1];
  if (code) return code;
  const key = combo.key ?? "";
  switch (normalizeKey(key)) {
    case "enter":
      return "↵";
    case "backspace":
      return "⌫";
    case "escape":
      return "Esc";
    case "tab":
      return "⇥";
    default:
      return key.length === 1 ? key.toUpperCase() : key;
  }
}

/**
 * The keys of a chord one by one, modifiers first in the order macOS menus print them (⌃⌥⇧⌘):
 * ⇧⌘B is ["⇧", "⌘", "B"]. The shortcut list draws each as its own key cap.
 */
export function comboKeys(combo: ShortcutCombo): string[] {
  return [combo.alt ? "⌥" : "", combo.shift ? "⇧" : "", combo.meta ? "⌘" : "", keyLabel(combo)].filter(Boolean);
}

/** A chord as the app prints it elsewhere, modifiers in macOS order: ⌥⌘U, ⇧⌘B, ⇧⇥. */
export function formatCombo(combo: ShortcutCombo): string {
  return comboKeys(combo).join("");
}

/**
 * The chords a shortcut is listed by: the first and last of a range (⌘1 and ⌘9), else every one.
 * `formatShortcut` prints the same chords as one line.
 */
export function listedCombos(definition: ShortcutDefinition): readonly ShortcutCombo[] {
  const { combos } = definition;
  return definition.range && combos.length > 1 ? [combos[0]!, combos[combos.length - 1]!] : combos;
}

export function formatShortcut(definition: ShortcutDefinition): string {
  return listedCombos(definition).map(formatCombo).join(definition.range ? "–" : " · ");
}

const ACCELERATOR_KEYS: Readonly<Record<string, string>> = {
  enter: "Return",
  backspace: "Backspace",
  escape: "Escape",
  tab: "Tab",
};

/** An Electron accelerator for a chord, or undefined when Electron has no name for its key. */
export function comboAccelerator(combo: ShortcutCombo): string | undefined {
  const letter = combo.code?.match(/^Key([A-Z])$/u)?.[1];
  const key = letter ?? ACCELERATOR_KEYS[normalizeKey(combo.key ?? "")] ?? (combo.key?.length === 1 ? combo.key.toUpperCase() : undefined);
  if (!key) return undefined;
  return [combo.meta ? "CommandOrControl" : "", combo.alt ? "Alt" : "", combo.shift ? "Shift" : "", key]
    .filter(Boolean)
    .join("+");
}

/** The native menu's accelerators for a shortcut, one per chord. */
export function shortcutAccelerators(id: ShortcutId): string[] {
  return shortcut(id).combos.flatMap((combo) => comboAccelerator(combo) ?? []);
}

/** The shortcuts per group, in the order the list shows them; empty groups are left out. */
export function shortcutGroups(): { id: ShortcutGroupId; label: string; shortcuts: ShortcutDefinition[] }[] {
  return SHORTCUT_GROUPS.map((group) => ({
    ...group,
    shortcuts: SHORTCUTS.filter((definition) => definition.group === group.id),
  })).filter((group) => group.shortcuts.length > 0);
}
