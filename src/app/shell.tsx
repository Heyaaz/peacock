import type { RemoteMachineSummary } from "../../shared/mesh-ipc";
import { PeacockMark, PeacockWordmark } from "./peacock-mark";
import { DEFAULT_SESSION_TITLE } from "../../shared/session-title";
import type {
  GoalOperation,
  HistorySession,
} from "../../shared/agent-contract";
import type {
  AgentCommand,
  AgentConfigOption,
  AgentControlPreferences,
  AgentSession,
  BackendConnection,
  MessageInput,
  QuestionSubmission,
} from "../backend/types";
import { useAgentBackend } from "../backend/use-agent-backend";
import { backendActionSupport } from "../backend/backend-actions";
import {
  cacheTranscript,
  pendingQuestions,
  pendingToolApprovals,
} from "../transcript-utils";
import { getLanguage, t, useLanguage } from "../i18n";
import { Menu, Plus } from "lucide-react";
import { TerminalView } from "./terminal-view";
import { TerminalSessionPane } from "./terminal-session-pane";
import { TerminalChatComposer } from "./terminal-chat-composer";
import { ComposerLimitNote } from "./composer-limit-note";
import { capabilitiesOf, runsInTerminal, type AgentKindId, type MessageDelivery, type SessionAllowance, type SessionCapabilities, type SessionSurface } from "../../shared/agent-contract";
import { AGENT_CATALOG, agentCatalogEntry, sessionAgentKind } from "../../shared/agent-catalog";
import { canHandoffFrom } from "../../shared/provider-handoff";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Composer,
  prefillComposerDraft,
  submitComposerInput,
  type ComposerHandle,
} from "./composer";
import { composerQueue } from "./composer-session";
import {
  GlobalSearchDialog,
  NewSessionDialog,
  ResumeSessionDialog,
  type NewSessionInput,
  type SearchAction,
} from "./dialogs";
import {
  EMPTY_TRANSCRIPT,
  directoryName,
  humanErrorMessage,
  isDeclinedConfirmation,
  sessionTitleText,
} from "./format";
import type { FileViewerSource } from "./file-viewer-pane";
import { initialChoice } from "./agent-choice";
import { DiffPanel, GoalProgressRow, Inspector } from "./inspector";
import { reviewSendResult, type ReviewSendResult } from "./review-model";
import { SideQuestionPanel } from "./side-question-panel";
import { sideQuestionText, type SideExchange } from "./side-questions";
import { useSideChat } from "./use-side-chat";
import { useLiveSubagents } from "./use-live-subagents";
import { useParallelGroups } from "./use-parallel-groups";
import { WorkflowStatusCards } from "./workflow-status";
import { RemoteGate, RemoteStrip, remoteGateNeeded } from "./remote";
import { useRemotePushNavigation } from "../remote/push-navigation";
import {
  DeferredBrowserPane,
  DeferredFileViewerPane,
  DeferredInboxView,
  DeferredParallelView,
  DeferredProjectList,
  DeferredRemoteTerminalPane,
  DeferredRepoView,
  DeferredSettingsDialog,
} from "./deferred-views";
import { PanelLauncher, panelLauncherItems, type PanelLauncherProps } from "./panel-launcher";
import { ResizableSidePanel } from "./resizable-split";
import { useCoveringPanels, waitingCardIds } from "./use-cards-first";
import { BrowserHandoffBanner } from "./browser-handoff";
import { handoffBanner, handoffHoldsBrowser, useBrowserHandoff } from "./use-browser-handoff";
import { createTranscriptNavigation } from "./transcript-navigation";
import { createSessionActions } from "./session-actions";
import { useGjcUpdate, useRemoteStatus } from "./use-host-status";
import { ChatHeader } from "./chat-header";
import { MachineConnectionBanner } from "./machine-connection-banner";
import { useMachineConnection } from "./use-machine-connection";
import { HandoffDialog } from "./handoff-dialog";
import { LoginHintContext } from "./login-hint";
import { OnboardingView } from "./onboarding-view";
import type { OnboardingStep } from "../../shared/onboarding";
import { useComposerCallbacks } from "./use-composer-callbacks";
import { usePreferenceToggles } from "./use-preference-toggles";
import { PhoneSettingsSheet } from "./phone-settings-sheet";
import { readPhoneToolViewMode } from "./phone-settings";
import { useComposerModel } from "./use-composer-model";
import { defaultSessionInput } from "./default-new-session";
import { useCreateSession } from "./use-create-session";
import { useSessionRemoval } from "./use-session-removal";
import { useProjectModel } from "./use-project-model";
import { useSessionGrouping } from "./session-grouping";
import { useDiff, useGitStatus, useGoal, useTurnEnds } from "./use-selected-session";
import { NudgeCard } from "./nudge-card";
import { NotifyPromptCard } from "./notify-prompt-card";
import { useTurnNudges } from "./use-turn-nudges";
import { useTranscriptStore } from "./use-transcript-store";
import { useMessageDelivery } from "./use-message-delivery";
import { useSendMessage } from "./use-send-message";
import { SubagentsPanel, TurnStatusLine } from "./turn-status";
import { focusComposerInput } from "./composer-focus";
import { RepeatedCallChip } from "./repeated-call-chip";
import { detectRepeatedCalls } from "./repeated-calls";
import { nextRepeatedCallGuard, type RepeatedCallGuardState } from "./repeated-call-guard";
import { ContextBar, ContextDialog } from "./context-usage";
import { RuntimeQueue } from "./runtime-queue";
import { SessionTreeDialog } from "./session-tree";
import { useInbox } from "./use-inbox";
import { useShellShortcuts } from "./use-shell-shortcuts";
import { ShortcutsDialog } from "./shortcuts-panel";
import { useSessionSync } from "./use-session-sync";
import { Sidebar } from "./sidebar";
import { appToastPlacement, routeAppMessages, type ToastPlacement } from "./app-notices";
import { AppToasts } from "./app-toasts";
import { SidebarGrip, SidebarReveal, useCompactSidebarLayout } from "./sidebar-chrome";
import { useSidebarToggles } from "./sidebar-focus";
import { sidebarShellClasses, sidebarShellStyle } from "./sidebar-layout";
import { useNoticeLifetime } from "./use-notice-lifetime";
import { useSidebarLayout } from "./use-sidebar-layout";
import type { ParallelDesktopBridge } from "../../shared/parallel-ipc";
import {
  ALL_PROJECTS_ID,
} from "./project-model";
import type { RepoDesktopBridge } from "../../shared/repo-ipc";
import { QuestionBanner } from "./question-card";
import { ApprovalDock } from "./approval-dock";
import { ConversationViewBar } from "./conversation-view-bar";
import { ActiveApprovalContext, ApprovalDecisionContext } from "./use-approval-choice";
import { SessionAllowancesLine } from "./session-allowances";
import {
  ApprovalBanner,
  ConversationFindBar,
  Transcript,
} from "./transcript";
import {
  DEFAULT_MODEL_PRESET,
  DEFAULT_NOTIFICATION_PREFERENCES,
  type ToolViewMode,
} from "../../shared/agent-contract";
import {
  DEFAULT_DESKTOP_INTEGRATION,
} from "../../shared/desktop-integration";
import type { NewSessionPrefill } from "../../shared/settings-ipc";
import type { NewSessionChoice } from "../../shared/agent-contract";
import type { AppUpdateStatus } from "../../shared/app-update";
import { EmptyWorkspaceAgents } from "./empty-workspace-agents";
import {
  conversationViewMode,
  readConversationViewModes,
  storeConversationViewModes,
  withConversationViewMode,
  type ConversationViewModes,
} from "./conversation-view-mode";
import {
  EMPTY_TRANSCRIPT_PAGE_STATE,
  composerTurnLive,
  invalidLinkMessage,
  sessionAgentName,
  syncAppBadge,
  unreadBadgeCount,
} from "./shell-model";
import type {
  CenterView,
  ShellSendMessage,
} from "./shell-model";

export {
  composerTurnLive,
  escapeCancelsRun,
  isTextEntryTarget,
  modalDialogOpen,
  syncAppBadge,
  unreadBadgeCount,
} from "./shell-model";

const NO_SIDE_EXCHANGES: readonly SideExchange[] = [];
const NO_ALLOWANCES: readonly SessionAllowance[] = [];

