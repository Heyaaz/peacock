import type { RemoteMachineSummary } from "../../shared/mesh-ipc";
import { ThemisMark, ThemisWordmark } from "./themis-mark";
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
  TranscriptItem,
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
import { useWorkerCleanup } from "./use-worker-cleanup";
import { TerminalSessionPane } from "./terminal-session-pane";
import { TerminalApprovalDock } from "./terminal-approval-dock";
import { TerminalChatComposer } from "./terminal-chat-composer";
import { TrustPromptCard } from "./trust-prompt-card";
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
import { cancelHoldingQueue } from "./composer-session";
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
  DeferredHandoffDialog,
  DeferredInboxView,
  DeferredOnboardingView,
  DeferredParallelView,
  DeferredPhoneSettingsSheet,
  DeferredProjectList,
  DeferredRemoteTerminalPane,
  DeferredRepoView,
  DeferredOmpModelsDialog,
  DeferredSettingsDialog,
} from "./deferred-views";
import type { ModelSettingsChange, ModelSettingsScope, ModelSettingsSnapshot } from "../../shared/model-settings";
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
import { LoginHintContext } from "./login-hint";
import type { OnboardingStep } from "../../shared/onboarding";
import { useComposerCallbacks } from "./use-composer-callbacks";
import { usePreferenceToggles } from "./use-preference-toggles";
import { readPhoneToolViewMode } from "./phone-settings";
import { delegationBoardOf, useDelegations } from "./use-delegations";
import { DelegationStrip } from "./delegation-strip";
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
import { SubagentStrip, SubagentsPanel, TurnStatusLine } from "./turn-status";
import { LiveSubagentToolsContext, NO_LIVE_SUBAGENT_TOOLS } from "./live-subagent-tools";
import { OpenFileLinkContext, pathInWorkspace } from "./markdown-link";
import { resolveTerminalFilePath } from "../doriterm/terminal/file-links";
import { focusComposerInput } from "./composer-focus";
import { RepeatedCallChip } from "./repeated-call-chip";
import { detectRepeatedCalls, type RepeatedCall } from "./repeated-calls";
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
import { useUndeliveredAlert } from "./use-undelivered-alert";
import { useSidebarLayout } from "./use-sidebar-layout";
import type { ParallelDesktopBridge } from "../../shared/parallel-ipc";
import {
  ALL_PROJECTS_ID,
} from "./project-model";
import type { RepoDesktopBridge } from "../../shared/repo-ipc";
import { QuestionBanner } from "./question-card";
import { ApprovalDock } from "./approval-dock";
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
} from "../../shared/agent-contract";
import {
  DEFAULT_DESKTOP_INTEGRATION,
} from "../../shared/desktop-integration";
import type { NewSessionPrefill } from "../../shared/settings-ipc";
import type { NewSessionChoice } from "../../shared/agent-contract";
import type { AppUpdateStatus } from "../../shared/app-update";
import { EmptyWorkspaceAgents } from "./empty-workspace-agents";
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

const MAX_MOUNTED_TERMINALS = 3;
const MAX_PREWARMED_TERMINALS = 1;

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
const EMPTY_APPROVALS: Extract<TranscriptItem, { kind: "tool" }>[] = [];
const EMPTY_QUESTIONS: Extract<TranscriptItem, { kind: "question" }>[] = [];

type PendingApprovalList = Extract<TranscriptItem, { kind: "tool" }>[];
type PendingQuestionList = Extract<TranscriptItem, { kind: "question" }>[];

interface TranscriptSignalsCache {
  transcript: readonly TranscriptItem[];
  pendingApprovals: PendingApprovalList;
  pendingQuestionCards: PendingQuestionList;
  repeatedCall: RepeatedCall | null;
}

function isPlainTranscriptItem(item: TranscriptItem): boolean {
  return (
    item.kind !== "tool" &&
    item.kind !== "question" &&
    !(item.kind === "message" && item.role === "user")
  );
}

