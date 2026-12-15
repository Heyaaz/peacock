export type GjcSettingValue = boolean | number;

export interface GjcSetting {
  key: string;
  type: "boolean" | "number";
  value: GjcSettingValue | null;
  description?: string;
}

export interface GjcSettingChange {
  key: string;
  value: GjcSettingValue;
}

const HIDDEN_ROOTS = new Set([
  "autocompleteMaxVisible", "clearOnShrink", "collapseChangelog", "colorBlindMode",
  "display", "emojiAutocomplete", "hideThinkingBlock", "mouse", "sdk",
  "showHardwareCursor", "startup", "statusLine", "syntaxHighlighting", "tasksPane",
  "terminal", "theme", "tui",
]);
const HIDDEN_KEYS = new Set([
  "goal.statusInFooter", "irc.sidebar.enabled", "notifications.terminalBell",
  "notifications.bellOnComplete", "notifications.bellOnApproval", "notifications.bellOnAsk",
]);

export function editableGjcSettings(listing: unknown): GjcSetting[] {
  if (!listing || typeof listing !== "object" || Array.isArray(listing))
    throw new Error("gjc config list returned an unexpected shape");
  const settings: GjcSetting[] = [];
  for (const [key, entry] of Object.entries(listing)) {
    if (HIDDEN_KEYS.has(key) || HIDDEN_ROOTS.has(key.split(".")[0]!)) continue;
    if (!entry || typeof entry !== "object") continue;
    const { type, value, description } = entry as Record<string, unknown>;
    if (type !== "boolean" && type !== "number") continue;
    if (value !== null && typeof value !== type) continue;
    if (type === "number" && value !== null && !Number.isFinite(value)) continue;
    settings.push({
      key,
      type,
      value: value as GjcSetting["value"],
      ...(typeof description === "string" && description ? { description } : {}),
    });
  }
  return settings.sort((left, right) => left.key.localeCompare(right.key));
}
