import type { AgentSession } from "./agent-contract.js";

export interface DesktopIntegrationPreferences {
  preventSleep: boolean;
  menuBarStatus: boolean;
  dockBadge: boolean;
  checkAppUpdates: boolean;
  quickInputShortcut: string;
}

export const DEFAULT_QUICK_INPUT_SHORTCUT = "Control+Alt+Space";

export const DEFAULT_DESKTOP_INTEGRATION: DesktopIntegrationPreferences = {
  preventSleep: true,
  menuBarStatus: true,
  dockBadge: true,
  checkAppUpdates: true,
  quickInputShortcut: DEFAULT_QUICK_INPUT_SHORTCUT,
};

export function parseDesktopIntegration(
  value: unknown,
): DesktopIntegrationPreferences {
  const candidate =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  const flag = (
    key: Exclude<keyof DesktopIntegrationPreferences, "quickInputShortcut">,
  ): boolean => {
    const value = candidate[key];
    return typeof value === "boolean" ? value : DEFAULT_DESKTOP_INTEGRATION[key];
  };
  return {
    preventSleep: flag("preventSleep"),
    menuBarStatus: flag("menuBarStatus"),
    dockBadge: flag("dockBadge"),
    checkAppUpdates: flag("checkAppUpdates"),
    quickInputShortcut:
      typeof candidate.quickInputShortcut === "string" &&
      candidate.quickInputShortcut.trim().length <= 64
        ? candidate.quickInputShortcut.trim()
        : DEFAULT_QUICK_INPUT_SHORTCUT,
  };
}

export type SessionAttentionGroup = "needs-input" | "working" | "completed";

export function sessionAttentionGroup(
  session: Pick<AgentSession, "status" | "phase">,
): SessionAttentionGroup {
  if (session.phase === "compacting" || session.phase === "background") return "working";
  if (session.status === "failed" || session.status === "waiting")
    return "needs-input";
  if (session.status === "running" || session.status === "starting")
    return "working";
  return "completed";
}

export interface SessionAttention {
  working: number;
  needsInput: number;
  unreadCompleted: number;
}

export function summarizeSessionAttention(
  sessions: Iterable<Pick<AgentSession, "status" | "phase" | "unread">>,
): SessionAttention {
  const attention: SessionAttention = {
    working: 0,
    needsInput: 0,
    unreadCompleted: 0,
  };
  for (const session of sessions) {
    const group = sessionAttentionGroup(session);
    if (group === "working") attention.working += 1;
    else if (group === "needs-input") attention.needsInput += 1;
    else if (session.unread) attention.unreadCompleted += 1;
  }
  return attention;
}
