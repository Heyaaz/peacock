
export interface ShortcutCombo {
  key?: string;
  code?: string;
  meta?: boolean;
  orCtrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export type ShortcutGroupId = "session" | "navigate" | "conversation" | "run";

export const SHORTCUT_GROUPS: readonly { id: ShortcutGroupId; label: string }[] = [
  { id: "session", label: "세션 관리" },
  { id: "navigate", label: "이동·검색" },
  { id: "conversation", label: "대화" },
  { id: "run", label: "작업 실행" },
];

export interface ShortcutDefinition {
  id: string;
  group: ShortcutGroupId;
  label: string;
  combos: readonly ShortcutCombo[];
  range?: true;
  aliases?: readonly ShortcutCombo[];
}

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
    combos: [{ meta: true, code: "KeyB" }],
  },
  {
    id: "findInConversation",
    group: "conversation",
    label: "이 대화에서 찾기",
    combos: [{ meta: true, orCtrl: true, key: "f" }],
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

export function comboKeys(combo: ShortcutCombo): string[] {
  return [combo.alt ? "⌥" : "", combo.shift ? "⇧" : "", combo.meta ? "⌘" : "", keyLabel(combo)].filter(Boolean);
}

export function formatCombo(combo: ShortcutCombo): string {
  return comboKeys(combo).join("");
}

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

export function comboAccelerator(combo: ShortcutCombo): string | undefined {
  const letter = combo.code?.match(/^Key([A-Z])$/u)?.[1];
  const key = letter ?? ACCELERATOR_KEYS[normalizeKey(combo.key ?? "")] ?? (combo.key?.length === 1 ? combo.key.toUpperCase() : undefined);
  if (!key) return undefined;
  return [combo.meta ? "CommandOrControl" : "", combo.alt ? "Alt" : "", combo.shift ? "Shift" : "", key]
    .filter(Boolean)
    .join("+");
}

export function shortcutAccelerators(id: ShortcutId): string[] {
  return shortcut(id).combos.flatMap((combo) => comboAccelerator(combo) ?? []);
}

export function shortcutGroups(): { id: ShortcutGroupId; label: string; shortcuts: ShortcutDefinition[] }[] {
  return SHORTCUT_GROUPS.map((group) => ({
    ...group,
    shortcuts: SHORTCUTS.filter((definition) => definition.group === group.id),
  })).filter((group) => group.shortcuts.length > 0);
}
