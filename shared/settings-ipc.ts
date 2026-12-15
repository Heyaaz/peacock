import type { ImageAttachment, SessionWorkLink, WorktreePull } from "./agent-contract.js";
import { matchedComboIndex, matchesShortcut } from "./shortcuts.js";

export const SETTINGS_IPC = {
  getPreferences: "agent-control:settings:get-preferences",
  chooseWorkspace: "agent-control:settings:choose-workspace",
  inspectWorkspace: "agent-control:settings:inspect-workspace",
  prepareImages: "agent-control:settings:prepare-images",
  prepareFiles: "agent-control:settings:prepare-files",
  discardAttachments: "agent-control:settings:discard-attachments",
  setWorkspaceLabel: "agent-control:settings:set-workspace-label",
  setThoughtsExpanded: "agent-control:settings:set-thoughts-expanded",
  setToolViewMode: "agent-control:settings:set-tool-view-mode",
  setNotificationPreferences:
    "agent-control:settings:set-notification-preferences",
  setDesktopIntegration: "agent-control:settings:set-desktop-integration",
  setLanguage: "agent-control:settings:set-language",
  setRunningSubmission: "agent-control:settings:set-running-submission",
  setNewSession: "agent-control:settings:set-new-session",
  setAgentPreferences: "agent-control:settings:set-agent-preferences",
  setViewedSession: "agent-control:settings:set-viewed-session",
  savePreferences: "agent-control:settings:save-preferences",
  checkGjcUpdate: "agent-control:settings:check-gjc-update",
  installGjcUpdate: "agent-control:settings:install-gjc-update",
  listGjcSettings: "agent-control:settings:list-gjc-settings",
  applyGjcSettings: "agent-control:settings:apply-gjc-settings",
  listCommandRules: "agent-control:settings:list-command-rules",
  removeCommandRule: "agent-control:settings:remove-command-rule",
  listProjectSettings: "agent-control:settings:list-project-settings",
  setProjectSettings: "agent-control:settings:set-project-settings",
  confirm: "agent-control:settings:confirm",
  getAppUpdateStatus: "agent-control:settings:get-app-update-status",
  checkAppUpdate: "agent-control:settings:check-app-update",
  installAppUpdate: "agent-control:settings:install-app-update",
  checkEnvironment: "agent-control:settings:check-environment",
  environmentCheckDue: "agent-control:settings:environment-check-due",
  quickInputShortcutStatus: "agent-control:settings:quick-input-shortcut-status",
  getSystemInfo: "agent-control:settings:get-system-info",
  revealDataFolder: "agent-control:settings:reveal-data-folder",
} as const;

export interface SystemInfo {
  appVersion: string;
  userData: string;
  migration?: { from: string; migratedAt: string; files: number; bytes: number };
  legacyUserData?: string;
  legacyImportNotes?: string[];
  herdrCore?: { session: string; running: boolean; bundledVersion: string; version?: string };
}

export interface WorkspaceInspection {
  broad: boolean;
  git: boolean;
  newSessionWorktreeRoot?: string;
}

export const DESKTOP_IPC = {
  cycleEffort: "gajae:shortcut:cycle-effort",
  abortRun: "gajae:shortcut:abort-run",
  sessionShortcut: "gajae:shortcut:session",
} as const;

export type NewSessionPrefill = {
  workspace?: string;
  title?: string;
  prompt?: string;
  isolation?: "workspace" | "worktree";
  worktreeBranch?: string;
  worktreeBranchExisting?: boolean;
  worktreePull?: WorktreePull;
  mainCheckout?: true;
  workLink?: SessionWorkLink;
  images?: ImageAttachment[];
};

export type InvalidLinkReason =
  | { kind: "path"; path: string }
  | { kind: "prompt"; limit: number }
  | { kind: "session" };

export type SessionShortcut =
  | { type: "new"; prefill?: NewSessionPrefill }
  | { type: "open"; sessionId: string }
  | { type: "invalidLink"; reason: InvalidLinkReason }
  | { type: "select"; index: number }
  | { type: "abort" }
  | { type: "inbox" }
  | { type: "browser" };

export function sessionShortcutForInput(input: {
  type: string;
  key: string;
  meta: boolean;
  control: boolean;
  alt: boolean;
  shift: boolean;
}): SessionShortcut | undefined {
  if (input.type !== "keyDown") return undefined;
  const event = {
    key: input.key,
    metaKey: input.meta,
    ctrlKey: input.control,
    altKey: input.alt,
    shiftKey: input.shift,
  };
  if (matchesShortcut("abortRun", event)) return { type: "abort" };
  if (matchesShortcut("newSession", event)) return { type: "new" };
  const slot = matchedComboIndex("selectSession", event);
  return slot === undefined ? undefined : { type: "select", index: slot };
}

export function isEscapeKey(key: string): boolean {
  return key === "Escape" || key === "Esc";
}
