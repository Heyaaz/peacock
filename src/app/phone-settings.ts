import {
  DEFAULT_TOOL_VIEW_MODE,
  isToolViewMode,
  type ToolViewMode,
} from "../../shared/agent-contract";

/**
 * What a phone keeps for itself (design M7).
 *
 * A remote device never writes the host's preferences. Its theme and language already live in
 * this browser's storage (theme.ts, i18n.ts); the conversation density joins them here, so a
 * phone reading the same session as the Mac can show it plainer or denser without changing what
 * the Mac shows.
 */
const TOOL_VIEW_MODE_KEY = "gajae:remote.tool-view-mode";

function browserStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readPhoneToolViewMode(
  storage: Pick<Storage, "getItem"> | null | undefined = browserStorage(),
): ToolViewMode {
  try {
    const stored = storage?.getItem(TOOL_VIEW_MODE_KEY);
    return isToolViewMode(stored) ? stored : DEFAULT_TOOL_VIEW_MODE;
  } catch {
    return DEFAULT_TOOL_VIEW_MODE;
  }
}

export function storePhoneToolViewMode(
  mode: ToolViewMode,
  storage: Pick<Storage, "setItem"> | null | undefined = browserStorage(),
): void {
  try {
    storage?.setItem(TOOL_VIEW_MODE_KEY, mode);
  } catch {
    // A browser that refuses storage still shows the choice until the page reloads.
  }
}