export default function App() {
  const language = useLanguage();
  const backend = useAgentBackend();
  const remoteStatus = useRemoteStatus(backend);
  // What this backend leaves out (a phone cannot delete a session or fork it), and on a view-only device
  // everything that would change the host: the controls for it are not drawn, rather than drawn to answer
  // "desktop only" or "view only".
  const viewOnlyDevice = remoteStatus?.permission === "view";
  const can = useMemo(() => backendActionSupport(backend, { viewOnly: viewOnlyDevice }), [backend, viewOnlyDevice]);
  const [connection, setConnection] = useState<BackendConnection>({
    state: "connecting",
    backend: "mock",
    label: "GJC runtime",
    detail: "Connecting",
    workspace: "",
  });
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const sendMessageRef = useRef<ShellSendMessage | null>(null);
  const connectionRef = useRef(connection);
  connectionRef.current = connection;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const { messageDeliveryTrackerRef, setMessageDeliveryRevision } =
    useMessageDelivery(backend, sessions, connection);
  const [commands, setCommands] = useState<Record<string, AgentCommand[]>>({});
  const [configOptions, setConfigOptions] = useState<
    Record<string, AgentConfigOption[]>
  >({});
  const [searchQuery, setSearchQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const sidebarLayout = useSidebarLayout();
  const compactLayout = useCompactSidebarLayout();
  const sidebarWidth = sidebarLayout.width ?? (compactLayout ? 236 : undefined);
  const { toggleByClick: toggleSidebarByClick, toggleByKey: toggleSidebar } = useSidebarToggles(
    sidebarLayout.open,
    sidebarLayout.toggle,
  );
  const [revealTarget, setRevealTarget] = useState<{
    sessionId: string;
    itemId: string;
  } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<"general" | "agents" | "advanced">("general");
  // A remote client's own small settings sheet (design M7), opened where the desktop opens Settings.
  const [phoneSettingsOpen, setPhoneSettingsOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [inspectorToolId, setInspectorToolId] = useState<string>();
  const [resumingId, setResumingId] = useState<string | null>(null);
  const [focusedApprovalId, setFocusedApprovalId] = useState<string | undefined>(
    undefined,
  );
  const [findOpen, setFindOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserUrl, setBrowserUrl] = useState("https://www.google.com/");
  // Who drives the in-app browser (#242), followed here because the pane is unmounted whenever it is
  // closed or another view is up, and an agent asks for help whether or not the person is looking.
  const browserBridge = window.agentControlDesktop?.browserPane;
  const {
    handoff: browserHandoff,
    dismissedResult: dismissedHelpResult,
    dismissResult: dismissHelpResult,
  } = useBrowserHandoff(browserBridge);
  const [browserMounted, setBrowserMounted] = useState(false);
  const [filesPane, setFilesPane] = useState<{
    open: boolean;
    machineId?: string;
    machineLabel?: string;
    directory?: string;
    filePath?: string;
    /** A phone's pane: this session's folder, read through the host (design M6). */
    sessionId?: string;
    rootLabel?: string;
  }>({ open: false });
  const [subagentsOpen, setSubagentsOpen] = useState(false);
  // The list of panels (panel-launcher.tsx): in the side slot while no panel is, until one is chosen
  const [launcherOpen, setLauncherOpen] = useState(false);
  // the session whose "컨텍스트" dialog is open (omp's chat)
  const [contextDialogFor, setContextDialogFor] = useState<string | null>(null);
  const loadContextBreakdown = useCallback(
    () =>
      contextDialogFor && backend.getContextBreakdown
        ? backend.getContextBreakdown(contextDialogFor)
        : Promise.resolve(null),
    [backend, contextDialogFor],
  );
  const loadSessionStats = useCallback(
    () =>
      contextDialogFor && backend.getSessionStats
        ? backend.getSessionStats(contextDialogFor)
        : Promise.reject(new Error("no session statistics")),
    [backend, contextDialogFor],
  );
  const closeContextDialog = useCallback(() => setContextDialogFor(null), []);
  // the session whose "대화 트리" is open (omp's chat)
  const [treeDialogFor, setTreeDialogFor] = useState<string | null>(null);
  const loadSessionTree = useCallback(
    () => (treeDialogFor && backend.getSessionTree ? backend.getSessionTree(treeDialogFor) : Promise.resolve([])),
    [backend, treeDialogFor],
  );
  const closeTreeDialog = useCallback(() => setTreeDialogFor(null), []);

  // Each open is its own request: a second prefill while the dialog is up
  // remounts it with the new values instead of being dropped.
  const [newSessionRequest, setNewSessionRequest] = useState<{
    prefill?: NewSessionPrefill;
    /** The agent the request starts on (an empty workspace's agent chip), over the last choice. */
    choice?: NewSessionChoice;
    serial: number;
  } | null>(null);
  // Bumped for every request this window sends into the open session. The transcript
  // reads it as "the reader asked for this" and takes the view to the newest content,
  // which is the one append that may move a view someone had scrolled away from.
  const [sentRequestToken, setSentRequestToken] = useState(0);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [handoffSource, setHandoffSource] = useState<AgentSession | null>(null);
  const [historySessions, setHistorySessions] = useState<HistorySession[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  // What went wrong stays until it is closed; what the app only mentions goes by itself.
  const [appError, setAppError] = useState("");
  const [appNotice, setAppNotice] = useState("");
  const dismissAppError = useCallback(() => setAppError(""), []);
  const dismissAppNotice = useCallback(() => setAppNotice(""), []);
  useNoticeLifetime(appNotice, dismissAppNotice);
  // An error that only says something is not offered here (a remote client asking for what only the
  // desktop does) is shown as an announcement, and goes by itself like one. Its time starts when it
  // is shown: behind an announcement that is still up it waits, or it would run out unseen.
  const shownNotices = routeAppMessages(appError, appNotice);
  useNoticeLifetime(shownNotices.noticeIsError ? appError : "", dismissAppError);
  const exportSessionHtml = useCallback(
    (session: AgentSession) => {
      if (!backend.exportSessionHtml) return;
      void backend.exportSessionHtml(session.id).catch((error: unknown) => setAppError(humanErrorMessage(error)));
    },
    [backend],
  );
  // A session link that arrived before the first session list waits for it, so a
  // link that started the app is not reported missing before the list arrives.
  const sessionLinkRef = useRef<{ listed: boolean; waiting?: string }>({
    listed: false,
  });
  // On a phone the session list is a drawer, not a column: 76px of permanent rail
  // is a fifth of the screen. Wide windows never see this control.
  const [navOpen, setNavOpen] = useState(false);
  // Which project the rail is filtered by: the sentinel for the whole rail, or a
  // canonical project root. It is kept across session picks so the context the user
  // chose survives the trip into a conversation.
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    ALL_PROJECTS_ID,
  );
  // The center area shows one of five things. A session pick always returns to the
  // conversation; the repository screen, the project list, the inbox and a parallel
  // run's comparison are entered on purpose.
  const [centerView, setCenterView] = useState<CenterView>("conversation");
  // Best-of-N groups as the main process holds them, and the one the comparison
  // view shows when the center area is on it.
  const [parallelGroupId, setParallelGroupId] = useState<string | null>(null);
  const [surface, setSurface] = useState<"chat" | "terminal">("chat");
  const [terminalMounted, setTerminalMounted] = useState(false);
  // A terminal agent's chat keeps its own screen choice per session, starting on its terminal.
  const [agentSurfaces, setAgentSurfaces] = useState<Record<string, SessionSurface>>({});
  const [agentTerminalShown, setAgentTerminalShown] = useState<string | null>(null);
  const surfaceRef = useRef(surface);
  // The whole object the store answered with is kept, not only the label the sidebar
  // renders: the reasoning-card preference is a field of it, and a card toggles that
  // one field through the bridge without touching the rest.
  const [conversationViewModes, setConversationViewModes] = useState<ConversationViewModes>(
    readConversationViewModes,
  );
  const [preferences, setPreferences] = useState<AgentControlPreferences>({
    workspace: "",
    workspaceLabel: t("내 작업 공간"),
    modelPreset: DEFAULT_MODEL_PRESET,
    permissionHandling: "prompt",
    agents: {},
    thoughtsExpanded: false,
    // A browser has no host preferences to load: its density is the one it kept itself (M7).
    // The host reads the file first, so its initial frame keeps the older density rather than
    // flashing Reader at an existing install whose saved mode is about to arrive.
    toolViewMode: window.agentControlDesktop?.settings ? "reasoning" : readPhoneToolViewMode(),
    notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES,
    desktopIntegration: DEFAULT_DESKTOP_INTEGRATION,
    language: getLanguage(),
    runningSubmission: "queue",
  });
  const preferencesRef = useRef(preferences);
  // A release the footer can install, read at launch and every ten minutes after.
  const [appUpdate, setAppUpdate] = useState<AppUpdateStatus | null>(null);
  const [installingAppUpdate, setInstallingAppUpdate] = useState(false);
  // The card toggle is a stable callback so the memo'd transcript rows keep their
  // identity, which means it reads the current value through this ref rather than
  // closing over the render that created it.
  useEffect(() => {
    preferencesRef.current = preferences;
  }, [preferences]);
  const pendingSessions = useRef(new Map<string, Promise<AgentSession>>());
  const selectedIdRef = useRef<string | null>(null);
  // Rows the user removed while the backend still works on it; a list refresh
  // in that window must not bring them back.
  const removingSessionIdsRef = useRef(new Set<string>());
  const navigationGenerationRef = useRef(0);
  const revealRequestGenerationRef = useRef(0);

  const {
    transcripts,
    setTranscripts,
    transcriptsRef,
    transcriptPageStates,
    transcriptPageStatesRef,
    requestSummariesBySession,
    requestSummariesRef,
    initialPageReadsRef,
    transcriptPageGenerationsRef,
    transcriptPageInFlightRef,
    transcriptEventVersionsRef,
    transcriptRevisionsRef,
    transcriptItemVersionsRef,
    pendingTranscriptScopesRef,
    updateTranscriptPageState,
    noteTranscriptEvent,
    tracksTranscriptSession,
    updateRequestSummaries,
    readTranscriptPage,
    refreshTranscriptPage,
    mergeLiveTranscriptItems,
  } = useTranscriptStore(backend);


  const settingsBridge = window.agentControlDesktop?.settings;
  const remoteBridge = backend.remoteAccess;

  const onboardingBridge = window.agentControlDesktop?.onboarding;
  const [onboardingStep, setOnboardingStep] = useState<OnboardingStep | null>(null);
  // A Mac that has never run GJC opens on first-run setup. Past that, until every
  // required tool has been seen working once, the window opens on the environment
  // check so a fresh install shows what is missing before a session fails on it. A
  // host without either channel (an older main, a smoke) just skips it.
  useEffect(() => {
    let active = true;
    void (async () => {
      const step = await onboardingBridge?.pendingStep().catch(() => null);
      if (!active) return;
      if (step) {
        setOnboardingStep(step);
        return;
      }
      const due = await settingsBridge?.environmentCheckDue().catch(() => false);
      if (!active || !due) return;
      setSettingsTab("advanced");
      setSettingsOpen(true);
    })();
    return () => {
      active = false;
    };
  }, [onboardingBridge, settingsBridge]);

  // The sign-in flow outside first-run setup: from settings, `/login`, the sidebar
  // and a failed turn. Setup opening itself takes precedence over it.
  const [loginOpen, setLoginOpen] = useState(false);
  const [needsSignIn, setNeedsSignIn] = useState(false);
  const refreshNeedsSignIn = useCallback(() => {
    void onboardingBridge?.needsSignIn().then(setNeedsSignIn, () => undefined);
  }, [onboardingBridge]);
  useEffect(refreshNeedsSignIn, [refreshNeedsSignIn, connection.state]);
  const openLogin = useCallback(() => {
    setSettingsOpen(false);
    setSettingsTab("agents");
    setLoginOpen(true);
  }, [setLoginOpen]);
  const loginHint = useMemo(
    () => ({ needsSignIn, openLogin: onboardingBridge ? openLogin : undefined }),
    [needsSignIn, onboardingBridge, openLogin],
  );

  const { updateStatus, updateBusy, updateError, checkForUpdate, installUpdate } =
    useGjcUpdate(settingsBridge, connection.state, setSettingsOpen);

  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const [reconnecting, setReconnecting] = useState(false);
  const reconnect = useCallback(async (): Promise<void> => {
    setReconnecting(true);
    try {
      setConnection(await backend.reconnect());
    } catch (error) {
      setAppError(humanErrorMessage(error));
    } finally {
      setReconnecting(false);
    }
  }, [backend]);
  // A runtime that is not attached has no sessions, no transcripts, and no controls
  // that can do anything. Rendering the ordinary shell over that state showed an empty
  // but otherwise normal-looking window, so the failure is given the workspace instead.
  const runtimeUnavailable =
    connection.state === "disconnected" || connection.state === "error";

  useEffect(() => {
    const settingsBridge = window.agentControlDesktop?.settings;
    if (!settingsBridge) return;
    let active = true;
    void settingsBridge.getPreferences().then((loaded) => {
      if (active) setPreferences(loaded);
    });
    return () => {
      active = false;
    };
  }, []);

  // The background check in the main process records the status; the footer reads
  // it without asking GitHub again. Ten minutes keeps a long session current.
  useEffect(() => {
    const bridge = window.agentControlDesktop?.settings;
    if (typeof bridge?.getAppUpdateStatus !== "function") return;
    let active = true;
    const read = (): void => {
      void bridge.getAppUpdateStatus().then(
        (status) => {
          if (active) setAppUpdate(status);
        },
        () => undefined,
      );
    };
    const onVisibility = (): void => {
      if (!document.hidden) read();
    };
    read();
    const timer = window.setInterval(() => {
      if (!document.hidden) read();
    }, 10 * 60_000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      active = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  const installAppUpdate = useCallback((): void => {
    const bridge = window.agentControlDesktop?.settings;
    if (typeof bridge?.installAppUpdate !== "function" || installingAppUpdate) return;
    setInstallingAppUpdate(true);
    void bridge.installAppUpdate().catch((error: unknown) => {
      setInstallingAppUpdate(false);
      setAppError(humanErrorMessage(error));
    });
  }, [installingAppUpdate]);

  /**
   * Everything the shell holds for a session that is gone: its row, its cached
   * transcript, and a selection still pointing at it.
   *
   * The backend's `session.deleted` event and the optimistic delete the user
   * confirms both go through here, so the row leaves the sidebar the same way
   * whichever one arrives first -- and the event that follows an optimistic delete
   * finds nothing left to move.
   */
  const forgetSession = useCallback((sessionId: string): void => {
    setSessions((current) => {
      const remaining = current.filter((session) => session.id !== sessionId);
      setSelectedId((selected) =>
        selected === sessionId ? (remaining[0]?.id ?? null) : selected,
      );
      return remaining;
    });
    setTranscripts((current) => {
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
    transcriptRevisionsRef.current.delete(sessionId);
  }, []);

  const selectSession = useCallback((sessionId: string): void => {
    navigationGenerationRef.current += 1;
    setSelectedId(sessionId);
    setNavOpen(false);
    // A find query scoped to the previous conversation's content has nothing to
    // do with the one just opened.
    setFindOpen(false);
    // Picking a session always returns to its conversation, and the project filter
    // is left exactly as the user set it: the point of the project selector is
    // that the context outlives any one session.
    setCenterView("conversation");
    setTranscripts((current) =>
      current[sessionId]
        ? cacheTranscript(current, sessionId, current[sessionId])
        : current,
    );
  }, []);

  const openLinkedSession = useCallback(
    (sessionId: string, known: readonly AgentSession[]): void => {
      if (known.some((session) => session.id === sessionId))
        selectSession(sessionId);
      else setAppError(invalidLinkMessage({ kind: "session" }));
    },
    [selectSession],
  );

  const openBrowserUrl = useCallback((url: string): void => {
    setFilesPane((current) => ({ ...current, open: false }));
    setBrowserUrl(url);
    setBrowserOpen(true);
  }, []);

  // the banner's "열기" and the help notification: the browser beside the conversation it was left in
  const openBrowserForHandoff = useCallback((): void => {
    setFilesPane((current) => ({ ...current, open: false }));
    setCenterView("conversation");
    setBrowserOpen(true);
  }, []);

  const openRemoteSession = useCallback(
    (sessionId: string): void => {
      setSettingsOpen(false);
      void backend
        .listSessions()
        .then((list) => {
          setSessions(list);
          selectSession(sessionId);
        })
        .catch(() => selectSession(sessionId));
    },
    [backend, selectSession],
  );
  // A tapped phone notification opens its session (#305), reading the list again first.
  useRemotePushNavigation(remoteBridge ? openRemoteSession : undefined);

  const openRemoteFiles = useCallback((machineId: string, machineName: string): void => {
    setSettingsOpen(false);
    setBrowserOpen(false);
    setFilesPane({ open: true, machineId, machineLabel: machineName });
  }, []);

  const openFilePathInViewer = useCallback(
    (filePath: string, directory?: string, machineId?: string, machineLabel?: string): void => {
      setBrowserOpen(false);
      setFilesPane((current) => ({
        ...current,
        open: true,
        ...(directory ? { directory } : {}),
        ...(machineId ? { machineId } : { machineId: undefined }),
        ...(machineLabel ? { machineLabel } : { machineLabel: undefined }),
        filePath,
      }));
    },
    [],
  );

  const meshBridge = window.agentControlDesktop?.mesh ?? null;
  const [meshMachines, setMeshMachines] = useState<RemoteMachineSummary[]>([]);
  const refreshMeshMachines = useCallback((): void => {
    if (!meshBridge) return;
    void meshBridge
      .getState()
      .then((state) => setMeshMachines(state.machines))
      .catch(() => undefined);
  }, [meshBridge]);
  useEffect(() => {
    if (!meshBridge) return;
    refreshMeshMachines();
    const onFocus = (): void => refreshMeshMachines();
    window.addEventListener("focus", onFocus);
    const timer = window.setInterval(() => {
      if (document.hidden) return;
      refreshMeshMachines();
    }, 15_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.clearInterval(timer);
    };
  }, [meshBridge, refreshMeshMachines]);
  useEffect(() => {
    if (!settingsOpen) refreshMeshMachines();
  }, [settingsOpen, refreshMeshMachines]);

  const handleOpenRemoteTerminal = useCallback(
    (machineId: string, terminalAddress?: string): void => {
      if (!meshBridge) return;
      void meshBridge
        .openRemoteTerminal({
          machineId,
          ...(terminalAddress ? { terminalAddress } : {}),
        })
        .then(({ sessionId }) => {
          refreshMeshMachines();
          openRemoteSession(sessionId);
        })
        .catch((error: unknown) => setAppError(humanErrorMessage(error)));
    },
    [meshBridge, openRemoteSession, refreshMeshMachines],
  );

  const handleListRemoteTerminals = useCallback(
    async (machineId: string) => {
      if (!meshBridge) return [];
      const list = await meshBridge.listTerminals(machineId);
      refreshMeshMachines();
      return list;
    },
    [meshBridge, refreshMeshMachines],
  );

  const handleConnectMachine = useCallback(
    (machineId: string): void => {
      if (!meshBridge) return;
      void meshBridge
        .connectMachine(machineId)
        .then((state) => setMeshMachines(state.machines))
        .catch((error: unknown) => setAppError(humanErrorMessage(error)));
    },
    [meshBridge],
  );

  const handleDisconnectMachine = useCallback(
    (machineId: string): void => {
      if (!meshBridge) return;
      void meshBridge
        .disconnectMachine(machineId)
        .then((state) => setMeshMachines(state.machines))
        .catch((error: unknown) => setAppError(humanErrorMessage(error)));
    },
    [meshBridge],
  );

  const [turnCompletion, setTurnCompletion] = useState<{ sessionId: string }>();
  // A long turn that ends well is one of the moments a one-time nudge may follow, on any session.
  const noteTurnNudge = useTurnNudges(sessions);
  const onTurnCompleted = useCallback((sessionId: string) => {
    noteTurnNudge(sessionId);
    // Only the session on screen can show a suggestion, so a background session
    // finishing never costs a model call.
    if (sessionId === selectedIdRef.current) setTurnCompletion({ sessionId });
  }, [noteTurnNudge]);
  const suggestNextInput = useMemo(
    () => (backend.suggestNextInput ? (sessionId: string) => backend.suggestNextInput!(sessionId) : undefined),
    [backend],
  );

  useSessionSync({
    onTurnCompleted,
    backend,
    sessionsRef,
    selectedIdRef,
    sendMessageRef,
    messageDeliveryTrackerRef,
    removingSessionIdsRef,
    sessionLinkRef,
    setConnection,
    setSessions,
    setSelectedId,
    setTranscripts,
    setCommands,
    setConfigOptions,
    setMessageDeliveryRevision,
    setAppError,
    forgetSession,
    openLinkedSession,
    transcriptsRef,
    transcriptPageStatesRef,
    transcriptRevisionsRef,
    transcriptEventVersionsRef,
    tracksTranscriptSession,
    noteTranscriptEvent,
    updateRequestSummaries,
    mergeLiveTranscriptItems,
    refreshTranscriptPage,
  });

  const selectedSession =
    sessions.find((session) => session.id === selectedId) ?? null;
  const conversationSessionId = selectedSession?.id;
  const conversationToolViewMode = conversationSessionId
    ? conversationViewMode(conversationViewModes, conversationSessionId, preferences.toolViewMode)
    : preferences.toolViewMode;
  const changeConversationToolViewMode = useCallback(
    (mode: ToolViewMode) => {
      if (!conversationSessionId) return;
      setConversationViewModes((current) => {
        const next = withConversationViewMode(current, conversationSessionId, mode);
        storeConversationViewModes(next);
        return next;
      });
    },
    [conversationSessionId],
  );
  // A session or the files panel that belongs to a remote machine waits on that machine; the
  // connection line says so once, and the panel keeps its own errors to itself meanwhile.
  const machineConnection = useMachineConnection(window.agentControlDesktop?.mesh, [
    centerView === "conversation" ? selectedSession?.machineId : undefined,
    filesPane.open ? filesPane.machineId : undefined,
  ]);
  const connectionNotice = machineConnection.notice;
  // A terminal session has no conversation, so nothing below that reads one
  // from GJC runs for it; `chatId` is the selection those reads follow. A terminal
  // agent whose transcript is read (Claude Code, omp) has a chat screen beside its
  // terminal: its conversation is read, but GJC's own reads (goal, subagents, git,
  // commands) are not, so `selectedSessionId` leaves it out.
  const terminalRuntime = selectedSession ? runsInTerminal(selectedSession) : false;
  // a phone reaches no terminal: there an agent whose transcript Gajae reads shows as its chat,
  // even one (Claude Code) whose window offers only the terminal
  const agentTerminalReachable = backend.terminalSessions === true;
  const agentChat =
    terminalRuntime &&
    selectedSession &&
    (selectedSession.surfaces?.includes("chat") ||
      (!agentTerminalReachable &&
        selectedSession.agentKind !== undefined &&
        selectedSession.agentKind !== "shell" &&
        agentCatalogEntry(selectedSession.agentKind).transcript))
      ? selectedSession
      : null;
  const terminalSession = terminalRuntime && !agentChat ? selectedSession : null;
  const chatId = terminalSession ? null : selectedId;
  // an omp or Antigravity chat is a conversation like GJC's, with its agent's own features:
  // GJC's reads (goal, subagents, git) follow what the session says it offers
  const rpcChat =
    selectedSession?.runtime === "omp-rpc" || selectedSession?.runtime === "antigravity-acp"
      ? selectedSession
      : null;
  const ompChat = selectedSession?.runtime === "omp-rpc" ? selectedSession : null;
  // GJC down takes over the window only where GJC is needed: with nothing selected, or on a
  // GJC session. Another agent's session stays open, its runtime is not GJC's.
  const gjcOffline = runtimeUnavailable && (!selectedSession || selectedSession.runtime === "gjc");
  const selectedCapabilities = selectedSession ? capabilitiesOf(selectedSession) : null;
  const selectedSessionId = terminalRuntime || !selectedCapabilities?.goal ? undefined : selectedSession?.id;
  // a terminal session offers the folder's git panel as its catalog entry says, like any other
  const gitSessionId = !selectedCapabilities?.git ? undefined : selectedSession?.id;
  const agentEntry = agentChat ? agentCatalogEntry(agentChat.agentKind ?? "claude") : null;
  const agentSurface =
    agentChat && agentEntry
      ? agentTerminalReachable
        ? (agentSurfaces[agentChat.id] ?? agentEntry.defaultSurface)
        : "chat"
      : null;
  // an RPC chat has no terminal of its own here: it always shows its conversation
  const viewSurface = agentSurface ?? (rpcChat ? "chat" : surface);
  const setViewSurface = useCallback(
    (next: SessionSurface): void => {
      if (!agentChat) {
        setSurface(next);
        return;
      }
      // the agent's terminal stays attached once shown, so switching back to it is instant
      if (agentSurface === "terminal") setAgentTerminalShown(agentChat.id);
      setAgentSurfaces((current) => ({ ...current, [agentChat.id]: next }));
    },
    [agentChat, agentSurface],
  );
  const selectedSessionStatus = selectedSession?.status;
  const selectedSessionRef = useRef(selectedSession);
  selectedSessionRef.current = selectedSession;
  selectedIdRef.current = selectedId;
  // Shortcuts that would steal keys from a terminal check this.
  const shownSurface = terminalSession ? "terminal" : viewSurface;
  useEffect(() => {
    surfaceRef.current = shownSurface;
  }, [shownSurface]);
  const cachedSelectedTranscript = chatId ? transcripts[chatId] : undefined;

  useEffect(() => {
    const ids = Object.keys(transcripts);
    if (chatId && !ids.includes(chatId)) ids.push(chatId);
    backend.watchTranscripts?.(ids);
  }, [backend, transcripts, chatId]);

  useEffect(() => {
    const selectedId = chatId;
    if (!selectedId || cachedSelectedTranscript) return;
    let active = true;
    updateTranscriptPageState(selectedId, (current) => ({
      ...current,
      loadingPage: true,
      pageError: "",
      scope: { kind: "latest" },
    }));
    let read = initialPageReadsRef.current.get(selectedId);
    if (!read) {
      read = readTranscriptPage(selectedId, undefined, "replace", { kind: "latest" });
      initialPageReadsRef.current.set(selectedId, read);
      const pending = read;
      const release = (): void => {
        if (initialPageReadsRef.current.get(selectedId) === pending)
          initialPageReadsRef.current.delete(selectedId);
      };
      void read.then(release, release);
    }
    void read
      .then((page) => {
        if (active && page)
          void backend.refreshSessionContext?.(selectedId).catch(() => undefined);
      })
      .catch((error) => {
        if (!active) return;
        updateTranscriptPageState(selectedId, (current) => ({
          ...current,
          loadingPage: false,
          pageError: humanErrorMessage(error),
        }));
      });
    return () => {
      active = false;
    };
  }, [backend, chatId, cachedSelectedTranscript]);

  const { goal, setGoal, goalRescheduleRef, goalBusySessionId, setGoalBusySessionId } = useGoal(
    backend,
    selectedIdRef,
    selectedSessionId,
    selectedSessionStatus,
  );

  const liveSubagents = useLiveSubagents(backend, selectedSessionId, inspectorOpen);
  // an omp chat lists its subagents in a panel of its own (P6)
  const ompSubagents = useLiveSubagents(backend, ompChat?.id, subagentsOpen);

  const { toggleInbox, openInbox, inboxCount } = useInbox(
    backend,
    chatId,
    centerView,
    selectedSession,
    sessions,
    setNavOpen,
    setCenterView,
  );

  // The main process cannot infer which session a focused window is showing from
  // focus alone. Naming it lets notifications skip the turn being watched instead
  // of pinging the user about their own screen.
  useEffect(() => {
    const bridge = window.agentControlDesktop?.settings;
    if (!bridge) return;
    void bridge.setViewedSession(chatId).catch(() => undefined);
  }, [chatId]);

  useEffect(
    () => () => {
      void window.agentControlDesktop?.settings
        .setViewedSession(null)
        .catch(() => undefined);
    },
    [],
  );

  const unreadCount = unreadBadgeCount(sessions);
  useEffect(() => {
    syncAppBadge(unreadCount);
  }, [unreadCount]);

  // The folder is read when a session is selected, when one of its turns ends and when the window
  // gets focus back: a terminal agent's status changes far too often to read it on each change.
  const turnEnds = useTurnEnds(selectedSession?.id, selectedSessionStatus);
  const selectedGit = useGitStatus(backend, gitSessionId, turnEnds);

  // a terminal session's changed files open beside its terminal, and follow its turns
  const diffTargetId = terminalSession ? (selectedCapabilities?.git ? terminalSession.id : null) : chatId;
  const { diff, diffLoading, refreshDiff, followedReads, diffScope, setDiffScope } = useDiff(
    backend,
    diffOpen,
    diffTargetId,
    selectedIdRef,
    selectedSession?.workspace,
    terminalSession ? turnEnds : undefined,
    turnEnds,
  );



  async function operateGoal(operation: GoalOperation): Promise<void> {
    const sessionId = selectedId;
    if (!sessionId || goalBusySessionId === sessionId) return;
    setGoalBusySessionId(sessionId);
    try {
      const snapshot = await backend.operateGoal(sessionId, operation);
      if (selectedIdRef.current === sessionId) {
        setGoal(snapshot);
        goalRescheduleRef.current(snapshot);
      }
    } catch (error) {
      if (selectedIdRef.current === sessionId)
        setAppError(humanErrorMessage(error));
    } finally {
      setGoalBusySessionId((current) =>
        current === sessionId ? null : current,
      );
    }
  }

  const [endingWorkflow, setEndingWorkflow] = useState<{
    sessionId: string;
    skill: string;
  } | null>(null);
  async function endWorkflow(skill: string): Promise<void> {
    const sessionId = selectedId;
    if (!sessionId || endingWorkflow) return;
    setEndingWorkflow({ sessionId, skill });
    try {
      const snapshot = await backend.endWorkflow(sessionId, skill);
      if (selectedIdRef.current === sessionId) {
        setGoal(snapshot);
        goalRescheduleRef.current(snapshot);
      }
    } catch (error) {
      if (selectedIdRef.current === sessionId && !isDeclinedConfirmation(error))
        setAppError(humanErrorMessage(error));
    } finally {
      setEndingWorkflow(null);
    }
  }

  // The preload object is frozen, so this is one reference for the process's life.
  const repoBridge: RepoDesktopBridge | null =
    window.agentControlDesktop?.repo ?? null;
  const parallelBridge: ParallelDesktopBridge | null =
    window.agentControlDesktop?.parallel ?? null;
  const parallelGroups = useParallelGroups(parallelBridge);
  const sessionGrouping = useSessionGrouping();
  const {
    projectGroups,
    activeProjectId,
    activeProject,
    filteredSessions,
    shortcutSessions,
    projectOf,
  } = useProjectModel(
    sessions,
    parallelGroups,
    repoBridge,
    selectedProjectId,
    sessionGrouping.grouping,
    sessionGrouping.collapsedProjects,
  );

  // Nothing is hidden any more: a request the composer is still holding was never
  // sent, so it cannot appear here, and anything that did reach GJC is an ordinary
  // user message.
  const selectedTranscript = selectedId
    ? (transcripts[selectedId] ?? EMPTY_TRANSCRIPT)
    : EMPTY_TRANSCRIPT;
  const selectedDeliveryAttempts = selectedId
    ? messageDeliveryTrackerRef.current!.snapshot(selectedId)
    : [];
  // Queue state changes when the turn starts or ends, not on every streamed
  // chunk. Keying this on transcript length re-listed the queue over the shared
  // GJC connection for each chunk, which is what made sending feel slow.
  // A permission the agent already withdrew is gone by the time a slow click
  // arrives, and the backend rejects for it. Dropping that rejection left the
  // dialog looking answered while nothing had been sent, so it surfaces like
  // every other action failure.
  const resolveToolCall = useCallback(
    (toolId: string, optionId: string, comment?: string, rule?: { prefix: string }) => {
      backend
        .resolveToolCall(toolId, { optionId, ...(comment ? { comment } : {}), ...(rule ? { rule } : {}) })
        .catch((error: unknown) => {
          setAppError(humanErrorMessage(error));
        });
    },
    [backend],
  );
  const answerQuestion = useCallback(
    (gateId: string, submission: QuestionSubmission, idempotencyKey: string) => {
      if (!selectedId) return;
      backend
        .answerQuestion(selectedId, gateId, submission, idempotencyKey)
        .catch((error: unknown) => {
          setAppError(humanErrorMessage(error));
        });
    },
    [backend, selectedId],
  );
  const pendingApprovals = useMemo(
    () => pendingToolApprovals(selectedTranscript),
    [selectedTranscript],
  );
  // The waiting approval the number keys reach while focus is on no card: the one the banner
  // above the composer points at, which is the one ⌘↵ answers.
  const activeApprovalId =
    viewSurface === "chat"
      ? (pendingApprovals.find((tool) => tool.id === focusedApprovalId) ?? pendingApprovals[0])?.id
      : undefined;
  const pendingQuestionCards = useMemo(
    () => pendingQuestions(selectedTranscript),
    [selectedTranscript],
  );
  // The call an agent keeps repeating with the same result, offered as a chip beside the turn status.
  const repeatedCall = useMemo(() => detectRepeatedCalls(selectedTranscript), [selectedTranscript]);
  // One automatic nudge per run, then a stop and a summary request if it continues.
  const repeatedCallGuards = useRef(new Map<string, RepeatedCallGuardState>());
  const composerWrapRef = useRef<HTMLDivElement>(null);
  // the composer's own handle: what the chip beside the turn status asks of it
  const composerHandleRef = useRef<ComposerHandle>(null);

  // on a narrow window the browser or inspector is laid over the conversation and would hide a
  // card waiting on the person: it closes once when a card arrives (use-cards-first.ts)
  const waitingCards = useMemo(
    () => waitingCardIds(pendingApprovals, pendingQuestionCards),
    [pendingApprovals, pendingQuestionCards],
  );
  const { onBrowserCovers, onInspectorCovers, onLauncherCovers } = useCoveringPanels({
    sessionId: chatId ?? undefined,
    waiting: waitingCards,
    closeBrowser: () => setBrowserOpen(false),
    closeInspector: () => setInspectorOpen(false),
    closeLauncher: () => setLauncherOpen(false),
    // the agent waits on the person in the browser, or the person drives it: a card does not close it
    browserHeld: handoffHoldsBrowser(browserHandoff),
  });
  const readArtifact = useCallback(
    (artifactId: string) => {
      if (!selectedId)
        return Promise.reject(new Error(t("선택된 세션이 없습니다.")));
      return backend.readArtifact(
        selectedId,
        artifactId.replace(/^artifact:\/\//u, ""),
      );
    },
    [backend, selectedId],
  );
  const completeReveal = useCallback((itemId: string) => {
    setRevealTarget((current) => (current?.itemId === itemId ? null : current));
  }, []);
  const selectedTranscriptPageState = selectedId
    ? transcriptPageStates[selectedId] ?? EMPTY_TRANSCRIPT_PAGE_STATE
    : EMPTY_TRANSCRIPT_PAGE_STATE;
  const {
    loadEarlierTranscript,
    returnTranscriptToLatest,
    revealTranscriptItem,
    retrySelectedTranscriptPage,
  } = createTranscriptNavigation({
    backend,
    selectedIdRef,
    transcriptsRef,
    transcriptPageStatesRef,
    revealRequestGenerationRef,
    setRevealTarget,
    setSentRequestToken,
    setAppError,
    setAppNotice,
    updateTranscriptPageState,
    readTranscriptPage,
  });
  const {
    selectedCommands,
    commandsLoad,
    onCommandPaletteOpen,
    composerConfigOptions,
  } = useComposerModel(
    backend,
    commands,
    configOptions,
    terminalRuntime ? null : chatId,
    terminalRuntime ? null : selectedSession,
    connection,
    language,
    !rpcChat,
  );
  const recentWorkspaces = useMemo(
    () => [
      ...new Set(sessions.map((session) => session.workspace).filter(Boolean)),
    ],
    [sessions],
  );

  const newSessionRequestRef = useRef(newSessionRequest);
  newSessionRequestRef.current = newSessionRequest;

  const openNewSessionDialog = useCallback(
    (prefill?: NewSessionPrefill, choice?: NewSessionChoice): void => {
      // A second request remounts the dialog, which never runs its own cancel;
      // the first request's screenshots are given back here instead.
      const abandoned = (newSessionRequestRef.current?.prefill?.images ?? []).flatMap(
        (image) => (image.token ? [image.token] : []),
      );
      if (abandoned.length > 0)
        void window.agentControlDesktop?.settings
          ?.discardAttachments(abandoned)
          .catch(() => undefined);
      setNewSessionRequest((current) => ({
        prefill,
        ...(choice ? { choice } : {}),
        serial: (current?.serial ?? 0) + 1,
      }));
    },
    [],
  );

  // ⌘T creates at once, so it reads the same default the dialog's first screen shows:
  // the agent remembered in Settings → 새 세션, or the first installed one.
  const defaultNewSessionInput = useCallback(
    async (workspace: string, worktreeRoot?: string): Promise<NewSessionInput> => {
      const remembered = preferencesRef.current.newSession;
      const listAgents = window.agentControlDesktop?.terminal?.listAgents;
      let choice: NewSessionChoice = { agentKind: "gjc", surface: "chat" };
      if (backend.terminalSessions && typeof listAgents === "function") {
        try {
          choice = initialChoice(await listAgents(), remembered);
        } catch {
          // detection failed: GJC is the one agent a session needs no other program for
        }
      }
      const launch = choice.agentKind === "gjc" ? undefined : preferencesRef.current.agents?.[choice.agentKind]?.launch;
      return defaultSessionInput({
        choice,
        workspace,
        ...(launch ? { launch } : {}),
        ...(worktreeRoot ? { worktreeRoot } : {}),
      });
    },
    [backend],
  );

  // a phone starts sessions only in the folders the host lists (design M5)
  const listSessionRoots = useMemo(
    () => (backend.listSessionRoots ? () => backend.listSessionRoots!() : undefined),
    [backend],
  );

  // Files and search (design M6): a phone reads a local session's folder, its `@` names and the
  // conversation search through the host, which checks each path and keeps hidden sessions out.
  const globalSearch = useMemo(
    () =>
      backend.searchTranscripts && backend.searchSessions
        ? {
            searchTranscripts: (query: string, limit?: number) => backend.searchTranscripts!(query, limit),
            searchSessions: (query: string, limit?: number) => backend.searchSessions!(query, limit),
          }
        : undefined,
    [backend],
  );
  const listMentionFiles = useMemo(
    () => (backend.listMentionFiles ? (sessionId: string) => backend.listMentionFiles!(sessionId) : undefined),
    [backend],
  );
  const sessionFileSource = useMemo<FileViewerSource | undefined>(() => {
    const sessionId = filesPane.sessionId;
    if (!sessionId || !backend.listSessionFiles || !backend.readSessionFile) return undefined;
    return {
      rootLabel: filesPane.rootLabel ?? "",
      listFiles: (directory) => backend.listSessionFiles!(sessionId, directory),
      readFile: (filePath) => backend.readSessionFile!(sessionId, filePath),
    };
  }, [backend, filesPane.sessionId, filesPane.rootLabel]);

  const openParallelGroup = useCallback((groupId: string): void => {
    setParallelGroupId(groupId);
    setNavOpen(false);
    setCenterView("parallel");
  }, []);

  const createSession = useCreateSession(
    backend,
    pendingSessions,
    setAppError,
    setNewSessionRequest,
    setSessions,
    setSelectedId,
    setTranscripts,
    // a terminal agent opens on the screen its dialog chose, and that choice comes first next time
    (session, choice) => {
      setAgentSurfaces((current) => ({ ...current, [session.id]: choice.surface }));
    },
    (choice) => {
      setPreferences((current) => ({ ...current, newSession: choice }));
      void window.agentControlDesktop?.settings?.setNewSession(choice).catch(() => undefined);
    },
  );

  const resolveSessionId = useCallback(async (sessionId: string): Promise<string> => {
    return (await pendingSessions.current.get(sessionId))?.id ?? sessionId;
  }, []);

  const cancelRun = useCallback(
    async (sessionId: string): Promise<void> => {
      try {
        await backend.cancelRun(await resolveSessionId(sessionId));
      } catch (error) {
        setAppError(humanErrorMessage(error));
        throw error;
      }
    },
    [backend, resolveSessionId],
  );

  // A terminal agent's message goes straight to its terminal; its row appears once the agent
  // writes it to its transcript (design §5.5), so nothing is echoed or queued here.
  const sendAgentMessage = useCallback(
    async (sessionId: string, text: string): Promise<MessageDelivery> => {
      const delivery = await backend.sendMessage(sessionId, { text, images: [], files: [] });
      if (selectedIdRef.current === sessionId) setSentRequestToken((token) => token + 1);
      return delivery;
    },
    [backend],
  );

  useShellShortcuts({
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
    ...(browserBridge ? { openBrowser: openBrowserForHandoff } : {}),
    setAppError,
    setSearchOpen,
    setFindOpen,
    setShortcutsOpen,
  });

  const { sendMessage, retryMessageDelivery, retryLastRequest } = useSendMessage({
    backend,
    sessionsRef,
    connectionRef,
    commands,
    pendingSessions,
    selectedIdRef,
    revealRequestGenerationRef,
    messageDeliveryTrackerRef,
    sendMessageRef,
    resolveSessionId,
    setRevealTarget,
    setSentRequestToken,
    setMessageDeliveryRevision,
    setTranscripts,
    setAppError,
    transcriptsRef,
    transcriptPageStatesRef,
    requestSummariesRef,
    pendingTranscriptScopesRef,
    transcriptPageGenerationsRef,
    transcriptPageInFlightRef,
    transcriptItemVersionsRef,
    updateTranscriptPageState,
    readTranscriptPage,
  });

  const controlSelectedRetry = useCallback(
    (action: "now" | "abort"): void => {
      if (!chatId) return;
      void backend.controlRetry?.(chatId, action).catch((error: unknown) =>
        setAppError(humanErrorMessage(error)),
      );
    },
    [backend, chatId],
  );

  const {
    setSessionConfig,
    cycleThinking,
    compactSession,
    flushQueuedNow,
    renameSession,
    openResumePicker,
    resumeSession,
  } = createSessionActions({
    backend,
    configOptions,
    resolveSessionId,
    setAppError,
    setAppNotice,
    setConfigOptions,
    setSessions,
    setResumeOpen,
    setHistoryLoading,
    setHistoryError,
    setHistorySessions,
    setResumingId,
  });

  async function openHistorySession(sessionId: string): Promise<void> {
    const navigationGeneration = ++navigationGenerationRef.current;
    setResumingId(sessionId);
    setHistoryError("");
    setAppError("");
    // The picker's job ends once a session is chosen. Keeping it open over the
    // session it just opened hid the result, and the row exists either way --
    // openHistorySession creates it before attaching -- so a refused attach is
    // reported against the visible session rather than inside the dialog.
    setResumeOpen(false);
    setSelectedId(sessionId);
    try {
      const opened = await backend.openHistorySession(sessionId);
      setSessions((current) => [
        opened,
        ...current.filter((item) => item.id !== opened.id),
      ]);
      if (navigationGenerationRef.current === navigationGeneration)
        setSelectedId(opened.id);
    } catch (error) {
      setAppError(error instanceof Error ? error.message : String(error));
    } finally {
      setResumingId(null);
    }
  }

  /** Forks a session, at one of omp's entries when `entryId` is given; `rethrow` lets a dialog show the failure. */
  async function forkSession(session: AgentSession, entryId?: string, rethrow = false): Promise<void> {
    const navigationGeneration = navigationGenerationRef.current;
    try {
      const fork = await backend.forkSession({
        sourceSessionId: await resolveSessionId(session.id),
        title: t`${sessionTitleText(session.title)} (포크)`,
        ...(entryId ? { entryId } : {}),
      });
      setSessions((current) => [
        fork,
        ...current.filter((item) => item.id !== fork.id),
      ]);
      if (navigationGenerationRef.current === navigationGeneration)
        setSelectedId(fork.id);
      setTranscripts((current) => cacheTranscript(current, fork.id, []));
      setSearchQuery("");
    } catch (error) {
      if (rethrow) throw error;
      setAppError(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Opens the chosen agent's chat in this folder and sends it the carried
   * conversation. The host builds the context from the source transcript, so the
   * window only picks the target.
   */
  async function handoffSession(
    session: AgentSession,
    targetAgentKind: AgentKindId,
  ): Promise<void> {
    const result = await backend.handoffSession({
      sourceSessionId: await resolveSessionId(session.id),
      targetAgentKind,
    });
    const created = result.session;
    setSessions((current) => [
      created,
      ...current.filter((item) => item.id !== created.id),
    ]);
    setSelectedId(created.id);
    setTranscripts((current) => cacheTranscript(current, created.id, []));
    setHandoffSource(null);
  }

  const loadHandoffTranscript = useCallback(
    (sessionId: string) => backend.getTranscript(sessionId),
    [backend],
  );

  const { onHideSession, onDeleteSession } = useSessionRemoval(
    backend,
    removingSessionIdsRef,
    sessions,
    selectedId,
    forgetSession,
    resolveSessionId,
    setSessions,
    setSelectedId,
    setAppError,
  );

  // The sidebar is memoized so a streamed transcript chunk stops re-rendering it,
  // measured at 1.1-1.7ms per pass. That only holds if its callbacks keep the same
  // identity, and the handlers above are plain declarations rebuilt on every render.
  // Routing through a ref means the stable wrappers below always call the current
  // ones instead of closing over a stale render's state.
  const handlers = {
    forkSession,
    resumeSession,
    renameSession,
    openResumePicker,
  };
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);
  const closePhoneSettings = useCallback(() => setPhoneSettingsOpen(false), []);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  const openNewSession = useCallback(
    (workspace?: string) => {
      // The header's + starts where the user already is, not in the backend's
      // working directory: the open session's workspace, else the selected
      // project's root. A remote path is not a local directory, so a remote
      // session falls back to the project instead of being used as the workspace.
      const target =
        workspace ??
        (selectedSession && !selectedSession.machineId
          ? selectedSession.workspace
          : activeProject && !activeProject.machineId
            ? activeProject.root
            : undefined);
      openNewSessionDialog(target ? { workspace: target } : undefined);
    },
    [openNewSessionDialog, selectedSession, activeProject],
  );
  const openSettings = useCallback(() => {
    // Remote clients do not edit host preferences; the panel that does lives in
    // the desktop app, where the runtime and workspace it changes also live. A
    // phone gets its own sheet for what it keeps itself (design M7).
    if (backend.remoteAccess) {
      setPhoneSettingsOpen(true);
      return;
    }
    setSettingsOpen(true);
  }, [backend]);
  // What only the host's settings answer, such as the permission mode behind an
  // auto-denied tool: the phone's sheet has none of it, so a phone is told where it is.
  const openHostSettings = useCallback(() => {
    if (backend.remoteAccess) {
      setAppNotice(t("설정은 Peacock 데스크톱 앱에서 열 수 있습니다."));
      return;
    }
    setSettingsOpen(true);
  }, [backend]);
  const { toggleThoughtsExpanded, changeToolViewMode } = usePreferenceToggles(
    settingsBridge,
    preferencesRef,
    setPreferences,
    setAppError,
    setAppNotice,
  );
  const changeDefaultAndCurrentToolViewMode = useCallback(
    (mode: ToolViewMode) => {
      changeToolViewMode(mode);
      changeConversationToolViewMode(mode);
    },
    [changeConversationToolViewMode, changeToolViewMode],
  );
  const startFork = useCallback((session: AgentSession) => {
    void handlersRef.current.forkSession(session);
  }, []);
  const startResume = useCallback((session: AgentSession) => {
    void handlersRef.current.resumeSession(session.id);
  }, []);
  const startRename = useCallback((sessionId: string, title: string) => {
    void handlersRef.current.renameSession(sessionId, title);
  }, []);
  const closeInspector = useCallback(() => setInspectorOpen(false), []);
  // The inspector is memoized for the same reason as the sidebar: it is a child of the
  // shell, so every streamed chunk re-runs it, and it scans the whole transcript to
  // find the few rows it shows. Its callbacks have to keep their identity or the memo
  // never holds.
  const resumeSelectedSession = useCallback(() => {
    const id = selectedIdRef.current;
    if (id) void handlersRef.current.resumeSession(id);
  }, []);
  const openResumePickerStable = useCallback(() => {
    handlersRef.current.openResumePicker();
  }, []);
  // Stable callbacks: the sidebar is memoized, and a new identity here would redraw
  // the whole rail on every streamed chunk.
  const changeProject = useCallback((projectId: string) => {
    setSelectedProjectId(projectId);
    // 전체 프로젝트 is not one repository, so the repository screen has nothing to
    // show: leaving it open would have to pick a project the user never chose.
    if (projectId === ALL_PROJECTS_ID)
      setCenterView((view) => (view === "repository" ? "conversation" : view));
  }, []);
  const openRepository = useCallback(() => setCenterView("repository"), []);
  const openProjects = useCallback(() => setCenterView("projects"), []);
  const openConversation = useCallback(() => setCenterView("conversation"), []);
  const openGroup = parallelGroups.find((group) => group.id === parallelGroupId);
  const openInboxSession = selectSession;
  const openRepositoryFor = useCallback((projectId: string) => {
    setSelectedProjectId(projectId);
    setCenterView("repository");
  }, []);
  const projectRoot = activeProject?.root;
  const openProjectFolder = useCallback(() => {
    if (!repoBridge || !projectRoot) return;
    void repoBridge.revealFolder(projectRoot).catch((error: unknown) => {
      setAppError(humanErrorMessage(error));
    });
  }, [repoBridge, projectRoot]);
  const openProjectGithub = useCallback(() => {
    if (!repoBridge || !projectRoot) return;
    void repoBridge
      .readRepository(projectRoot)
      .then((snapshot) => {
        const url = snapshot.remote?.webUrl;
        if (!url) {
          setAppNotice(t("GitHub remote가 없어서 열 수 있는 페이지가 없습니다."));
          return;
        }
        return repoBridge.openExternal(url);
      })
      .catch((error: unknown) => {
        setAppError(humanErrorMessage(error));
      });
  }, [repoBridge, projectRoot]);

  const {
    askSideBackend,
    sideOpen,
    setSideOpen,
    sideThreads,
    askSide,
    retrySide,
    clearSide,
    sideUnsupported,
    askSideFromComposer,
  } = useSideChat(backend, selectedCommands, commandsLoad !== "ready", surfaceRef, selectedSessionRef);

  // Streaming re-renders the shell on every joined delta. These callbacks stay
  // the same object so the memoized composer does not run again while a reply grows.
  const composerActionsRef = useRef({
    sendMessage,
    cancelRun,
    flushQueuedNow,
    compactSession,
    createSession,
    setSessionConfig,
    cycleThinking,
    askSide: askSideFromComposer,
    session: selectedSession,
  });
  composerActionsRef.current = {
    sendMessage,
    cancelRun,
    flushQueuedNow,
    compactSession,
    createSession,
    setSessionConfig,
    cycleThinking,
    askSide: askSideFromComposer,
    session: selectedSession,
  };
  const onComposerSend = useCallback((input: MessageInput) => {
    const current = composerActionsRef.current;
    const session = current.session;
    if (!session) return Promise.resolve(undefined);
    // `/btw` answers in the side panel instead of the conversation.
    const question = current.askSide ? sideQuestionText(input) : undefined;
    if (question !== undefined) {
      current.askSide?.(session.id, question);
      return Promise.resolve(undefined);
    }
    return current.sendMessage(session.id, input);
  }, []);
  // A diff review is submitted as if typed into that session's composer, so a
  // live turn holds or steers it exactly as Enter would.
  const submitReview = useCallback(
    (sessionId: string, text: string): void | Promise<ReviewSendResult> => {
      const target = sessionsRef.current.find((session) => session.id === sessionId) ?? null;
      // A terminal has no composer to hold a request while a turn runs: the review is typed in as
      // it would be by hand, and an agent waiting on a dialog does not take it, which the panel
      // is told so it keeps the comments.
      if (target && runsInTerminal(target))
        return backend
          .sendMessage(sessionId, { text, images: [], files: [] })
          .then(reviewSendResult);
      submitComposerInput(sessionId, { text, images: [], files: [] }, {
        running: composerTurnLive(target, transcriptsRef.current[sessionId] ?? EMPTY_TRANSCRIPT),
        runningSubmission: preferencesRef.current.runningSubmission,
        send: (input) => sendMessageRef.current!(sessionId, input),
      });
    },
    [backend],
  );
  const {
    onComposerCancel,
    onComposerFlushQueued,
    onComposerCompact,
    onComposerNewSession,
    onComposerWorkspaceChange,
    onComposerConfigChange,
    onComposerCycleThinking,
  } = useComposerCallbacks(composerActionsRef);
  // a `!` shell command's card stops just that command (omp's `abort_bash`)
  const onStopTool = useCallback(
    (toolId: string) => {
      const sessionId = toolId.split(":")[0];
      if (!sessionId || !backend.abortUserShell) return;
      void backend.abortUserShell(sessionId).catch((error: unknown) => setAppError(humanErrorMessage(error)));
    },
    [backend],
  );
  const onRevealInspector = useCallback((toolId: string) => {
    setInspectorToolId(toolId);
    setInspectorOpen(true);
  }, []);
  const approvalChannel = selectedSession?.approvalChannel === true;
  const autoDenyHint = useMemo(() => {
    if (
      approvalChannel ||
      preferences.permissionHandling === "always-allow" ||
      preferences.permissionHandling === "auto"
    )
      return undefined;
    return {
      message: t("현재 권한 모드 때문에 자동 거부됨"),
      onOpenSettings: openHostSettings,
    };
  }, [approvalChannel, language, openHostSettings, preferences.permissionHandling]);

  const remoteViewOnly = remoteStatus?.permission === "view";

  // The commands the empty conversation names as examples: only those this backend can run, so a phone is
  // not pointed at `/compact`, `/resume` or `/model` and told "desktop only" when it tries.
  const emptyCommandExamples = (
    ompChat
      ? [can.compactSession && "/compact", can.sessionConfig && "/model"]
      : rpcChat
        ? [can.sessionConfig && "/model"]
        : [can.compactSession && "/compact", can.resumeSession && "/resume"]
  )
    .filter(Boolean)
    .join(", ");

  // The panels on the right of the conversation, or of a terminal session's terminal. The header holds
  // one button for them all; it opens the list of panels (panel-launcher.tsx), which stands in the side
  // slot while no panel is open and is replaced by the one chosen. Which panels a session can open, and
  // when each is drawn, is what each header button and panel condition said before the list: the two
  // are kept here, side by side.
  // A terminal session has one screen and no conversation: of the chat's panels it has the browser, the
  // files and the changed files, and `viewSurface` (the last choice of some chat) says nothing about it.
  const chatShown = !terminalSession && viewSurface === "chat";
  const sideChatOffered = Boolean(askSideBackend && !agentChat && selectedCapabilities?.sideQuestion);
  // a terminal session reads the folder's git when its catalog entry says it can (the shell has none)
  const diffOffered = terminalSession
    ? Boolean(selectedCapabilities?.git)
    : !agentChat && (!rpcChat || Boolean(selectedCapabilities?.git));
  const diffScreenShown = chatShown || Boolean(terminalSession);
  const inspectorOffered = !agentChat && !rpcChat;
  const sidePanelShown = chatShown && sideChatOffered && sideOpen;
  const subagentsPanelShown = chatShown && ompChat !== null && subagentsOpen;
  const inspectorShown = chatShown && inspectorOffered && inspectorOpen;
  const diffShown = diffScreenShown && diffOffered && diffOpen;
  const filesShown = !browserOpen && filesPane.open;
  const sidePanelsShown =
    sidePanelShown || subagentsPanelShown || inspectorShown || diffShown || browserOpen || filesShown;
  const openBrowserPanel = useCallback((): void => {
    setLauncherOpen(false);
    setFilesPane((current) => ({ ...current, open: false }));
    setBrowserOpen(true);
  }, []);
  // a terminal session on another machine lists that machine's folder (`filesPaneDirectory`)
  const openFilesPanel = useCallback((directory: string, machineId?: string, machineLabel?: string): void => {
    setLauncherOpen(false);
    setBrowserOpen(false);
    setFilesPane({
      open: true,
      directory,
      ...(machineId ? { machineId } : {}),
      ...(machineLabel ? { machineLabel } : {}),
    });
  }, []);
  // a phone lists a local session's folder by paths inside it (design M6)
  const openSessionFilesPanel = useCallback((session: { id: string; workspace: string }): void => {
    setLauncherOpen(false);
    setBrowserOpen(false);
    setFilesPane({ open: true, sessionId: session.id, rootLabel: directoryName(session.workspace) });
  }, []);
  const openDiffPanel = useCallback((): void => {
    setLauncherOpen(false);
    setDiffOpen(true);
  }, []);
  const openInspectorPanel = useCallback((): void => {
    setLauncherOpen(false);
    setInspectorOpen(true);
  }, []);
  const openSubagentsPanel = useCallback((): void => {
    setLauncherOpen(false);
    setSubagentsOpen(true);
  }, []);
  const openSideChatPanel = useCallback((): void => {
    setLauncherOpen(false);
    setSideOpen(true);
  }, [setSideOpen]);
  const closeLauncher = useCallback((): void => setLauncherOpen(false), []);
  const closeSidePanels = useCallback((): void => {
    setDiffOpen(false);
    setInspectorOpen(false);
    setSideOpen(false);
    setSubagentsOpen(false);
    setBrowserOpen(false);
    setFilesPane((current) => (current.open ? { open: false } : current));
  }, [setSideOpen]);
  // a panel's way back to the list: it, and any other open, give way to it
  const showPanelList = useCallback((): void => {
    closeSidePanels();
    setLauncherOpen(true);
  }, [closeSidePanels]);
  // what the list offers this session: a panel only where its own button used to be, and a panel that
  // is drawn on the conversation's screen only while that screen is up. A terminal session is offered
  // the browser, the files and the changed files, and neither the tree nor the hand-off.
  const launcherActions: Omit<PanelLauncherProps, "onClose"> =
    selectedSession
      ? {
          ...(window.agentControlDesktop?.browserPane ? { onOpenBrowser: openBrowserPanel } : {}),
          ...(window.agentControlDesktop?.mesh
            ? {
                onOpenFiles: () =>
                  openFilesPanel(selectedSession.workspace, terminalSession?.machineId, terminalSession?.machineName),
              }
            : // a phone browses only this Mac's folders; another machine's stay on the desktop (design M6)
              backend.listSessionFiles && !selectedSession.machineId
              ? { onOpenFiles: () => openSessionFilesPanel(selectedSession) }
              : {}),
          ...(diffScreenShown && diffOffered ? { onOpenDiff: openDiffPanel } : {}),
          ...(chatShown && inspectorOffered ? { onOpenInspector: openInspectorPanel } : {}),
          ...(chatShown && ompChat ? { onOpenSubagents: openSubagentsPanel } : {}),
          ...(chatShown && sideChatOffered ? { onOpenSideChat: openSideChatPanel } : {}),
          ...(!terminalSession && selectedCapabilities?.sessionTree && backend.getSessionTree
            ? {
                onOpenTree: () => {
                  setLauncherOpen(false);
                  setTreeDialogFor(selectedSession.id);
                },
              }
            : {}),
          ...(!terminalSession && backend.handoffSessions && !remoteViewOnly && canHandoffFrom(selectedSession)
            ? {
                onHandoff: () => {
                  setLauncherOpen(false);
                  setHandoffSource(selectedSession);
                },
              }
            : {}),
        }
      : {};
  const panelListOffered = panelLauncherItems(launcherActions).length > 0;
  const launcherShown = launcherOpen && panelListOffered && !sidePanelsShown;
  // A panel opened some other way (a link, a tool row, ⌘⇧B), or nothing left to list: the list is done,
  // and does not come back when that panel is closed again.
  if (launcherOpen && (sidePanelsShown || !panelListOffered)) setLauncherOpen(false);
  const togglePanels = useCallback((): void => {
    if (launcherShown || sidePanelsShown) {
      closeSidePanels();
      setLauncherOpen(false);
    } else setLauncherOpen(true);
  }, [closeSidePanels, launcherShown, sidePanelsShown]);

  // ⌘K does more than search: the same words find what the window can do. Actions
  // are built here, where the panels and the selected session are known; the dialog
  // only matches and reports the pick.
  const searchActions = useMemo<SearchAction[]>(() => {
    const actions: SearchAction[] = [];
    if (can.createSession) {
      actions.push({
        id: "new-session",
        title: t("새 세션"),
        subtitle: t("현재 워크스페이스에서 시작"),
        keywords: "new session create",
        shortcut: "⌘T",
      });
      for (const entry of AGENT_CATALOG) {
        for (const surface of entry.surfaces) {
          const screen = surface === "chat" ? t("채팅") : t("터미널");
          actions.push({
            id: `new-session:${entry.id}:${surface}`,
            title: `${entry.name} ${screen} ${t("새 세션")}`,
            subtitle: t("에이전트를 골라 새 세션 열기"),
            keywords: `${entry.id} ${entry.name} ${surface} new session agent`,
            agentKind: entry.id,
            surface,
          });
        }
      }
    }
    if (selectedSession) {
      actions.push({
        id: "find",
        title: t("현재 대화에서 찾기"),
        subtitle: t("열린 대화의 메시지 검색"),
        keywords: "find search conversation",
        shortcut: "⌘F",
      });
    }
    actions.push(
      {
        id: "inbox",
        title: t("인박스 열기"),
        subtitle: t("답변이 필요한 세션과 알림"),
        keywords: "inbox notifications needs you",
        shortcut: "⌥⌘U",
      },
      {
        id: "toggle-sidebar",
        title: t("사이드바 토글"),
        subtitle: t("세션 목록 접기/펴기"),
        keywords: "sidebar toggle",
        shortcut: "⌘B",
      },
    );
    actions.push({ id: "projects", title: t("프로젝트 목록"), keywords: "projects workspace repository" });
    if (centerView === "conversation" && selectedSession && diffScreenShown && diffOffered) {
      actions.push({
        id: "diff",
        title: t("변경된 파일"),
        subtitle: selectedSession.title,
        keywords: "git diff review changes 변경 검토",
      });
    }
    if (centerView === "conversation" && selectedSession && chatShown && sideChatOffered) {
      actions.push({ id: "side", title: t("사이드 채팅"), keywords: "side chat ask" });
    }
    if (panelListOffered || launcherShown || sidePanelsShown) {
      actions.push({
        id: "panels",
        title: launcherShown || sidePanelsShown ? t("패널 닫기") : t("패널 열기"),
        subtitle: t("브라우저·파일·Git 패널"),
        keywords: "panel browser files git",
        shortcut: "⌘⇧B",
      });
    }
    actions.push(
      {
        id: "shortcuts",
        title: t("키보드 단축키"),
        subtitle: t("전체 단축키 보기"),
        keywords: "keyboard shortcuts help",
        shortcut: "⌘/",
      },
      {
        id: "settings",
        title: t("설정 열기"),
        subtitle: t("에이전트·모델·권한 설정"),
        keywords: "settings preferences",
      },
    );
    return actions;
  }, [can.createSession, centerView, chatShown, diffOffered, diffScreenShown, launcherShown,
    panelListOffered, selectedSession, sideChatOffered, sidePanelsShown]);

  const runSearchAction = useCallback(
    (action: SearchAction): void => {
      setSearchOpen(false);
      setSearchQuery("");
      if (action.id === "new-session") {
        openNewSession();
        return;
      }
      if (action.agentKind && action.surface) {
        const target =
          selectedSession && !selectedSession.machineId
            ? selectedSession.workspace
            : activeProject && !activeProject.machineId
              ? activeProject.root
              : undefined;
        openNewSessionDialog(
          target ? { workspace: target } : undefined,
          { agentKind: action.agentKind, surface: action.surface },
        );
        return;
      }
      switch (action.id) {
        case "find":
          if (selectedSession) setFindOpen(true);
          break;
        case "inbox":
          openInbox();
          break;
        case "toggle-sidebar":
          toggleSidebar({ instant: true });
          break;
        case "projects":
          openProjects();
          break;
        case "diff":
          openDiffPanel();
          break;
        case "side":
          openSideChatPanel();
          break;
        case "panels":
          togglePanels();
          break;
        case "shortcuts":
          setShortcutsOpen(true);
          break;
        case "settings":
          openSettings();
          break;
      }
    },
    [
      activeProject,
      openDiffPanel,
      openProjects,
      openSideChatPanel,
      openInbox,
      openNewSession,
      openNewSessionDialog,
      openSettings,
      selectedSession,
      togglePanels,
      toggleSidebar,
    ],
  );

  // A repeat is only worth a word while its turn runs. Chat runtimes get the
  // automatic nudge and stop below; terminal sessions keep stopping and steering
  // as the user's own controls.
  const repeatChip = (() => {
    if (!repeatedCall || !selectedSession || !composerTurnLive(selectedSession, selectedTranscript)) return null;
    const offered = agentCapabilities(selectedSession, remoteViewOnly);
    const sessionId = selectedSession.id;
    return (
      <RepeatedCallChip
        repeat={repeatedCall}
        {...(offered.cancel ? { onStop: () => void cancelRun(sessionId).catch(() => undefined) } : {})}
        {...(offered.send
          ? {
              onSteer: () => {
                const root = composerWrapRef.current;
                // A terminal agent's composer types into its terminal as it is. The chat composers
                // (GJC, omp, Antigravity) read a `/steer ` prefix, which a held draft needs, and the
                // composer puts it in itself.
                if (agentChat || !composerHandleRef.current?.focusForSteer()) focusComposerInput(root);
              },
            }
          : {})}
      />
    );
  })();

  // A chat agent that keeps making one call with one result gets one nudge. If the
  // same call continues after that nudge, stop the turn and ask for a summary.
  // Terminal sessions keep the manual chip: their composer types into a TUI, and
  // an automatic message would be a command in somebody's shell.
  useEffect(() => {
    const session = selectedSession;
    if (!session) return;
    const offered = agentCapabilities(session, remoteViewOnly);
    const result = nextRepeatedCallGuard(repeatedCallGuards.current.get(session.id), {
      runId: session.runRevision ?? 0,
      repeated: repeatedCall !== null,
      live: composerTurnLive(session, selectedTranscript),
      status: session.status,
      canIntervene:
        !runsInTerminal(session) && !remoteViewOnly && offered.send && offered.cancel,
      hasQueue: composerQueue(session.id).some((entry) => !entry.delivered),
    });
    if (result.state) repeatedCallGuards.current.set(session.id, result.state);
    else repeatedCallGuards.current.delete(session.id);
    if (result.action === "nudge") {
      const text = t(
        "Peacock 자동 점검: 같은 도구 호출과 결과가 반복되고 있습니다. 같은 호출을 멈추고 다른 접근을 시도하거나, 막혔다면 지금까지의 결과를 요약해 주세요.",
      );
      const send = sendMessageRef.current;
      if (!send) {
        repeatedCallGuards.current.delete(session.id);
        return;
      }
      void send(
        session.id,
        { text: `/steer ${text}`, images: [], files: [] },
        { quiet: true },
      ).catch(() => {
        repeatedCallGuards.current.delete(session.id);
      });
    } else if (result.action === "stop") {
      setAppNotice(t("같은 호출이 반복되어 자동으로 중단하고 요약을 요청합니다."));
      void cancelRun(session.id).catch(() => {
        repeatedCallGuards.current.delete(session.id);
      });
    } else if (result.action === "summary") {
      const text = t(
        "Peacock 자동 요약 요청: 반복 호출로 실행을 중단했습니다. 지금까지 확인한 사실과 시도한 방법, 다음에 시도할 방법을 짧게 요약해 주세요.",
      );
      const send = sendMessageRef.current;
      if (send)
        void send(session.id, { text, images: [], files: [] }, { quiet: true }).catch(
          () => undefined,
        );
    }
  }, [cancelRun, remoteViewOnly, repeatedCall, selectedSession, selectedTranscript]);

  // Where the notices are drawn: in the column the person is working in, so a side panel beside it
  // (the in-app browser is a native view, drawn over the page) never covers the button that closes
  // one. Exactly one of the `renderToasts` calls below answers for a given screen.
  const toastPlacement = appToastPlacement({
    gjcOffline,
    centerView,
    parallelShown: Boolean(openGroup && parallelBridge),
    repositoryShown: Boolean(activeProject),
    terminalSession: Boolean(terminalSession),
    selectedSession: Boolean(selectedSession),
    surface: viewSurface,
  });
  const renderToasts = (placement: ToastPlacement) =>
    toastPlacement === placement ? (
      <AppToasts
        placement={placement}
        error={shownNotices.error}
        notice={shownNotices.notice}
        onDismissError={dismissAppError}
        onDismissNotice={shownNotices.noticeIsError ? dismissAppError : dismissAppNotice}
      />
    ) : null;

  if (remoteBridge && remoteGateNeeded(remoteStatus)) {
    return (
      <div className="app-shell app-shell--remote">
        <RemoteGate bridge={remoteBridge} status={remoteStatus} />
      </div>
    );
  }

  return (
    <LoginHintContext.Provider value={loginHint}>
    <div
      className={`app-shell ${navOpen ? "is-nav-open" : ""} ${connectionNotice ? "has-connection-banner" : ""}${sidebarShellClasses({ open: sidebarLayout.open, still: sidebarLayout.still })}`}
      style={sidebarShellStyle(sidebarWidth)}
    >
      <button
        className="nav-toggle"
        type="button"
        aria-label={t("세션 목록")}
        aria-expanded={navOpen}
        onClick={() => setNavOpen((open) => !open)}
      >
        <Menu size={18} />
      </button>
      {navOpen && (
        <div
          className="nav-backdrop"
          role="presentation"
          onClick={() => setNavOpen(false)}
        />
      )}
      {remoteBridge && remoteStatus && (
        <RemoteStrip
          status={remoteStatus}
          onReconnect={() => void reconnect()}
        />
      )}
      <Sidebar
        sessions={filteredSessions}
        selectedId={selectedId}
        projects={projectGroups}
        projectId={activeProjectId}
        onProjectChange={changeProject}
        grouping={sessionGrouping.grouping}
        onGroupingChange={sessionGrouping.setGrouping}
        projectOf={projectOf}
        collapsedProjects={sessionGrouping.collapsedProjects}
        onToggleProject={sessionGrouping.toggleProject}
        onOpenRepository={openRepository}
        onOpenProjects={openProjects}
        inboxCount={inboxCount}
        inboxOpen={centerView === "inbox"}
        onToggleInbox={toggleInbox}
        onOpenProjectGithub={openProjectGithub}
        onOpenProjectFolder={openProjectFolder}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        onSearchOpen={openSearch}
        onSelect={selectSession}
        onCreate={can.createSession ? openNewSession : undefined}
        onFork={can.forkSession ? startFork : undefined}
        onResume={can.resumeSession ? startResume : undefined}
        onRename={can.renameSession ? startRename : undefined}
        onDelete={can.removeSession ? onDeleteSession : undefined}
        onHide={can.removeSession ? onHideSession : undefined}
        onExportHtml={backend.exportSessionHtml ? exportSessionHtml : undefined}
        onSettings={can.settings ? openSettings : undefined}
        usage={backend.usage}
        {...(appUpdate ? { appUpdate } : {})}
        onInstallAppUpdate={installAppUpdate}
        installingAppUpdate={installingAppUpdate}
        parallelGroups={parallelGroups}
        openParallelGroupId={centerView === "parallel" ? parallelGroupId : null}
        onOpenParallelGroup={openParallelGroup}
        remoteMachines={meshMachines}
        onOpenRemoteTerminal={meshBridge ? handleOpenRemoteTerminal : undefined}
        onListRemoteTerminals={meshBridge ? handleListRemoteTerminals : undefined}
        onConnectMachine={meshBridge ? handleConnectMachine : undefined}
        onDisconnectMachine={meshBridge ? handleDisconnectMachine : undefined}
        onOpenRemoteFiles={meshBridge ? openRemoteFiles : undefined}
        onToggleSidebar={toggleSidebarByClick}
      />

      {connectionNotice && (
        <MachineConnectionBanner
          notice={connectionNotice}
          onReconnect={() => void machineConnection.reconnect(connectionNotice.machineId)}
        />
      )}

      {gjcOffline ? (
        <main className="workspace workspace--empty workspace--offline">
          <span className="workspace-empty__mark">
            <PeacockMark />
          </span>
          <h1>{t("GJC에 연결하지 못했습니다")}</h1>
          {connection.detail && <p className="workspace-offline__detail">{connection.detail}</p>}
          <p className="workspace-offline__hint">
            {t("GJC 세션은 다시 연결될 때까지 열 수 없습니다. 다른 에이전트는 그대로 쓸 수 있습니다.")}
          </p>
          <div className="workspace-offline__actions">
            <button
              className="button-primary"
              type="button"
              disabled={reconnecting}
              onClick={() => void reconnect()}
            >
              {reconnecting ? <span className="mini-spinner" /> : null}
              {reconnecting ? t("다시 연결하는 중") : t("다시 연결")}
            </button>
            {can.createSession && (
              <button className="button-secondary" type="button" onClick={() => openNewSession()}>
                <Plus size={15} aria-hidden="true" /> {t("새 세션")}
              </button>
            )}
            {can.settings && (
              <button className="button-secondary" type="button" onClick={openSettings}>
                {t("설정")}
              </button>
            )}
          </div>
        </main>
      ) : centerView === "inbox" ? (
        <DeferredInboxView
          sessions={sessions}
          projects={projectGroups}
          transcripts={transcripts}
          automations={window.agentControlDesktop?.automations}
          watch={window.agentControlDesktop?.watch}
          onOpenSession={openInboxSession}
          onClose={openConversation}
        />
      ) : centerView === "parallel" && openGroup && parallelBridge ? (
        <DeferredParallelView
          group={openGroup}
          sessions={sessions}
          backend={backend}
          bridge={parallelBridge}
          onOpenSession={selectSession}
          onClose={openConversation}
          onError={setAppError}
          onSubmitReview={remoteViewOnly ? undefined : submitReview}
        />
      ) : centerView === "projects" ? (
        <DeferredProjectList
          projects={projectGroups}
          activeId={activeProjectId}
          onSelect={changeProject}
          onOpenRepository={openRepositoryFor}
          onOpenRemoteFiles={meshBridge ? openRemoteFiles : undefined}
          onClose={openConversation}
        />
      ) : centerView === "repository" && activeProject ? (
        <DeferredRepoView
          project={{ root: activeProject.root, name: activeProject.name }}
          sessions={activeProject.sessions}
          backend={backend}
          bridge={repoBridge}
          onOpenSession={selectSession}
          onStartSession={can.createSession ? openNewSessionDialog : undefined}
          onClose={openConversation}
          onError={setAppError}
          onSubmitReview={remoteViewOnly ? undefined : submitReview}
        />
      ) : terminalSession && backend.remoteTerminals && (terminalSession.agentKind ?? "shell") === "shell" ? (
        // another computer's shell on a phone (mobile M3/M4): the desktop's terminal bridge is not there
        <DeferredRemoteTerminalPane
          key={terminalSession.id}
          session={terminalSession}
          bridge={backend.remoteTerminals}
          toasts={renderToasts("pane")}
        />
      ) : terminalSession ? (
        <TerminalSessionPane
          toasts={renderToasts("pane")}
          session={terminalSession}
          git={selectedGit}
          changedFiles={Boolean(selectedCapabilities?.git)}
          diffOpen={diffOpen}
          splitEnabled={Boolean(window.agentControlDesktop?.terminal)}
          panelsOpen={launcherShown || sidePanelsShown}
          {...(panelListOffered || launcherShown || sidePanelsShown ? { onTogglePanels: togglePanels } : {})}
          onOpenUrl={window.agentControlDesktop?.browserPane ? openBrowserUrl : undefined}
          onOpenFilePath={
            window.agentControlDesktop?.mesh
              ? (filePath) =>
                  openFilePathInViewer(
                    filePath,
                    terminalSession.workspace,
                    terminalSession.machineId,
                    terminalSession.machineName,
                  )
              : undefined
          }
          extraPanel={
            browserOpen ? (
              <ResizableSidePanel kind="browser">
                <DeferredBrowserPane
                  initialUrl={browserUrl}
                  machineId={terminalSession.machineId}
                  onClose={() => setBrowserOpen(false)}
                  {...(panelListOffered ? { onBack: showPanelList } : {})}
                  onMountedChange={setBrowserMounted}
                  dismissedResult={dismissedHelpResult}
                  onDismissResult={dismissHelpResult}
                />
              </ResizableSidePanel>
            ) : filesPane.open ? (
              <DeferredFileViewerPane
                machineId={filesPane.machineId}
                machineLabel={filesPane.machineLabel}
                {...(sessionFileSource ? { source: sessionFileSource } : {})}
                initialDirectory={sessionFileSource ? undefined : filesPaneDirectory(filesPane, terminalSession)}
                initialFilePath={filesPane.filePath}
                connectionLost={machineConnection.isLost(filesPane.machineId)}
                onClose={() => setFilesPane({ open: false })}
                {...(panelListOffered ? { onBack: showPanelList } : {})}
              />
            ) : launcherShown ? (
              // in the same slot as in a chat (kind and width), where nothing else is open
              <ResizableSidePanel kind="launcher">
                <PanelLauncher {...launcherActions} onClose={closeLauncher} />
              </ResizableSidePanel>
            ) : undefined
          }
          panel={
            <DiffPanel
              session={terminalSession}
              backend={backend}
              diff={diff}
              loading={diffLoading}
              onRefresh={() => void refreshDiff()}
              onClose={() => setDiffOpen(false)}
              refreshKey={followedReads + turnEnds}
              scope={diffScope}
              onScopeChange={setDiffScope}
              // typed into the terminal, so only while the agent reports that it can take it
              onSubmitReview={remoteViewOnly || !selectedCapabilities?.send ? undefined : submitReview}
              {...(panelListOffered ? { onBack: showPanelList } : {})}
            />
          }
        />
      ) : selectedSession ? (
        <main className="workspace" data-surface={viewSurface}>
          <ChatHeader
            selectedSession={selectedSession}
            selectedGit={selectedGit}
            surface={viewSurface}
            setSurface={setViewSurface}
            setTerminalMounted={setTerminalMounted}
            terminalAgent={agentChat !== null || rpcChat !== null}
            surfaceToggle={!rpcChat && (!agentChat || agentTerminalReachable)}
            panelsOpen={launcherShown || sidePanelsShown}
            {...(panelListOffered || launcherShown || sidePanelsShown ? { onTogglePanels: togglePanels } : {})}
          />
          <div hidden={viewSurface !== "chat"}>
            <ConversationViewBar
              value={conversationToolViewMode}
              onChange={changeConversationToolViewMode}
            />
          </div>
          {treeDialogFor === selectedSession.id && (
            <SessionTreeDialog
              load={loadSessionTree}
              onClose={closeTreeDialog}
              {...(remoteViewOnly
                ? {}
                : {
                    ...(selectedCapabilities?.fork ? { onFork: (entry) => forkSession(selectedSession, entry.id, true) } : {}),
                    ...(backend.navigateSessionTree
                      ? {
                          onNavigate: async (entry) => {
                            const text = await backend.navigateSessionTree!(selectedSession.id, entry.id);
                            if (text) prefillComposerDraft(selectedSession.id, text);
                          },
                          onNavigateLeaf: async (leafId) => {
                            await backend.navigateSessionTree!(selectedSession.id, leafId);
                          },
                        }
                      : {}),
                  })}
            />
          )}

          <div className="workspace-body">
            <section
              className={`conversation conversation--${selectedSession.phase === "compacting" ? "compacting" : selectedSession.status}`}
              hidden={viewSurface === "terminal"}
              data-chat-view={conversationToolViewMode}
            >
              {findOpen && (
                <ConversationFindBar
                  items={selectedTranscript}
                  onClose={() => setFindOpen(false)}
                  onReveal={(itemId) =>
                    setRevealTarget({ sessionId: selectedSession.id, itemId })
                  }
                />
              )}
              <ApprovalDecisionContext.Provider
                value={agentChat || remoteViewOnly || viewSurface !== "chat" ? "card" : "dock"}
              >
              <ActiveApprovalContext.Provider value={activeApprovalId}>
              <Transcript
                sessionId={selectedSession.id}
                items={selectedTranscript}
                hasMoreBefore={selectedTranscriptPageState.hasMoreBefore}
                loadingEarlier={selectedTranscriptPageState.loadingEarlier}
                loadEarlierError={selectedTranscriptPageState.earlierError}
                loadingPage={selectedTranscriptPageState.loadingPage}
                pageLoadError={selectedTranscriptPageState.pageError}
                onLoadEarlier={loadEarlierTranscript}
                onReturnToLatest={returnTranscriptToLatest}
                onRetryPage={retrySelectedTranscriptPage}
                deliveryAttempts={selectedDeliveryAttempts}
                onRetryDelivery={retryMessageDelivery}
                sentRequestToken={sentRequestToken}
                requestSummaries={requestSummariesBySession[selectedSession.id]}
                onRevealRequest={revealTranscriptItem}
                turnSession={{
                  status: selectedSession.status,
                  phase: selectedSession.phase,
                  retrying:
                    selectedSession.status === "running" && selectedSession.retry !== undefined,
                }}
                // The line above the composer owns the turn's clock and step; the
                // transcript never draws a second working row for plain work.
                retry={selectedSession.retry}
                onControlRetry={backend.controlRetry ? controlSelectedRetry : undefined}
                compacting={selectedSession.phase === "compacting"}
                thoughtsExpanded={preferences.thoughtsExpanded}
                onToggleThoughtsExpanded={toggleThoughtsExpanded}
                toolViewMode={conversationToolViewMode}
                revealItemId={
                  revealTarget?.sessionId === selectedSession.id
                    ? revealTarget.itemId
                    : undefined
                }
                onRevealComplete={completeReveal}
                onResolveTool={resolveToolCall}
                onAnswerQuestion={answerQuestion}
                onReadArtifact={readArtifact}
                onRetryLastRequest={retryLastRequest}
                onRevealInspector={onRevealInspector}
                {...(selectedCapabilities?.userShell && !remoteViewOnly ? { onStopTool } : {})}
                autoDenyHint={autoDenyHint}
                onPickExample={
                  remoteViewOnly || agentChat
                    ? undefined
                    : (text) => prefillComposerDraft(selectedSession.id, text)
                }
                assistantName={sessionAgentName(selectedSession)}
                assistantKind={sessionAgentKind(selectedSession)}
                emptyStateMeta={
                  agentChat
                    ? // a terminal agent's chat reads its terminal: the app knows neither its model nor its commands
                      { workspace: selectedSession.workspace, recentWorkspaces: [selectedSession.workspace] }
                    : {
                        workspace: selectedSession.workspace,
                        // before the runtime reports its state, the model menu already knows the model
                        modelDisplay:
                          selectedSession.modelDisplay ??
                          (() => {
                            const model = composerConfigOptions.find((option) => option.category === "model");
                            return model?.options?.find((choice) => choice.value === model.currentValue)?.name ??
                              (model?.currentValue !== undefined ? String(model.currentValue) : undefined);
                          })(),
                        modelPending: true,
                        ...(emptyCommandExamples ? { commandExamples: emptyCommandExamples } : {}),
                        // an RPC chat's folder is its process's: another folder is another session, from 새 세션
                        // (and a device that cannot start one has no other folder to offer)
                        recentWorkspaces: rpcChat || !can.createSession ? [selectedSession.workspace] : recentWorkspaces,
                        ...(rpcChat || !can.createSession
                          ? {}
                          : {
                              onWorkspaceChange: (workspace: string) =>
                                createSession({ title: DEFAULT_SESSION_TITLE, workspace }),
                            }),
                      }
                }
              />
              </ActiveApprovalContext.Provider>
              </ApprovalDecisionContext.Provider>
              <div className="composer-wrap" ref={composerWrapRef}>
                {renderToasts("composer")}
                {agentChat && agentEntry ? (
                  <>
                  {repeatChip}
                  <ApprovalBanner
                    pending={pendingApprovals}
                    focusedId={focusedApprovalId}
                    onReveal={(toolId) => {
                      setFocusedApprovalId(toolId);
                      setRevealTarget({ sessionId: selectedSession.id, itemId: toolId });
                    }}
                    onFocusChange={setFocusedApprovalId}
                  />
                  <TerminalChatComposer
                    key={agentChat.id}
                    session={agentChat}
                    capabilities={agentCapabilities(agentChat, remoteViewOnly)}
                    agentName={agentEntry.name}
                    onSend={(text) => sendAgentMessage(agentChat.id, text)}
                    onCancel={() => backend.cancelRun(agentChat.id)}
                    onOpenTerminal={() => setViewSurface("terminal")}
                    approvalPending={pendingApprovals.length > 0}
                    terminalReachable={agentTerminalReachable}
                  />
                  </>
                ) : (
                <>
                {selectedSession.liveStatus && (
                  <TurnStatusLine
                    status={selectedSession.liveStatus}
                    running={selectedSession.status === "running" || selectedSession.status === "waiting"}
                    hideContext={Boolean(selectedCapabilities?.contextBreakdown && backend.getContextBreakdown)}
                  />
                )}
                {repeatChip}
                <QuestionBanner
                  pending={pendingQuestionCards}
                  onAnswer={answerQuestion}
                />
                <ApprovalDock
                  pending={pendingApprovals}
                  focusedId={focusedApprovalId}
                  agentName={sessionAgentName(selectedSession)}
                  projectLabel={directoryName(selectedSession.workspace)}
                  sessionTitle={selectedSession.title}
                  onResolveTool={remoteViewOnly ? undefined : resolveToolCall}
                  autoDenyHint={autoDenyHint}
                  onReveal={(toolId) => {
                    setFocusedApprovalId(toolId);
                    setRevealTarget({ sessionId: selectedSession.id, itemId: toolId });
                  }}
                  onFocusChange={setFocusedApprovalId}
                />
                <SessionAllowancesLine allowances={selectedSession.sessionAllowances ?? NO_ALLOWANCES} />
                {selectedCapabilities?.goal && (
                <>
                <WorkflowStatusCards
                  progress={goal.progress}
                  onEnd={can.goalControl ? (skill) => void endWorkflow(skill) : undefined}
                  endingSkill={
                    endingWorkflow?.sessionId === selectedSession.id
                      ? endingWorkflow.skill
                      : null
                  }
                />
                <GoalProgressRow
                  goal={goal}
                  busy={goalBusySessionId === selectedSession.id}
                  onOperate={can.goalControl ? (operation) => void operateGoal(operation) : undefined}
                />
                </>
                )}
                {selectedCapabilities?.queueEdit &&
                  !remoteViewOnly &&
                  backend.promoteQueuedMessage &&
                  backend.removeQueuedMessage &&
                  selectedSession.liveStatus?.queued && (
                    <RuntimeQueue
                      sessionId={selectedSession.id}
                      queued={selectedSession.liveStatus.queued}
                      onPromote={(message) => {
                        void backend.promoteQueuedMessage!(selectedSession.id, message.text).catch((error: unknown) =>
                          setAppError(humanErrorMessage(error)),
                        );
                      }}
                      onRemove={(message) => {
                        void backend.removeQueuedMessage!(selectedSession.id, message.text, message.mode).catch((error: unknown) =>
                          setAppError(humanErrorMessage(error)),
                        );
                      }}
                    />
                  )}
                {selectedCapabilities?.contextBreakdown && backend.getContextBreakdown && selectedSession.liveStatus && (
                  <ContextBar
                    status={selectedSession.liveStatus}
                    onOpen={() => setContextDialogFor(selectedSession.id)}
                    onCompact={selectedCapabilities.compact && !remoteViewOnly && can.compactSession ? onComposerCompact : undefined}
                    onSetMode={
                      selectedCapabilities.runtimeModes && !remoteViewOnly && can.sessionConfig && backend.setRuntimeMode
                        ? (mode, enabled) => {
                            void backend.setRuntimeMode!(selectedSession.id, mode, enabled).catch((error: unknown) =>
                              setAppError(humanErrorMessage(error)),
                            );
                          }
                        : undefined
                    }
                  />
                )}
                {contextDialogFor === selectedSession.id && (
                  <ContextDialog
                    load={loadContextBreakdown}
                    loadStats={backend.getSessionStats ? loadSessionStats : undefined}
                    onClose={closeContextDialog}
                    onCompact={selectedCapabilities?.compact && !remoteViewOnly && can.compactSession ? onComposerCompact : undefined}
                  />
                )}
                <NotifyPromptCard
                  preferences={preferences.notificationPreferences}
                  onSaved={(saved) => setPreferences((current) => ({ ...current, notificationPreferences: saved }))}
                />
                <NudgeCard />
                <Composer
                  ref={composerHandleRef}
                  sessionId={selectedSession.id}
                  running={composerTurnLive(
                    selectedSession,
                    selectedTranscript,
                  )}
                  sessionTitle={selectedSession.title}
                  workspace={selectedSession.workspace}
                  workspaces={rpcChat ? recentWorkspaces.filter((workspace) => workspace !== selectedSession.workspace) : recentWorkspaces}
                  commands={selectedCommands}
                  commandsLoad={commandsLoad}
                  configOptions={composerConfigOptions}
                  modelDisplay={selectedSession.modelDisplay}
                  thinking={selectedSession.thinking}
                  usagePercent={
                    selectedSession.liveStatus?.contextPercent !== undefined ? null : selectedSession.usagePercent
                  }
                  serviceTier={selectedSession.serviceTier}
                  runningSubmission={preferences.runningSubmission}
                  onSend={onComposerSend}
                  onCancel={onComposerCancel}
                  onFlushQueued={onComposerFlushQueued}
                  onCompact={can.compactSession ? onComposerCompact : undefined}
                  onNewSession={can.createSession ? onComposerNewSession : undefined}
                  onLogin={onboardingBridge && !rpcChat ? openLogin : undefined}
                  onResumePicker={!rpcChat && !remoteViewOnly && can.resumeSession ? openResumePickerStable : undefined}
                  onWorkspaceChange={can.createSession ? onComposerWorkspaceChange : undefined}
                  onConfigChange={can.sessionConfig ? onComposerConfigChange : undefined}
                  onCycleThinking={can.cycleThinking ? onComposerCycleThinking : undefined}
                  onCommandPaletteOpen={onCommandPaletteOpen}
                  readOnly={remoteViewOnly}
                  onSuggestNextInput={selectedCapabilities?.suggestion ? suggestNextInput : undefined}
                  turnCompletion={turnCompletion}
                  {...(listMentionFiles && !selectedSession.machineId ? { listMentionFiles } : {})}
                />
                </>
                )}
                <ComposerLimitNote agentKind={agentEntry?.id ?? sessionAgentKind(selectedSession)} bridge={backend.usage} />
              </div>
            </section>
            {agentChat ? (
              (agentSurface === "terminal" || agentTerminalShown === agentChat.id) && (
                <TerminalView
                  key={agentChat.id}
                  session={agentChat.id}
                  cwd={agentChat.workspace}
                  active={agentSurface === "terminal"}
                  hidden={agentSurface !== "terminal"}
                  toasts={renderToasts("pane")}
                />
              )
            ) : (
              terminalMounted && !rpcChat && (
                <TerminalView
                  key={selectedSession.workspace || selectedSession.id}
                  cwd={selectedSession.workspace}
                  active={surface === "terminal"}
                  hidden={surface !== "terminal"}
                  toasts={renderToasts("pane")}
                  onOpenUrl={window.agentControlDesktop?.browserPane ? openBrowserUrl : undefined}
                  onOpenFilePath={
                    window.agentControlDesktop?.mesh
                      ? (filePath) => openFilePathInViewer(filePath, selectedSession.workspace)
                      : undefined
                  }
                />
              )
            )}
            {sidePanelShown && (
              <SideQuestionPanel
                key={selectedSession.id}
                exchanges={sideThreads[selectedSession.id] ?? NO_SIDE_EXCHANGES}
                unsupported={sideUnsupported}
                onAsk={(question) => askSide(selectedSession.id, question)}
                onRetry={(id) => retrySide(selectedSession.id, id)}
                onClear={() => clearSide(selectedSession.id)}
                onClose={() => setSideOpen(false)}
                {...(panelListOffered ? { onBack: showPanelList } : {})}
              />
            )}
            {subagentsPanelShown && (
              <SubagentsPanel
                subagents={ompSubagents}
                onClose={() => setSubagentsOpen(false)}
                {...(panelListOffered ? { onBack: showPanelList } : {})}
                control={
                  selectedCapabilities?.subagentControl &&
                  !remoteViewOnly &&
                  backend.cancelSubagent &&
                  backend.steerSubagent &&
                  backend.getSubagentMessages
                    ? {
                        cancel: (subagentId) => backend.cancelSubagent!(selectedSession.id, subagentId),
                        steer: (subagentId, message) => backend.steerSubagent!(selectedSession.id, subagentId, message),
                        messages: (subagentId) => backend.getSubagentMessages!(selectedSession.id, subagentId),
                      }
                    : undefined
                }
              />
            )}
            {inspectorShown && (
              <ResizableSidePanel kind="inspector" onOverlayChange={onInspectorCovers}>
                <Inspector
                  session={selectedSession}
                  transcript={selectedTranscript}
                  liveSubagents={liveSubagents}
                  resuming={resumingId === selectedSession.id}
                  onResume={can.resumeSession ? resumeSelectedSession : undefined}
                  revealToolId={inspectorToolId}
                  onClose={closeInspector}
                  {...(panelListOffered ? { onBack: showPanelList } : {})}
                />
              </ResizableSidePanel>
            )}
            {diffShown && (
              <DiffPanel
                session={selectedSession}
                backend={backend}
                diff={diff}
                loading={diffLoading}
                onRefresh={() => void refreshDiff()}
                onClose={() => setDiffOpen(false)}
                scope={diffScope}
                onScopeChange={setDiffScope}
                onSubmitReview={remoteViewOnly ? undefined : submitReview}
                {...(panelListOffered ? { onBack: showPanelList } : {})}
              />
            )}
            {browserOpen && (
              <ResizableSidePanel kind="browser" onOverlayChange={onBrowserCovers}>
                <DeferredBrowserPane
                  initialUrl={browserUrl}
                  machineId={selectedSession.machineId}
                  onClose={() => setBrowserOpen(false)}
                  {...(panelListOffered ? { onBack: showPanelList } : {})}
                  onMountedChange={setBrowserMounted}
                  dismissedResult={dismissedHelpResult}
                  onDismissResult={dismissHelpResult}
                />
              </ResizableSidePanel>
            )}
            {filesShown && (
              <DeferredFileViewerPane
                machineId={filesPane.machineId}
                machineLabel={filesPane.machineLabel}
                {...(sessionFileSource ? { source: sessionFileSource } : {})}
                initialDirectory={sessionFileSource ? undefined : filesPaneDirectory(filesPane, selectedSession)}
                initialFilePath={filesPane.filePath}
                connectionLost={machineConnection.isLost(filesPane.machineId)}
                onClose={() => setFilesPane({ open: false })}
                {...(panelListOffered ? { onBack: showPanelList } : {})}
              />
            )}
            {launcherShown && (
              <ResizableSidePanel kind="launcher" onOverlayChange={onLauncherCovers}>
                <PanelLauncher {...launcherActions} onClose={closeLauncher} />
              </ResizableSidePanel>
            )}
          </div>
        </main>
      ) : (
        // With no session, the browser opened for an agent's request for help (the banner, the
        // notification) sits beside the empty screen, which keeps its way to a new session.
        <main
          className={`workspace workspace--empty${browserOpen && browserBridge ? " workspace--with-browser" : ""}`}
        >
          <div className="workspace-empty__room">
            <span className="workspace-empty__mark">
              <PeacockMark />
            </span>
            <PeacockWordmark className="workspace-empty__wordmark" />
            <h1>{t("무엇부터 할까요?")}</h1>
            <p className="workspace-empty__lede">
              {can.createSession ? t("에이전트를 고르면 새 세션 창이 열립니다.") : t("목록에서 세션을 골라 대화를 확인하세요.")}
            </p>
            {backend.terminalSessions === true && can.createSession && (
              <EmptyWorkspaceAgents
                onPick={(agentKind) => {
                  const remembered = preferences.newSession;
                  const entry = agentCatalogEntry(agentKind);
                  openNewSessionDialog(undefined, {
                    agentKind,
                    surface:
                      remembered?.agentKind === agentKind && entry.surfaces.includes(remembered.surface)
                        ? remembered.surface
                        : entry.defaultSurface,
                  });
                }}
              />
            )}
            {can.createSession && (
              <button
                className="button-primary"
                type="button"
                onClick={() => openNewSession()}
              >
                <Plus size={16} /> {t("새 세션")} </button>
            )}
            {renderToasts("inline")}
          </div>
          {browserOpen && browserBridge && (
            <DeferredBrowserPane
              initialUrl={browserUrl}
              onClose={() => setBrowserOpen(false)}
              onMountedChange={setBrowserMounted}
              dismissedResult={dismissedHelpResult}
              onDismissResult={dismissHelpResult}
            />
          )}
        </main>
      )}

      {browserBridge && browserHandoff && handoffBanner(browserHandoff, browserMounted) && (
        <BrowserHandoffBanner
          kind={handoffBanner(browserHandoff, browserMounted)!}
          onOpen={openBrowserForHandoff}
          onHandBack={() => void browserBridge.handBack(browserHandoff.paneId)}
        />
      )}
      {/* After every header: the window's drag regions are laid in document order, so the grip and the
          button, which are no-drag, are only clickable where no later header drags over them. */}
      {sidebarLayout.open ? (
        <SidebarGrip
          width={sidebarWidth}
          onWidthChange={sidebarLayout.changeWidth}
          onWidthCommit={sidebarLayout.commitWidth}
          onWidthReset={sidebarLayout.resetWidth}
          onResizingChange={sidebarLayout.setResizing}
        />
      ) : (
        <SidebarReveal onToggle={toggleSidebarByClick} />
      )}
      {renderToasts("column")}
      {searchOpen && (
        <GlobalSearchDialog
          query={searchQuery}
          onQueryChange={setSearchQuery}
          {...(globalSearch ? { search: globalSearch } : {})}
          actions={searchActions}
          onPickAction={runSearchAction}
          onClose={() => setSearchOpen(false)}
          onPick={(target) => {
            // a terminal agent's hit is a row of its chat view: open that, not its terminal
            const picked = sessions.find((session) => session.id === target.sessionId);
            if (picked && runsInTerminal(picked) && picked.surfaces?.includes("chat"))
              setAgentSurfaces((current) => ({ ...current, [picked.id]: "chat" }));
            // a title match names no message: it opens the session where it was left
            setRevealTarget(
              target.itemId === undefined
                ? null
                : { sessionId: target.sessionId, itemId: target.itemId },
            );
            selectSession(target.sessionId);
            setSearchOpen(false);
            setSearchQuery("");
          }}
        />
      )}
      {/* One modal at a time. A link that arrives during the first run's
          environment check waits until it closes: the session it starts needs
          what the check is reporting on. */}
      {newSessionRequest && !settingsOpen && (
        <NewSessionDialog
          key={newSessionRequest.serial}
          defaultWorkspace={connection.workspace}
          prefill={newSessionRequest.prefill}
          {...((newSessionRequest.choice ?? preferences.newSession) ? { choice: newSessionRequest.choice ?? preferences.newSession } : {})}
          agentDefaults={preferences.agents}
          terminalSessions={backend.terminalSessions === true}
          {...(listSessionRoots ? { loadWorkspaceChoices: listSessionRoots } : {})}
          onCancel={() => setNewSessionRequest(null)}
          onCreate={createSession}
        />
      )}
      {resumeOpen && (
        <ResumeSessionDialog
          sessions={historySessions}
          loading={historyLoading}
          error={historyError}
          busyId={resumingId}
          onClose={() => setResumeOpen(false)}
          onOpen={(sessionId) => void openHistorySession(sessionId)}
        />
      )}
      {handoffSource && (
        <HandoffDialog
          source={handoffSource}
          transcript={transcripts[handoffSource.id] ?? EMPTY_TRANSCRIPT}
          loadTranscript={loadHandoffTranscript}
          onCancel={() => setHandoffSource(null)}
          onHandoff={(target) => handoffSession(handoffSource, target)}
        />
      )}
      {settingsOpen && (
        <DeferredSettingsDialog
          connection={connection}
          thoughtsExpanded={preferences.thoughtsExpanded}
          onToggleThoughtsExpanded={toggleThoughtsExpanded}
          onClose={() => {
            setSettingsOpen(false);
            setSettingsTab("general");
            // Choices the dialog saves on change, such as the new-session default,
            // never pass through onSaved.
            void window.agentControlDesktop?.settings
              .getPreferences()
              .then(setPreferences)
              .catch(() => undefined);
          }}
          onSaved={(saved) => {
            setPreferences(saved);
            setConnection((current) => ({
              ...current,
              workspace: saved.workspace,
            }));
          }}
          updateStatus={updateStatus}
          updateBusy={updateBusy}
          updateError={updateError}
          onCheckUpdate={() => void checkForUpdate()}
          onInstallUpdate={() => void installUpdate()}
          initialTab={settingsTab}
          onLogin={onboardingBridge ? openLogin : undefined}
          projects={projectGroups.filter((group) => group.repository)}
          onOpenRemoteSession={openRemoteSession}
          onOpenRemoteFiles={openRemoteFiles}
        />
      )}
      {phoneSettingsOpen && (
        <PhoneSettingsSheet
          toolViewMode={conversationToolViewMode}
          onToolViewModeChange={changeDefaultAndCurrentToolViewMode}
          onClose={closePhoneSettings}
        />
      )}
      {(onboardingStep || loginOpen) && onboardingBridge && (
        <OnboardingView
          bridge={onboardingBridge}
          step={onboardingStep ?? "sign-in"}
          reentry={!onboardingStep}
          onClose={() => {
            setOnboardingStep(null);
            setLoginOpen(false);
            refreshNeedsSignIn();
          }}
          onStartConversation={() => {
            // first-run setup saved the agent new sessions open: the dialog starts on it
            const settingsBridge = window.agentControlDesktop?.settings;
            if (!settingsBridge) {
              openNewSessionDialog();
              return;
            }
            void settingsBridge
              .getPreferences()
              .then(setPreferences, () => undefined)
              .finally(() => openNewSessionDialog());
          }}
        />
      )}
      {/* Last, so it sits over every other dialog: ⌘/ works from wherever the user is. */}
      {shortcutsOpen && <ShortcutsDialog onClose={closeShortcuts} />}
    </div>
    </LoginHintContext.Provider>
  );
}

/** What a terminal agent's chat may do here: a view-only remote device sends and stops nothing. */
function agentCapabilities(session: AgentSession, viewOnly: boolean): SessionCapabilities {
  const capabilities = capabilitiesOf(session);
  return viewOnly ? { ...capabilities, send: false, cancel: false } : capabilities;
}

/**
 * The directory a file pane opens in. A remote pane lists the other machine, so a
 * local session's workspace is not a path there: open the remote session's own
 * workspace when that session runs on the same machine, and the machine's home
 * otherwise. A local pane keeps the session workspace it always had.
 */
export function filesPaneDirectory(
  pane: { directory?: string; machineId?: string },
  session: { workspace: string; machineId?: string },
): string | undefined {
  if (pane.directory) return pane.directory;
  if (!pane.machineId) return session.workspace;
  return session.machineId === pane.machineId ? session.workspace : undefined;
}
