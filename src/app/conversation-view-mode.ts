import { isToolViewMode, type ToolViewMode } from "../../shared/agent-contract";

const STORAGE_KEY = "peacock:conversation-view-modes";

/** Per-session display modes. A session not in the record follows the global default. */
export type ConversationViewModes = Readonly<Record<string, ToolViewMode>>;

function defaultStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function conversationViewMode(
  modes: ConversationViewModes,
  sessionId: string,
  fallback: ToolViewMode,
): ToolViewMode {
  return modes[sessionId] ?? fallback;
}

export function withConversationViewMode(
  modes: ConversationViewModes,
  sessionId: string,
  mode: ToolViewMode,
): ConversationViewModes {
  return { ...modes, [sessionId]: mode };
}

/**
 * Reads the saved per-conversation modes. Missing or junk values are ignored rather than
 * making a conversation fail to open; an unknown mode falls back to the global default.
 */
export function readConversationViewModes(
  storage: Pick<Storage, "getItem"> | null = defaultStorage(),
): ConversationViewModes {
  try {
    const raw = storage?.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const modes: Record<string, ToolViewMode> = {};
    for (const [sessionId, mode] of Object.entries(parsed)) {
      if (sessionId && isToolViewMode(mode)) modes[sessionId] = mode;
    }
    return modes;
  } catch {
    return {};
  }
}

export function storeConversationViewModes(
  modes: ConversationViewModes,
  storage: Pick<Storage, "setItem"> | null = defaultStorage(),
): void {
  try {
    storage?.setItem(STORAGE_KEY, JSON.stringify(modes));
  } catch {
    // A disabled storage must not make the conversation control unusable.
  }
}