function sameTranscriptPrefix(
  left: readonly TranscriptItem[],
  right: readonly TranscriptItem[],
  count: number,
): boolean {
  for (let index = count - 1; index >= 0; index -= 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function transcriptSignalsUnchanged(
  previous: readonly TranscriptItem[],
  next: readonly TranscriptItem[],
): boolean {
  if (previous === next) return true;
  if (next.length === previous.length && next.length > 0) {
    const last = next.length - 1;
    return (
      isPlainTranscriptItem(previous[last]!) &&
      isPlainTranscriptItem(next[last]!) &&
      sameTranscriptPrefix(previous, next, last)
    );
  }
  if (next.length === previous.length + 1) {
    return (
      isPlainTranscriptItem(next[previous.length]!) &&
      sameTranscriptPrefix(previous, next, previous.length)
    );
  }
  return false;
}

function sameTranscriptItemRefs<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function sameRepeatedCall(left: RepeatedCall | null, right: RepeatedCall | null): boolean {
  if (left === right) return true;
  if (!left || !right) return false;
  return (
    left.tool === right.tool &&
    left.count === right.count &&
    left.summary === right.summary &&
    left.polling === right.polling
  );
}

function deriveTranscriptSignals(
  previous: TranscriptSignalsCache | null,
  transcript: readonly TranscriptItem[],
): TranscriptSignalsCache {
  if (previous && transcriptSignalsUnchanged(previous.transcript, transcript)) {
    return {
      transcript,
      pendingApprovals: previous.pendingApprovals,
      pendingQuestionCards: previous.pendingQuestionCards,
      repeatedCall: previous.repeatedCall,
    };
  }
  const rawApprovals = pendingToolApprovals(transcript);
  const rawQuestions = pendingQuestions(transcript);
  const rawRepeated = detectRepeatedCalls(transcript);
  const nextApprovals =
    rawApprovals.length === 0
      ? EMPTY_APPROVALS
      : previous && sameTranscriptItemRefs(previous.pendingApprovals, rawApprovals)
        ? previous.pendingApprovals
        : rawApprovals;
  const nextQuestions =
    rawQuestions.length === 0
      ? EMPTY_QUESTIONS
      : previous && sameTranscriptItemRefs(previous.pendingQuestionCards, rawQuestions)
        ? previous.pendingQuestionCards
        : rawQuestions;
  const nextRepeated =
    previous && sameRepeatedCall(previous.repeatedCall, rawRepeated)
      ? previous.repeatedCall
      : rawRepeated;
  return {
    transcript,
    pendingApprovals: nextApprovals,
    pendingQuestionCards: nextQuestions,
    repeatedCall: nextRepeated,
  };
}

export default function App() {
  const language = useLanguage();
  const backend = useAgentBackend();
  const remoteStatus = useRemoteStatus(backend);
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
    sessionId?: string;
    rootLabel?: string;
  }>({ open: false });
  const [subagentsOpen, setSubagentsOpen] = useState(false);
  const [launcherOpen, setLauncherOpen] = useState(false);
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
  const [modelsDialogFor, setModelsDialogFor] = useState<string | null>(null);
  const modelSettingsSeen = useRef(new Map<string, ModelSettingsSnapshot>());
  const keepModelSettings = useCallback((sessionId: string, scope: ModelSettingsScope, snapshot: ModelSettingsSnapshot) => {
    const seen = modelSettingsSeen.current;
    seen.delete(sessionId + ":" + scope);
    seen.set(sessionId + ":" + scope, snapshot);
    if (seen.size > 20) seen.delete(seen.keys().next().value!);
    return snapshot;
  }, []);
  const seenModelSettings = useCallback(
    (scope: ModelSettingsScope) => (modelsDialogFor ? modelSettingsSeen.current.get(modelsDialogFor + ":" + scope) : undefined),
    [modelsDialogFor],
  );
  const loadModelSettings = useCallback(
    (scope: ModelSettingsScope) =>
      modelsDialogFor && backend.getModelSettings
        ? backend.getModelSettings(modelsDialogFor, scope).then((snapshot) => keepModelSettings(modelsDialogFor, scope, snapshot))
        : Promise.reject(new Error("no model settings")),
    [backend, keepModelSettings, modelsDialogFor],
  );
  const updateModelSettings = useCallback(
    (change: ModelSettingsChange, scope?: ModelSettingsScope) =>
      modelsDialogFor && backend.updateModelSettings
        ? backend
            .updateModelSettings(modelsDialogFor, change, scope)
            .then((snapshot) => keepModelSettings(modelsDialogFor, scope ?? "session", snapshot))
        : Promise.reject(new Error("no model settings")),
    [backend, keepModelSettings, modelsDialogFor],
  );
  const switchDialogModel = useCallback(
    (value: string) => (modelsDialogFor ? backend.setSessionConfig(modelsDialogFor, "model", value) : Promise.resolve()),
    [backend, modelsDialogFor],
  );
  const openModelsDialog = useCallback(() => setModelsDialogFor(selectedIdRef.current), []);
  const closeModelsDialog = useCallback(() => setModelsDialogFor(null), []);
  const [treeDialogFor, setTreeDialogFor] = useState<string | null>(null);
  const loadSessionTree = useCallback(
    () => (treeDialogFor && backend.getSessionTree ? backend.getSessionTree(treeDialogFor) : Promise.resolve([])),
    [backend, treeDialogFor],
  );
  const closeTreeDialog = useCallback(() => setTreeDialogFor(null), []);

  const [newSessionRequest, setNewSessionRequest] = useState<{
    prefill?: NewSessionPrefill;
    choice?: NewSessionChoice;
    serial: number;
  } | null>(null);
  const [sentRequestToken, setSentRequestToken] = useState(0);
  const [resumeOpen, setResumeOpen] = useState(false);
  const [handoffSource, setHandoffSource] = useState<AgentSession | null>(null);
  const [historySessions, setHistorySessions] = useState<HistorySession[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [appError, setAppError] = useState("");
  const [appNotice, setAppNotice] = useState("");
  const dismissAppError = useCallback(() => setAppError(""), []);
  const dismissAppNotice = useCallback(() => setAppNotice(""), []);
  useNoticeLifetime(appNotice, dismissAppNotice);
  useUndeliveredAlert(setAppError);
  const shownNotices = routeAppMessages(appError, appNotice);
  useNoticeLifetime(shownNotices.error || (shownNotices.noticeIsError ? appError : ""), dismissAppError);
  const exportSessionHtml = useCallback(
    (session: AgentSession) => {
      if (!backend.exportSessionHtml) return;
      void backend.exportSessionHtml(session.id).catch((error: unknown) => setAppError(humanErrorMessage(error)));
    },
    [backend],
  );
  const sessionLinkRef = useRef<{ listed: boolean; waiting?: string }>({
    listed: false,
  });
  const [navOpen, setNavOpen] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(
    ALL_PROJECTS_ID,
  );
  const [centerView, setCenterView] = useState<CenterView>("conversation");
  const [parallelGroupId, setParallelGroupId] = useState<string | null>(null);
  const [surface, setSurface] = useState<"chat" | "terminal">("chat");
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [agentSurfaces, setAgentSurfaces] = useState<Record<string, SessionSurface>>({});
  const [agentTerminalShown, setAgentTerminalShown] = useState<string | null>(null);
  const surfaceRef = useRef(surface);
  const [preferences, setPreferences] = useState<AgentControlPreferences>({
    workspace: "",
    workspaceLabel: t("내 작업 공간"),
    modelPreset: DEFAULT_MODEL_PRESET,
    permissionHandling: "prompt",
    agents: {},
    thoughtsExpanded: false,
    toolViewMode: window.agentControlDesktop?.settings ? "reasoning" : readPhoneToolViewMode(),
    notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES,
    desktopIntegration: DEFAULT_DESKTOP_INTEGRATION,
    language: getLanguage(),
    runningSubmission: "queue",
  });
  const preferencesRef = useRef(preferences);
  const [appUpdate, setAppUpdate] = useState<AppUpdateStatus | null>(null);
  const [installingAppUpdate, setInstallingAppUpdate] = useState(false);
  useEffect(() => {
    preferencesRef.current = preferences;
  }, [preferences]);
  const pendingSessions = useRef(new Map<string, Promise<AgentSession>>());
  const selectedIdRef = useRef<string | null>(null);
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

  const forgetSessions = useCallback((sessionIds: ReadonlySet<string>): void => {
    setSessions((current) => {
      const remaining = current.filter((session) => !sessionIds.has(session.id));
      setSelectedId((selected) =>
        selected !== null && sessionIds.has(selected) ? (remaining[0]?.id ?? null) : selected,
      );
      return remaining;
    });
    setTranscripts((current) => {
      const next = { ...current };
      for (const sessionId of sessionIds) delete next[sessionId];
      return next;
    });
    for (const sessionId of sessionIds) transcriptRevisionsRef.current.delete(sessionId);
  }, []);
  const forgetSession = useCallback(
    (sessionId: string): void => forgetSessions(new Set([sessionId])),
    [forgetSessions],
  );
  const { forgetDeletedSession, reclaimWorkers } = useWorkerCleanup(backend, forgetSessions, setAppNotice, setAppError);

  const selectSession = useCallback((sessionId: string): void => {
    navigationGenerationRef.current += 1;
    setSelectedId(sessionId);
    setNavOpen(false);
    setFindOpen(false);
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
    const read = meshBridge.listMachines
      ? meshBridge.listMachines()
      : meshBridge.getState().then((state) => state.machines);
    void read
      .then((machines) => setMeshMachines(machines))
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
  const noteTurnNudge = useTurnNudges(sessions);
  const onTurnCompleted = useCallback((sessionId: string) => {
    noteTurnNudge(sessionId);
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
    forgetSession: forgetDeletedSession,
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
  const machineConnection = useMachineConnection(window.agentControlDesktop?.mesh, [
    centerView === "conversation" ? selectedSession?.machineId : undefined,
    filesPane.open ? filesPane.machineId : undefined,
  ]);
  const connectionNotice = machineConnection.notice;
  const terminalRuntime = selectedSession ? runsInTerminal(selectedSession) : false;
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
  const rpcChat =
    selectedSession?.runtime === "omp-rpc" || selectedSession?.runtime === "antigravity-acp"
      ? selectedSession
      : null;
  const ompChat = selectedSession?.runtime === "omp-rpc" ? selectedSession : null;
  const gjcChat = selectedSession?.runtime === "gjc" && selectedSession.agentKind === "gjc";
  const liveSubagentToolKey = (ompChat?.liveStatus?.subagents ?? [])
    .flatMap((agent) => ((agent.status === "running" || agent.status === "waiting") && agent.toolItemId ? [agent.toolItemId] : []))
    .join("\n");
  const liveSubagentTools = useMemo(
    () => (liveSubagentToolKey ? new Set(liveSubagentToolKey.split("\n")) : NO_LIVE_SUBAGENT_TOOLS),
    [liveSubagentToolKey],
  );
  const gjcOffline = runtimeUnavailable && (!selectedSession || selectedSession.runtime === "gjc");
  const selectedCapabilities = selectedSession ? capabilitiesOf(selectedSession) : null;
  const selectedSessionId = terminalRuntime || !selectedCapabilities?.goal ? undefined : selectedSession?.id;
  const gitSessionId = !selectedCapabilities?.git ? undefined : selectedSession?.id;
  const agentEntry = agentChat ? agentCatalogEntry(agentChat.agentKind ?? "claude") : null;
  const agentSurface =
    agentChat && agentEntry
      ? agentTerminalReachable
        ? (agentSurfaces[agentChat.id] ?? agentEntry.defaultSurface)
        : "chat"
      : null;
  const viewSurface = agentSurface ?? (rpcChat ? "chat" : surface);
  const currentTerminalId =
    terminalSession?.id ??
    (agentChat && (agentSurface === "terminal" || agentTerminalShown === agentChat.id)
      ? agentChat.id
      : undefined);
  const [terminalWindowIds, setTerminalWindowIds] = useState<string[]>([]);
  const terminalWindow = currentTerminalId
    ? [...terminalWindowIds.filter((id) => id !== currentTerminalId), currentTerminalId].slice(
        -MAX_MOUNTED_TERMINALS,
      )
    : terminalWindowIds;
  useEffect(() => {
    if (!currentTerminalId) return;
    setTerminalWindowIds((current) => {
      if (current.at(-1) === currentTerminalId) return current;
      return [...current.filter((id) => id !== currentTerminalId), currentTerminalId].slice(
        -MAX_MOUNTED_TERMINALS,
      );
    });
  }, [currentTerminalId]);
  const prewarmedTerminalsRef = useRef(false);
  useEffect(() => {
    if (prewarmedTerminalsRef.current) return;
    const workers = new Set(delegationBoardOf(backend)?.list().map((record) => record.sessionId));
    const ids = sessions
      .filter(
        (session) =>
          runsInTerminal(session) &&
          !session.machineId &&
          !workers.has(session.id) &&
          (session.agentKind ?? "shell") !== "shell",
      )
      .slice(0, MAX_PREWARMED_TERMINALS)
      .map((session) => session.id);
    if (ids.length === 0) return;
    prewarmedTerminalsRef.current = true;
    setTerminalWindowIds((current) => {
      const merged = [...current];
      for (const id of ids) if (!merged.includes(id)) merged.push(id);
      return merged.slice(-MAX_MOUNTED_TERMINALS);
    });
  }, [backend, sessions]);
  const mountedTerminals = terminalWindow
    .map((id) => sessions.find((session) => session.id === id))
    .filter((session): session is AgentSession => session !== undefined);
  const setViewSurface = useCallback(
    (next: SessionSurface): void => {
      if (!agentChat) {
        setSurface(next);
        return;
      }
      if (agentSurface === "terminal") setAgentTerminalShown(agentChat.id);
      setAgentSurfaces((current) => ({ ...current, [agentChat.id]: next }));
    },
    [agentChat, agentSurface],
  );
  const selectedSessionStatus = selectedSession?.status;
  const selectedSessionRef = useRef(selectedSession);
  selectedSessionRef.current = selectedSession;
  selectedIdRef.current = selectedId;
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

  useEffect(() => {
    const selectedId = chatId;
    if (!selectedId) return;
    let active = true;
    const read = initialPageReadsRef.current.get(selectedId);
    void Promise.resolve(read)
      .catch(() => undefined)
      .then(() => {
        if (!active || selectedSessionRef.current?.runtime === "omp-rpc") return;
        void backend.refreshSessionContext?.(selectedId).catch(() => undefined);
      });
    return () => {
      active = false;
    };
  }, [backend, chatId]);

  const { goal, setGoal, goalRescheduleRef, goalBusySessionId, setGoalBusySessionId } = useGoal(
    backend,
    selectedIdRef,
    selectedSessionId,
    selectedSessionStatus,
  );

  const liveSubagents = useLiveSubagents(backend, selectedSessionId, inspectorOpen);
  const ompSubagents = useLiveSubagents(backend, ompChat?.id, subagentsOpen);

  const { toggleInbox, openInbox, inboxCount } = useInbox(
    backend,
    selectedId,
    centerView,
    selectedSession,
    sessions,
    setNavOpen,
    setCenterView,
  );

  const viewedSessionId = selectedSession?.id ?? selectedId ?? null;
  useEffect(() => {
    const bridge = window.agentControlDesktop?.settings;
    if (!bridge) return;
    void bridge.setViewedSession(viewedSessionId).catch(() => undefined);
  }, [viewedSessionId]);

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

  const turnEnds = useTurnEnds(selectedSession?.id, selectedSessionStatus);
  const selectedGit = useGitStatus(backend, gitSessionId, turnEnds);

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

  const repoBridge: RepoDesktopBridge | null =
    window.agentControlDesktop?.repo ?? null;
  const parallelBridge: ParallelDesktopBridge | null =
    window.agentControlDesktop?.parallel ?? null;
  const parallelGroups = useParallelGroups(parallelBridge);
  const sessionGrouping = useSessionGrouping();
  const delegationBoard = delegationBoardOf(backend);
  const delegations = useDelegations(delegationBoard, setAppError, { readOnly: viewOnlyDevice });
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
    meshMachines,
    delegations?.conductorOf,
  );

  const selectedTranscript = selectedId
    ? (transcripts[selectedId] ?? EMPTY_TRANSCRIPT)
    : EMPTY_TRANSCRIPT;
  const selectedDeliveryAttempts = selectedId
    ? messageDeliveryTrackerRef.current!.snapshot(selectedId)
    : [];
  const sendToolDecision = useCallback(
    (toolId: string, optionId: string, comment?: string, rule?: { prefix: string }) =>
      backend
        .resolveToolCall(toolId, { optionId, ...(comment ? { comment } : {}), ...(rule ? { rule } : {}) })
        .then(
          () => true,
          (error: unknown) => {
            setAppError(humanErrorMessage(error));
            return false;
          },
        ),
    [backend],
  );
  const resolveToolCall = useCallback(
    (toolId: string, optionId: string, comment?: string, rule?: { prefix: string }) => {
      void sendToolDecision(toolId, optionId, comment, rule);
    },
    [sendToolDecision],
  );
  const sendQuestionAnswer = useCallback(
    (sessionId: string, gateId: string, submission: QuestionSubmission, idempotencyKey: string) =>
      backend.answerQuestion(sessionId, gateId, submission, idempotencyKey).then(
        () => true,
        (error: unknown) => {
          setAppError(humanErrorMessage(error));
          return false;
        },
      ),
    [backend],
  );
  const answerQuestion = useCallback(
    (gateId: string, submission: QuestionSubmission, idempotencyKey: string) => {
      if (!selectedId) return;
      void sendQuestionAnswer(selectedId, gateId, submission, idempotencyKey);
    },
    [sendQuestionAnswer, selectedId],
  );
  const transcriptSignalsRef = useRef<TranscriptSignalsCache | null>(null);
  const { pendingApprovals, pendingQuestionCards, repeatedCall } = useMemo(() => {
    const next = deriveTranscriptSignals(transcriptSignalsRef.current, selectedTranscript);
    transcriptSignalsRef.current = next;
    return next;
  }, [selectedTranscript]);
  const activeApprovalId =
    viewSurface === "chat"
      ? (pendingApprovals.find((tool) => tool.id === focusedApprovalId) ?? pendingApprovals[0])?.id
      : undefined;
  const composerWrapRef = useRef<HTMLDivElement>(null);
  const composerHandleRef = useRef<ComposerHandle>(null);

  const waitingCards = useMemo(
    () => waitingCardIds(pendingApprovals, pendingQuestionCards),
    [pendingApprovals, pendingQuestionCards],
  );
  const { onBrowserCovers, onInspectorCovers, onLauncherCovers, onFilesCovers } = useCoveringPanels({
    sessionId: chatId ?? undefined,
    waiting: waitingCards,
    closeBrowser: () => setBrowserOpen(false),
    closeInspector: () => setInspectorOpen(false),
    closeLauncher: () => setLauncherOpen(false),
    closeFiles: () => setFilesPane((current) => ({ ...current, open: false })),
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
    onModelMenuOpen,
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
  const selectedWorkspace = selectedSession?.workspace;
  const isRpcChat = Boolean(rpcChat);
  const composerWorkspaces = useMemo(
    () =>
      isRpcChat
        ? recentWorkspaces.filter((workspace) => workspace !== selectedWorkspace)
        : recentWorkspaces,
    [isRpcChat, recentWorkspaces, selectedWorkspace],
  );

  const newSessionRequestRef = useRef(newSessionRequest);
  newSessionRequestRef.current = newSessionRequest;

  const openNewSessionDialog = useCallback(
    (prefill?: NewSessionPrefill, choice?: NewSessionChoice): void => {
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

  const defaultNewSessionInput = useCallback(
    async (workspace: string, worktreeRoot?: string): Promise<NewSessionInput> => {
      const remembered = preferencesRef.current.newSession;
      const listAgents = window.agentControlDesktop?.terminal?.listAgents;
      let choice: NewSessionChoice = { agentKind: "gjc", surface: "chat" };
      if (backend.terminalSessions && typeof listAgents === "function") {
        try {
          choice = initialChoice(await listAgents(), remembered);
        } catch {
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

  const listSessionRoots = useMemo(
    () => (backend.listSessionRoots ? () => backend.listSessionRoots!() : undefined),
    [backend],
  );
  const listStartableAgents = useMemo(
    () => (backend.listStartableAgents ? () => backend.listStartableAgents!() : undefined),
    [backend],
  );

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
        await cancelHoldingQueue(sessionId, async () => backend.cancelRun(await resolveSessionId(sessionId)));
      } catch (error) {
        setAppError(humanErrorMessage(error));
        throw error;
      }
    },
    [backend, resolveSessionId],
  );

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

  const { sendMessage, retryMessageDelivery, dismissMessageDelivery, retryLastRequest } = useSendMessage({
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
  const inboxRequests = useMemo(
    () => ({ read: loadHandoffTranscript, resolveTool: sendToolDecision, answerQuestion: sendQuestionAnswer }),
    [loadHandoffTranscript, sendToolDecision, sendQuestionAnswer],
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
    if (backend.remoteAccess) {
      setPhoneSettingsOpen(true);
      return;
    }
    setSettingsOpen(true);
  }, [backend]);
  const openHostSettings = useCallback(() => {
    if (backend.remoteAccess) {
      setAppNotice(t("설정은 Themis 데스크톱 앱에서 열 수 있습니다."));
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
  const resumeSelectedSession = useCallback(() => {
    const id = selectedIdRef.current;
    if (id) void handlersRef.current.resumeSession(id);
  }, []);
  const openResumePickerStable = useCallback(() => {
    handlersRef.current.openResumePicker();
  }, []);
  const changeProject = useCallback((projectId: string) => {
    setSelectedProjectId(projectId);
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
    const question = current.askSide ? sideQuestionText(input) : undefined;
    if (question !== undefined) {
      current.askSide?.(session.id, question);
      return Promise.resolve(undefined);
    }
    return current.sendMessage(session.id, input);
  }, []);
  const submitReview = useCallback(
    (sessionId: string, text: string): void | Promise<ReviewSendResult> => {
      const target = sessionsRef.current.find((session) => session.id === sessionId) ?? null;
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

  const emptyCommandExamples = (
    ompChat
      ? [can.compactSession && "/compact", can.sessionConfig && "/model"]
      : rpcChat
        ? [can.sessionConfig && "/model"]
        : [can.compactSession && "/compact", can.resumeSession && "/resume"]
  )
    .filter(Boolean)
    .join(", ");

  const chatShown = !terminalSession && viewSurface === "chat";
  const sideChatOffered = Boolean(askSideBackend && !agentChat && selectedCapabilities?.sideQuestion);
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
  const openSessionFilesPanel = useCallback((session: { id: string; workspace: string }): void => {
    setLauncherOpen(false);
    setBrowserOpen(false);
    setFilesPane({ open: true, sessionId: session.id, rootLabel: directoryName(session.workspace) });
  }, []);
  const linkSessionId = selectedSession?.id;
  const linkWorkspace = selectedSession?.workspace;
  const linkMachineId = selectedSession?.machineId;
  const linkMachineName = selectedSession?.machineName;
  const openTranscriptFile = useMemo(() => {
    if (linkSessionId === undefined || linkWorkspace === undefined) return null;
    if (window.agentControlDesktop?.mesh)
      return (path: string): void => {
        setLauncherOpen(false);
        openFilePathInViewer(
          resolveTerminalFilePath(path, linkWorkspace),
          linkWorkspace,
          linkMachineId,
          linkMachineName,
        );
      };
    if (!backend.readSessionFile || !backend.listSessionFiles || linkMachineId) return null;
    return (path: string): void => {
      setLauncherOpen(false);
      setBrowserOpen(false);
      setFilesPane({
        open: true,
        sessionId: linkSessionId,
        rootLabel: directoryName(linkWorkspace),
        filePath: pathInWorkspace(path, linkWorkspace),
      });
    };
  }, [backend, linkMachineId, linkMachineName, linkSessionId, linkWorkspace, openFilePathInViewer]);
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
  const showPanelList = useCallback((): void => {
    closeSidePanels();
    setLauncherOpen(true);
  }, [closeSidePanels]);
  const launcherActions: Omit<PanelLauncherProps, "onClose"> =
    selectedSession
      ? {
          ...(window.agentControlDesktop?.browserPane ? { onOpenBrowser: openBrowserPanel } : {}),
          ...(window.agentControlDesktop?.mesh
            ? {
                onOpenFiles: () =>
                  openFilesPanel(selectedSession.workspace, terminalSession?.machineId, terminalSession?.machineName),
              }
            :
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
  if (launcherOpen && (sidePanelsShown || !panelListOffered)) setLauncherOpen(false);
  const togglePanels = useCallback((): void => {
    if (launcherShown || sidePanelsShown) {
      closeSidePanels();
      setLauncherOpen(false);
    } else setLauncherOpen(true);
  }, [closeSidePanels, launcherShown, sidePanelsShown]);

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
                if (agentChat || !composerHandleRef.current?.focusForSteer()) focusComposerInput(root);
              },
            }
          : {})}
      />
    );
  })();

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

  const delegationStrip = (conductorSessionId: string, placement: "composer" | "terminal" = "composer") =>
    delegationBoard ? (
      <DelegationStrip
        key={`delegation:${conductorSessionId}`}
        board={delegationBoard}
        conductorSessionId={conductorSessionId}
        sessions={sessions}
        readOnly={viewOnlyDevice}
        placement={placement}
        onOpenSession={selectSession}
        onError={setAppError}
      />
    ) : null;

  const terminalSessionPanes = mountedTerminals.map((session) => {
    const agentTerminal = runsInTerminal(session) && session.surfaces?.includes("chat") === true;
    const active =
      !gjcOffline &&
      centerView === "conversation" &&
      (agentTerminal
        ? agentChat?.id === session.id && agentSurface === "terminal"
        : terminalSession?.id === session.id);
    return (
      <div
        key={session.id}
        className="terminal-session-slot"
        data-active={active ? "true" : "false"}
        data-agent-terminal-slot={agentTerminal ? "true" : undefined}
        aria-hidden={!active}
        inert={!active ? true : undefined}
      >
        {agentTerminal ? (
          <TerminalView
            key={session.id}
            session={session.id}
            cwd={session.workspace}
            active={active}
            hidden={false}
            toasts={active ? renderToasts("pane") : undefined}
          />
        ) : backend.remoteTerminals && (session.agentKind ?? "shell") === "shell" ? (
          <DeferredRemoteTerminalPane
            session={session}
            bridge={backend.remoteTerminals}
            toasts={active ? renderToasts("pane") : undefined}
          />
        ) : (
          <TerminalSessionPane
            session={session}
            visible={active}
            toasts={active ? renderToasts("pane") : undefined}
            footer={
              active ? (
                <>
                  {delegationStrip(session.id, "terminal")}
                  {session.agentKind === "codex" && !remoteViewOnly ? (
                    <TerminalApprovalDock
                      sessionId={session.id}
                      waiting={session.status === "waiting"}
                      read={loadHandoffTranscript}
                      onResolveTool={resolveToolCall}
                      agentName={sessionAgentName(session)}
                      projectLabel={directoryName(session.workspace)}
                      sessionTitle={session.title}
                    />
                  ) : null}
                </>
              ) : undefined
            }
            git={active ? selectedGit : null}
            changedFiles={active && Boolean(selectedCapabilities?.git)}
            diffOpen={active && diffOpen}
            splitEnabled={Boolean(backend.terminalSessions && window.agentControlDesktop?.terminal)}
            panelsOpen={active && (launcherShown || sidePanelsShown)}
            {...(active && (panelListOffered || launcherShown || sidePanelsShown)
              ? { onTogglePanels: togglePanels }
              : {})}
            onOpenUrl={active && window.agentControlDesktop?.browserPane ? openBrowserUrl : undefined}
            onOpenFilePath={
              active && window.agentControlDesktop?.mesh
                ? (filePath) =>
                    openFilePathInViewer(
                      filePath,
                      session.workspace,
                      session.machineId,
                      session.machineName,
                    )
                : undefined
            }
            extraPanel={
              !active
                ? undefined
                : browserOpen ? (
                    <ResizableSidePanel key="browser" kind="browser">
                      <DeferredBrowserPane
                        initialUrl={browserUrl}
                        machineId={session.machineId}
                        onClose={() => setBrowserOpen(false)}
                        {...(panelListOffered ? { onBack: showPanelList } : {})}
                        onMountedChange={setBrowserMounted}
                        dismissedResult={dismissedHelpResult}
                        onDismissResult={dismissHelpResult}
                      />
                    </ResizableSidePanel>
                  ) : filesPane.open ? (
                    <ResizableSidePanel key="files" kind="files">
                      <DeferredFileViewerPane
                        machineId={filesPane.machineId}
                        machineLabel={filesPane.machineLabel}
                        {...(sessionFileSource ? { source: sessionFileSource } : {})}
                        initialDirectory={sessionFileSource ? undefined : filesPaneDirectory(filesPane, session)}
                        initialFilePath={filesPane.filePath}
                        connectionLost={machineConnection.isLost(filesPane.machineId)}
                        onClose={() => setFilesPane({ open: false })}
                        {...(panelListOffered ? { onBack: showPanelList } : {})}
                      />
                    </ResizableSidePanel>
                  ) : launcherShown ? (
                    <ResizableSidePanel key="launcher" kind="launcher">
                      <PanelLauncher {...launcherActions} onClose={closeLauncher} />
                    </ResizableSidePanel>
                  ) : undefined
            }
            panel={
              active ? (
                <DiffPanel
                  session={session}
                  backend={backend}
                  diff={diff}
                  loading={diffLoading}
                  onRefresh={() => void refreshDiff()}
                  onClose={() => setDiffOpen(false)}
                  refreshKey={followedReads + turnEnds}
                  scope={diffScope}
                  onScopeChange={setDiffScope}
                  onSubmitReview={remoteViewOnly || !selectedCapabilities?.send ? undefined : submitReview}
                  {...(panelListOffered ? { onBack: showPanelList } : {})}
                />
              ) : undefined
            }
          />
        )}
        {agentTerminal && active ? delegationStrip(session.id, "terminal") : null}
      </div>
    );
  });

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
        {...(delegations ? { delegations } : {})}
        {...(delegationBoardOf(backend)?.reclaimWorkers && !viewOnlyDevice
          ? { onReclaimWorkers: reclaimWorkers }
          : {})}
      />

      {connectionNotice && (
        <MachineConnectionBanner
          notice={connectionNotice}
          onReconnect={() => void machineConnection.reconnect(connectionNotice.machineId)}
        />
      )}

      <div className="workspace-surface">
      {terminalSessionPanes}
      {gjcOffline ? (
        <main className="workspace workspace--empty workspace--offline">
          <span className="workspace-empty__mark">
            <ThemisMark />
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
          requests={viewOnlyDevice ? undefined : inboxRequests}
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
      ) : terminalSession ? null : selectedSession ? (
        <LiveSubagentToolsContext.Provider value={liveSubagentTools}>
        <OpenFileLinkContext.Provider value={openTranscriptFile}>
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
              data-chat-view={preferences.toolViewMode}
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
                onDismissDelivery={dismissMessageDelivery}
                sentRequestToken={sentRequestToken}
                requestSummaries={requestSummariesBySession[selectedSession.id]}
                onRevealRequest={revealTranscriptItem}
                turnSession={{
                  status: selectedSession.status,
                  phase: selectedSession.phase,
                  retrying:
                    selectedSession.status === "running" && selectedSession.retry !== undefined,
                }}
                retry={selectedSession.retry}
                onControlRetry={backend.controlRetry ? controlSelectedRetry : undefined}
                retryNow={selectedSession.capabilities?.retryNow !== false}
                compacting={selectedSession.phase === "compacting"}
                thoughtsExpanded={preferences.thoughtsExpanded}
                onToggleThoughtsExpanded={toggleThoughtsExpanded}
                toolViewMode={preferences.toolViewMode}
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
                    ?
                      { workspace: selectedSession.workspace, recentWorkspaces: [selectedSession.workspace] }
                    : {
                        workspace: selectedSession.workspace,
                        modelDisplay:
                          selectedSession.modelDisplay ??
                          (() => {
                            const model = composerConfigOptions.find((option) => option.category === "model");
                            return model?.options?.find((choice) => choice.value === model.currentValue)?.name ??
                              (model?.currentValue !== undefined ? String(model.currentValue) : undefined);
                          })(),
                        modelPending: true,
                        ...(emptyCommandExamples ? { commandExamples: emptyCommandExamples } : {}),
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
                  {chatShown ? delegationStrip(agentChat.id) : null}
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
                  {backend.answerTrust && agentChat.trustPrompt && !remoteViewOnly && (
                    <TrustPromptCard
                      key={agentChat.trustPrompt.id}
                      prompt={agentChat.trustPrompt}
                      onAnswer={(decision) => backend.answerTrust!(agentChat.id, agentChat.trustPrompt!.id, decision)}
                    />
                  )}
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
                    remote={backend.remoteAccess !== undefined}
                    trustAsked={Boolean(backend.answerTrust && agentChat.trustPrompt && !remoteViewOnly)}
                  />
                  </>
                ) : (
                <>
                {ompChat && !subagentsPanelShown && (selectedSession.liveStatus?.subagents || selectedSession.liveStatus?.jobs) && (
                  <SubagentStrip
                    subagents={selectedSession.liveStatus.subagents ?? []}
                    jobs={selectedSession.liveStatus.jobs ?? []}
                    {...(chatShown ? { onOpen: openSubagentsPanel } : {})}
                  />
                )}
                {chatShown ? delegationStrip(selectedSession.id) : null}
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
                {modelsDialogFor === selectedSession.id && (
                  <DeferredOmpModelsDialog
                    load={loadModelSettings}
                    update={updateModelSettings}
                    cached={seenModelSettings}
                    agentLabel={gjcChat ? "GJC" : "omp"}
                    onSwitchModel={!gjcChat && !remoteViewOnly && can.sessionConfig ? switchDialogModel : undefined}
                    onClose={closeModelsDialog}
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
                  workspaces={composerWorkspaces}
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
                  onOpenModels={(ompChat || gjcChat) && !remoteViewOnly && backend.getModelSettings ? openModelsDialog : undefined}
                  onCycleThinking={can.cycleThinking ? onComposerCycleThinking : undefined}
                  onCommandPaletteOpen={onCommandPaletteOpen}
                  onModelMenuOpen={ompChat && !remoteViewOnly ? onModelMenuOpen : undefined}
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
            {!agentChat && terminalMounted && !rpcChat && (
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
                jobs={selectedSession.liveStatus?.jobs ?? []}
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
              <ResizableSidePanel kind="files" onOverlayChange={onFilesCovers}>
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
              </ResizableSidePanel>
            )}
            {launcherShown && (
              <ResizableSidePanel kind="launcher" onOverlayChange={onLauncherCovers}>
                <PanelLauncher {...launcherActions} onClose={closeLauncher} />
              </ResizableSidePanel>
            )}
          </div>
        </main>
        </OpenFileLinkContext.Provider>
        </LiveSubagentToolsContext.Provider>
      ) : (
        <main
          className={`workspace workspace--empty${browserOpen && browserBridge ? " workspace--with-browser" : ""}`}
        >
          <div className="workspace-empty__room">
            <span className="workspace-empty__mark">
              <ThemisMark />
            </span>
            <ThemisWordmark className="workspace-empty__wordmark" />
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
      </div>

      {browserBridge && browserHandoff && handoffBanner(browserHandoff, browserMounted) && (
        <BrowserHandoffBanner
          kind={handoffBanner(browserHandoff, browserMounted)!}
          onOpen={openBrowserForHandoff}
          onHandBack={() => void browserBridge.handBack(browserHandoff.paneId)}
        />
      )}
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
            const picked = sessions.find((session) => session.id === target.sessionId);
            if (picked && runsInTerminal(picked) && picked.surfaces?.includes("chat"))
              setAgentSurfaces((current) => ({ ...current, [picked.id]: "chat" }));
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
      {newSessionRequest && !settingsOpen && (
        <NewSessionDialog
          key={newSessionRequest.serial}
          defaultWorkspace={connection.workspace}
          prefill={newSessionRequest.prefill}
          {...((newSessionRequest.choice ?? preferences.newSession) ? { choice: newSessionRequest.choice ?? preferences.newSession } : {})}
          agentDefaults={preferences.agents}
          terminalSessions={backend.terminalSessions === true}
          offersOrchestrator={delegations !== undefined && !viewOnlyDevice}
          {...(listSessionRoots ? { loadWorkspaceChoices: listSessionRoots } : {})}
          {...(listStartableAgents ? { loadAgentChoices: listStartableAgents } : {})}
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
        <DeferredHandoffDialog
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
          onToolViewModeChange={changeToolViewMode}
          onClose={() => {
            setSettingsOpen(false);
            setSettingsTab("general");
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
        <DeferredPhoneSettingsSheet
          toolViewMode={preferences.toolViewMode}
          onToolViewModeChange={changeToolViewMode}
          onClose={closePhoneSettings}
          {...(delegations?.setAutoWake &&
          selectedSession &&
          (selectedSession.orchestrator === true || delegations.conductors.has(selectedSession.id))
            ? {
                autoWake: {
                  sessionId: selectedSession.id,
                  title: sessionTitleText(selectedSession.title),
                  delegations,
                },
              }
            : {})}
        />
      )}
      {(onboardingStep || loginOpen) && onboardingBridge && (
        <DeferredOnboardingView
          bridge={onboardingBridge}
          step={onboardingStep ?? "sign-in"}
          reentry={!onboardingStep}
          onClose={() => {
            setOnboardingStep(null);
            setLoginOpen(false);
            refreshNeedsSignIn();
          }}
          onStartConversation={() => {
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
      {shortcutsOpen && <ShortcutsDialog onClose={closeShortcuts} />}
    </div>
    </LoginHintContext.Provider>
  );
}

function agentCapabilities(session: AgentSession, viewOnly: boolean): SessionCapabilities {
  const capabilities = capabilitiesOf(session);
  return viewOnly ? { ...capabilities, send: false, cancel: false } : capabilities;
}

export function filesPaneDirectory(
  pane: { directory?: string; machineId?: string },
  session: { workspace: string; machineId?: string },
): string | undefined {
  if (pane.directory) return pane.directory;
  if (!pane.machineId) return session.workspace;
  return session.machineId === pane.machineId ? session.workspace : undefined;
}
