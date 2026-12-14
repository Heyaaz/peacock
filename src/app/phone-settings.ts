import {
  DEFAULT_TOOL_VIEW_MODE,
  isToolViewMode,
  type ToolViewMode,
} from "../../shared/agent-contract";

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
  }
}
