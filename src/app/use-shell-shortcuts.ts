import { useEffect } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { AgentSession, BackendConnection, TranscriptItem } from "../backend/types";
import type { NewSessionPrefill, WorkspaceInspection } from "../../shared/settings-ipc";
import type { NewSessionInput } from "./dialogs";
import { approveChoice, rejectChoice } from "./approval-choice";
import { escapeCancelsRun, invalidLinkMessage, isTextEntryTarget, modalDialogOpen, textEntryHasText } from "./shell-model";
import type { CenterView } from "./shell-model";
import { parallelGroupIdOf } from "./sidebar-model";
import { matchesShortcut } from "../../shared/shortcuts";

export interface ShellShortcutsContext {
  surfaceRef: MutableRefObject<"chat" | "terminal">;
  selectedSessionRef: MutableRefObject<AgentSession | null>;
  sessionLinkRef: MutableRefObject<{ listed: boolean; waiting?: string }>;
  sessionsRef: MutableRefObject<AgentSession[]>;
  connection: BackendConnection;
  selectedSession: AgentSession | null;
  centerView: CenterView;
  searchOpen: boolean;
  newSessionRequest: { prefill?: NewSessionPrefill; serial: number } | null;
  resumeOpen: boolean;
  settingsOpen: boolean;
  findOpen: boolean;
  shortcutsOpen: boolean;
  shortcutSessions: readonly AgentSession[];
  pendingApprovals: Extract<TranscriptItem, { kind: "tool" }>[];
  focusedApprovalId: string | undefined;
  createSession: (input: NewSessionInput) => void | Promise<void>;
  defaultNewSessionInput: (workspace: string, worktreeRoot?: string) => Promise<NewSessionInput>;
  cancelRun: (sessionId: string) => Promise<void>;
  openLinkedSession: (sessionId: string, known: readonly AgentSession[]) => void;
  openNewSessionDialog: (prefill?: NewSessionPrefill) => void;
  openParallelGroup: (groupId: string) => void;
  selectSession: (sessionId: string) => void;
  resolveToolCall: (toolId: string, optionId: string, comment?: string) => void;
  toggleInbox: () => void;
  toggleSidebar: (options?: { instant?: boolean }) => void;
  openInbox?: () => void;
  openBrowser?: () => void;
  setAppError: (message: string) => void;
  setSearchOpen: Dispatch<SetStateAction<boolean>>;
  setFindOpen: Dispatch<SetStateAction<boolean>>;
  setShortcutsOpen: Dispatch<SetStateAction<boolean>>;
}

