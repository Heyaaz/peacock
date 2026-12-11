import { useEffect } from "react";
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { AgentSession, BackendConnection, TranscriptItem } from "../backend/types";
import type { NewSessionPrefill, WorkspaceInspection } from "../../shared/settings-ipc";
import type { NewSessionInput } from "./dialogs";
import { approveChoice, rejectChoice } from "./approval-choice";
import { escapeCancelsRun, invalidLinkMessage, isTextEntryTarget, modalDialogOpen } from "./shell-model";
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
  /**
   * What ⌘T creates: the agent Settings → 새 세션 names, or the first installed one. A project
   * that starts new sessions in a worktree has its root, which the worktree is made from.
   */
  defaultNewSessionInput: (workspace: string, worktreeRoot?: string) => Promise<NewSessionInput>;
  cancelRun: (sessionId: string) => Promise<void>;
  openLinkedSession: (sessionId: string, known: readonly AgentSession[]) => void;
  openNewSessionDialog: (prefill?: NewSessionPrefill) => void;
  openParallelGroup: (groupId: string) => void;
  selectSession: (sessionId: string) => void;
  resolveToolCall: (toolId: string, optionId: string, comment?: string) => void;
  toggleInbox: () => void;
  /** Folds the sidebar away or brings it back; `instant` is for the key, which must not animate. */
  toggleSidebar: (options?: { instant?: boolean }) => void;
  /** Opens the inbox without toggling it; absent where nothing can ask for it. */
  openInbox?: () => void;
  /** Opens the in-app browser, for an agent's request for help the person pressed (#242). */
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
  // Dismissible surfaces own Escape while they are up: the key's job there is to
  // close the surface, and cancelling a run behind the dialog the user is reading is
  // never what they asked for. The dialogs only bind Escape on their own fields, so
  // with focus anywhere else in the dialog the key used to reach the abort shortcut.
  // The inbox covers the conversation, so Escape there must close it instead of
  // cancelling a run the user cannot see.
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
          // A broad folder is never started silently; the dialog warns first.
          // The agent comes from Settings → 새 세션, the same default the dialog opens on.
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
          // The gate above names the surfaces the shell owns; modals (the conversation
          // tree, settings, context, search) report themselves only in the DOM.
          surfaceOpen: dismissibleSurfaceOpen || modalDialogOpen(document),
        })
      )
        return;
      event.preventDefault();
      const session = selectedSessionRef.current;
      if (session) void cancelRun(session.id).catch(() => undefined);
    }
    // Bubble phase, not capture: a dialog field, the rename editor and the composer
    // are all nearer the key and each one decides for itself whether Escape means
    // "close me" or "stop the run".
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

  // ⌘↵/⌘⌫ approve or reject the currently focused pending approval. MetaKey-gated
  // so it never fights the composer's own Enter handling, and ignored while a
  // dismissible surface is open for the same reason abortWithEscape is.
  useEffect(() => {
    function onApprovalShortcut(event: globalThis.KeyboardEvent): void {
      if (surfaceRef.current === "terminal") return;
      if (dismissibleSurfaceOpen) return;
      const approve = matchesShortcut("approveTool", event);
      if (!approve && !matchesShortcut("rejectTool", event)) return;
      const pending = pendingApprovals;
      if (pending.length === 0) return;
      const focused =
        pending.find((tool) => tool.id === focusedApprovalId) ?? pending[0]!;
      // The card's own default (이번만 허용), not the first allow listed: that one can be a
      // folder or session grant, and a shortcut must never widen what is allowed.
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

  // ⌘F: find within the open conversation. Distinct from ⌘K (sidebar's cross-session
  // global search, opened by focusing its own input) -- this one does not compete
  // with a browser/OS find because the window never ships its own, and it is
  // deliberately allowed through from inside a text field the same way a native
  // find shortcut is.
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

  // ⌥⌘U, the shortcut Codex gives its activity view. Read from `code` because
  // Option turns the key into a dead key on macOS, so `key` is not "u".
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

  // ⌘B: fold the sidebar away or bring it back. Like ⌘/ it also works over the terminal, which has
  // no use for the chord on a Mac, and it does not repeat while the key is held: a held key would
  // flicker the sidebar open and shut. A key press lands at once; only the button's click eases.
  useEffect(() => {
    function onSidebarShortcut(event: globalThis.KeyboardEvent): void {
      if (!matchesShortcut("toggleSidebar", event) || event.repeat) return;
      event.preventDefault();
      toggleSidebar({ instant: true });
    }
    window.addEventListener("keydown", onSidebarShortcut);
    return () => window.removeEventListener("keydown", onSidebarShortcut);
  }, [toggleSidebar]);

  // ⌘/: the shortcut list. Unlike the rest it also works over the terminal, which has no
  // use for the chord, and over any other dialog, because a list you cannot reach from
  // where you are stuck is not much of a help.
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