export function useShellShortcuts(context: ShellShortcutsContext): void {
  const {
    surfaceRef,
    selectedSessionRef,
    sessionLinkRef,
    sessionsRef,
    connection,
    selectedSession,
    centerView,
    searchOpen,
    newSessionRequest,
    resumeOpen,
    settingsOpen,
    findOpen,
    shortcutsOpen,
    shortcutSessions,
    pendingApprovals,
    focusedApprovalId,
    createSession,
    defaultNewSessionInput,
    cancelRun,
    openLinkedSession,
    openNewSessionDialog,
    openParallelGroup,
    selectSession,
    resolveToolCall,
    toggleInbox,
    toggleSidebar,
    openInbox,
    openBrowser,
    setAppError,
    setSearchOpen,
    setFindOpen,
    setShortcutsOpen,
  } = context;
  const dismissibleSurfaceOpen =
    centerView === "inbox" ||
    centerView === "parallel" ||
    searchOpen ||
    newSessionRequest !== null ||
    resumeOpen ||
    settingsOpen ||
    findOpen ||
    shortcutsOpen;

  useEffect(() => {
    const unsubscribe = window.agentControlDesktop?.onSessionShortcut(
      (shortcut) => {
        if (shortcut.type === "abort") {
          if (surfaceRef.current === "terminal") return;
          const session = selectedSessionRef.current;
          if (session) void cancelRun(session.id).catch(() => undefined);
          return;
        }
        if (shortcut.type === "new") {
          if (shortcut.prefill) {
            openNewSessionDialog(shortcut.prefill);
            return;
          }
          const workspace = selectedSession?.workspace || connection.workspace;
          if (!workspace) {
            openNewSessionDialog();
            return;
          }
          const settings = window.agentControlDesktop?.settings;
          void (settings
            ? settings.inspectWorkspace(workspace)
            : Promise.resolve<WorkspaceInspection>({ broad: false, git: false })
          ).then(
            (info) =>
              info.broad
                ? openNewSessionDialog()
                : Promise.resolve(defaultNewSessionInput(workspace, info.newSessionWorktreeRoot)).then((input) =>
                    createSession(input),
                  ),
            () => openNewSessionDialog(),
          );
          return;
        }
        if (shortcut.type === "open") {
          if (sessionLinkRef.current.listed)
            openLinkedSession(shortcut.sessionId, sessionsRef.current);
          else sessionLinkRef.current.waiting = shortcut.sessionId;
          return;
        }
        if (shortcut.type === "invalidLink") {
          setAppError(invalidLinkMessage(shortcut.reason));
          return;
        }
        if (shortcut.type === "inbox") {
          openInbox?.();
          return;
        }
        if (shortcut.type === "browser") {
          openBrowser?.();
          return;
        }
        const session = shortcutSessions[shortcut.index];
        if (!session) return;
        const groupId = parallelGroupIdOf(session.id);
        if (groupId) openParallelGroup(groupId);
        else selectSession(session.id);
      },
    );
    const unsubscribeAbort = window.agentControlDesktop?.onAbortRun(() => {
      if (surfaceRef.current === "terminal") return;
      const session = selectedSessionRef.current;
      if (session) void cancelRun(session.id).catch(() => undefined);
    });
    function abortWithEscape(event: globalThis.KeyboardEvent): void {
      if (surfaceRef.current === "terminal") return;
      if (
        !escapeCancelsRun({
          key: event.key,
          metaKey: event.metaKey,
          ctrlKey: event.ctrlKey,
          altKey: event.altKey,
          shiftKey: event.shiftKey,
          defaultPrevented: event.defaultPrevented,
          textEntry: isTextEntryTarget(event.target),
          surfaceOpen: dismissibleSurfaceOpen || modalDialogOpen(document),
        })
      )
        return;
      event.preventDefault();
      const session = selectedSessionRef.current;
      if (session) void cancelRun(session.id).catch(() => undefined);
    }
    window.addEventListener("keydown", abortWithEscape);
    return () => {
      unsubscribe?.();
      unsubscribeAbort?.();
      window.removeEventListener("keydown", abortWithEscape);
    };
  }, [
    connection.workspace,
    createSession,
    defaultNewSessionInput,
    dismissibleSurfaceOpen,
    openLinkedSession,
    openNewSessionDialog,
    openParallelGroup,
    openInbox,
    openBrowser,
    selectSession,
    selectedSession?.workspace,
    shortcutSessions,
    cancelRun,
  ]);

  useEffect(() => {
    function onApprovalShortcut(event: globalThis.KeyboardEvent): void {
      if (surfaceRef.current === "terminal") return;
      if (dismissibleSurfaceOpen) return;
      const approve = matchesShortcut("approveTool", event);
      if (!approve && !matchesShortcut("rejectTool", event)) return;
      if (textEntryHasText(event.target)) return;
      const pending = pendingApprovals;
      if (pending.length === 0) return;
      const focused =
        pending.find((tool) => tool.id === focusedApprovalId) ?? pending[0]!;
      const options = focused.permissionOptions ?? [];
      const index = approve ? approveChoice(options) : rejectChoice(options);
      const option = index === undefined ? undefined : options[index];
      if (!option) return;
      event.preventDefault();
      resolveToolCall(focused.id, option.optionId);
    }
    window.addEventListener("keydown", onApprovalShortcut);
    return () => window.removeEventListener("keydown", onApprovalShortcut);
  }, [dismissibleSurfaceOpen, pendingApprovals, focusedApprovalId, resolveToolCall, surfaceRef]);

  useEffect(() => {
    function onFindShortcut(event: globalThis.KeyboardEvent): void {
      if (surfaceRef.current === "terminal") return;
      if (!matchesShortcut("findInConversation", event)) return;
      if (!selectedSessionRef.current) return;
      event.preventDefault();
      setFindOpen(true);
    }
    window.addEventListener("keydown", onFindShortcut);
    return () => window.removeEventListener("keydown", onFindShortcut);
  }, [selectedSessionRef, setFindOpen, surfaceRef]);

  useEffect(() => {
    function openGlobalSearch(event: globalThis.KeyboardEvent): void {
      if (!matchesShortcut("openSearch", event) || surfaceRef.current === "terminal")
        return;
      event.preventDefault();
      setSearchOpen(true);
    }
    window.addEventListener("keydown", openGlobalSearch);
    return () => window.removeEventListener("keydown", openGlobalSearch);
  }, [setSearchOpen, surfaceRef]);

  useEffect(() => {
    function onInboxShortcut(event: globalThis.KeyboardEvent): void {
      if (!matchesShortcut("toggleInbox", event) || surfaceRef.current === "terminal")
        return;
      event.preventDefault();
      toggleInbox();
    }
    window.addEventListener("keydown", onInboxShortcut);
    return () => window.removeEventListener("keydown", onInboxShortcut);
  }, [surfaceRef, toggleInbox]);

  useEffect(() => {
    function onSidebarShortcut(event: globalThis.KeyboardEvent): void {
      if (!matchesShortcut("toggleSidebar", event) || event.repeat) return;
      event.preventDefault();
      toggleSidebar({ instant: true });
    }
    window.addEventListener("keydown", onSidebarShortcut);
    return () => window.removeEventListener("keydown", onSidebarShortcut);
  }, [toggleSidebar]);

  useEffect(() => {
    function onShortcutListShortcut(event: globalThis.KeyboardEvent): void {
      if (!matchesShortcut("showShortcuts", event)) return;
      event.preventDefault();
      setShortcutsOpen((open) => !open);
    }
    window.addEventListener("keydown", onShortcutListShortcut);
    return () => window.removeEventListener("keydown", onShortcutListShortcut);
  }, [setShortcutsOpen]);
}
