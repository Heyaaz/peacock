import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
  AgentEvent,
  AgentSession,
  AgentControlPreferences,
  BackendConnection,
  CreateSessionInput,
  ForkSessionInput,
  GjcDesktopBridge,
  MessageInput,
  QuestionSubmission,
  ArtifactContent,
  DiffSnapshot,
  EffectiveRuntimeState,
  SettingsDesktopBridge,
  ToolDecision,
  ToolViewMode,
  TranscriptPageRequest,
  ManagementDesktopBridge,
  McpServerInput,
  NotificationPreferences,
  UiLanguage,
  AgentKindId,
  AgentPreferences,
  NewSessionChoice,
  RuntimeModeId,
} from "../shared/agent-contract.js";
import type { HandoffSessionInput } from "../shared/provider-handoff.js";
import type { UsageReportQuery } from "../shared/usage-report.js";
import type { ProductivityDesktopBridge } from "../shared/productivity-ipc.js";
import { OMP_ACCOUNTS_IPC, type OmpAccountsDesktopBridge, type OmpLoginAnswer, type OmpLoginEvent } from "../shared/omp-accounts.js";
import { MODEL_USAGE_IPC, type ModelUsageDesktopBridge } from "../shared/model-usage.js";
import type { DesktopIntegrationPreferences } from "../shared/desktop-integration.js";
import type { GjcSettingChange } from "../shared/gjc-settings.js";
import type { ProjectSettings } from "../shared/project-settings.js";
import type {
  RemoteDesktopBridge,
  RemotePermission,
} from "../shared/remote-protocol.js";
import {
  BROWSER_PANE_IPC,
  MESH_IPC,
  type BrowserPaneBounds,
  type BrowserPaneCommand,
  type BrowserPaneDesktopBridge,
  type BrowserPaneState,
  type MeshDesktopBridge,
  type OpenRemoteTerminalInput,
} from "../shared/mesh-ipc.js";
import { REMOTE_IPC } from "../shared/remote-ipc.js";
import type {
  AutomationDesktopBridge,
  AutomationInput,
} from "../shared/automation-ipc.js";
import { GJC_IPC, type GjcEventStreamDescriptor } from "../shared/gjc-ipc.js";
import {
  DESKTOP_IPC,
  SETTINGS_IPC,
  type SessionShortcut,
} from "../shared/settings-ipc.js";
import { DESKTOP_SERVICES_IPC as SERVICES_IPC } from "../shared/desktop-services-ipc.js";
import { PRODUCTIVITY_IPC } from "../shared/productivity-ipc.js";
import { AUTOMATION_IPC } from "../shared/automation-ipc.js";
import { WATCH_IPC } from "../shared/watch-ipc.js";
import type {
  PullWatchInput,
  WatchDelivery,
  WatchDesktopBridge,
  WatchDigestCadence,
  WatchFeedbackInput,
  WatchMute,
  WatchState,
} from "../shared/watch-ipc.js";
import { REPO_IPC } from "../shared/repo-ipc.js";
import {
  QUICK_INPUT_IPC,
  type QuickInputDesktopBridge,
  type QuickInputSubmission,
} from "../shared/quick-input.js";
import {
  ONBOARDING_IPC,
  type OnboardingDesktopBridge,
  type OnboardingEvent,
} from "../shared/onboarding.js";
import type { RepoDesktopBridge } from "../shared/repo-ipc.js";
import { PARALLEL_IPC } from "../shared/parallel-ipc.js";
import type {
  ParallelDesktopBridge,
  ParallelStartInput,
} from "../shared/parallel-ipc.js";
import type { ParallelGroup } from "../shared/parallel-run.js";
import {
  TERMINAL_IPC,
  type TerminalAttentionEvent,
  type TerminalDesktopBridge,
  type TerminalExitEvent,
  type TerminalOutputEvent,
  type TerminalSessionCreateInput,
  type TerminalStartRequest,
} from "../shared/terminal-ipc.js";

/**
 * The desktop event stream.
 *
 * Runtime events do not travel over IPC any more: the main process serves them from a
 * loopback HTTP response as Server-Sent Events, and this preload is its only client. The
 * window keeps calling `onEvent` exactly as it did, so nothing above the bridge knows the
 * delivery changed.
 *
 * The fetch lives here instead of in the renderer because the renderer's Content
 * Security Policy forbids every network destination (`connect-src 'none'`), while a
 * sandboxed preload runs in an isolated world whose requests are not subject to the
 * document's policy. The stream is authenticated with a per-process secret that main
 * hands out over the authorized `GJC_IPC.eventStream` channel.
 *
 * A frame can also be a resync notice. The server's replay buffer is bounded, so a window
 * whose cursor fell out of it is told a gap exists rather than being left to believe its
 * view is complete. The notice is logged: this window rebuilds state through the ordinary
 * IPC reads, and there is no snapshot call to refresh from here.
 */
const DESKTOP_STREAM_RETRY_MS = 1000;
const DESKTOP_STREAM_MAX_RETRY_MS = 15_000;

const eventListeners = new Set<(event: AgentEvent) => void>();
let eventStreamEndpoint: Promise<GjcEventStreamDescriptor | null> | undefined;
/** The one attach/read/retry loop, so two subscribers can never open two streams. */
let eventStreamTask: Promise<void> | undefined;
let eventStreamAbort: AbortController | undefined;
let eventStreamRetryMs = DESKTOP_STREAM_RETRY_MS;
let eventStreamAttached = false;
let eventStreamLastId = 0;

function eventStreamDescriptor(): Promise<GjcEventStreamDescriptor | null> {
  eventStreamEndpoint = ipcRenderer
    .invoke(GJC_IPC.eventStream)
    .then((value: unknown) => {
      const candidate = value as Partial<GjcEventStreamDescriptor> | null;
      if (
        !candidate ||
        typeof candidate.port !== "number" ||
        typeof candidate.token !== "string"
      ) {
        console.error("Desktop event stream discovery returned an invalid descriptor");
        return null;
      }
      return {
        port: candidate.port,
        token: candidate.token,
        seq: typeof candidate.seq === "number" ? candidate.seq : 0,
      };
    })
    .catch((error) => {
      console.error("Unable to discover desktop event stream", error);
      return null;
    });
  return eventStreamEndpoint;
}

function startEventStream(): void {
  if (eventStreamTask) return;
  eventStreamTask = runEventStream().finally(() => {
    eventStreamTask = undefined;
  });
}

function stopEventStream(): void {
  eventStreamRetryMs = DESKTOP_STREAM_RETRY_MS;
  eventStreamAbort?.abort();
  eventStreamAbort = undefined;
}

/**
 * Attaches once and keeps re-attaching while the window has listeners.
 *
 * Each attempt reads from the last frame this window saw, so a stream that dropped is
 * resumed instead of restarted, and the server answers with the frames in between.
 */
async function runEventStream(): Promise<void> {
  for (;;) {
    if (eventListeners.size === 0) return;
    const descriptor = await eventStreamDescriptor();
    if (!descriptor) {
      const wait = eventStreamRetryMs;
      eventStreamRetryMs = Math.min(wait * 2, DESKTOP_STREAM_MAX_RETRY_MS);
      await new Promise((resolve) => setTimeout(resolve, wait));
      continue;
    }
    if (!eventStreamAttached) {
      // The first attach reads from the cursor main took when this window was created, so
      // an event published while the document was still loading is delivered rather than
      // lost; a reload starts from the current position instead of replaying history.
      eventStreamLastId = descriptor.seq;
      eventStreamAttached = true;
    }
    const controller = new AbortController();
    eventStreamAbort = controller;
    // An incomplete SSE frame belongs to this response only. Replaying it into
    // the next response can corrupt an otherwise complete replayed frame.
    let pending = "";
    try {
      const response = await fetch(
        `http://127.0.0.1:${descriptor.port}/events?since=${eventStreamLastId}`,
        {
          headers: { Authorization: `Bearer ${descriptor.token}` },
          cache: "no-store",
          signal: controller.signal,
        },
      );
      if (!response.ok || !response.body)
        throw new Error(`the event stream answered ${response.status}`);
      eventStreamRetryMs = DESKTOP_STREAM_RETRY_MS;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        pending = dispatchEventFrames(pending);
      }
    } catch (error) {
      if (!controller.signal.aborted)
        console.error("Desktop event stream failed", error);
    } finally {
      // Drop the truncated tail when this particular connection ends.
      pending = "";
      if (eventStreamAbort === controller) eventStreamAbort = undefined;
    }
    if (eventListeners.size === 0) return;
    const wait = eventStreamRetryMs;
    eventStreamRetryMs = Math.min(wait * 2, DESKTOP_STREAM_MAX_RETRY_MS);
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** Frames are separated by a blank line; the trailing partial frame is kept. */
function dispatchEventFrames(pending: string): string {
  let rest = pending;
  for (;;) {
    const separator = rest.indexOf("\n\n");
    if (separator === -1) return rest;
    handleEventFrame(rest.slice(0, separator));
    rest = rest.slice(separator + 2);
  }
}

function handleEventFrame(frame: string): void {
  let id: number | undefined;
  let name = "";
  const data: string[] = [];
  for (const line of frame.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    const value =
      separator === -1 ? "" : line.slice(separator + 1).replace(/^ /u, "");
    if (field === "id") {
      const parsed = Number.parseInt(value, 10);
      if (Number.isInteger(parsed) && parsed >= 0) id = parsed;
    } else if (field === "event") name = value;
    else if (field === "data") data.push(value);
  }
  if (id !== undefined) eventStreamLastId = id;
  if (data.length === 0) return;
  if (name === "resync") {
    void resyncAfterReplayGap();
    return;
  }
  let event: AgentEvent;
  try {
    event = JSON.parse(data.join("\n")) as AgentEvent;
  } catch (error) {
    console.error("Desktop event stream delivered an unreadable frame", error);
    return;
  }
  for (const listener of [...eventListeners]) {
    try {
      listener(event);
    } catch (error) {
      // One broken listener must not end the stream for the others.
      console.error("Desktop event listener failed", error);
    }
  }
}

/**
 * Sessions the renderer is actually showing or holding in its transcript cache.
 *
 * A replay gap used to read every session's transcript. The cache keeps three,
 * so the rest of that work was discarded. Unset means the renderer has not
 * reported a cache yet, and the gap still reads every session.
 */
let watchedTranscriptIds: ReadonlySet<string> | undefined;
let watchedTranscriptKey: string | undefined;

async function resyncAfterReplayGap(): Promise<void> {
  try {
    const sessions = (await ipcRenderer.invoke(GJC_IPC.listSessions)) as AgentSession[];
    const watched = watchedTranscriptIds;
    for (const session of sessions) {
      for (const listener of [...eventListeners]) {
        try {
          listener({ type: "session.updated", session });
        } catch (error) {
          console.error("Desktop event listener failed during resync", error);
        }
      }
      if (watched && !watched.has(session.id)) continue;
      for (const listener of [...eventListeners]) {
        try {
          listener({ type: "transcript.invalidated", sessionId: session.id });
        } catch (error) {
          console.error("Desktop event listener failed during resync", error);
        }
      }
    }
  } catch (error) {
    console.error("Desktop event stream resync failed", error);
    let connection: BackendConnection;
    try {
      connection = (await ipcRenderer.invoke(
        GJC_IPC.getConnection,
      )) as BackendConnection;
    } catch (connectionError) {
      console.error("Unable to read connection state after event resync failure", connectionError);
      connection = {
        state: "error",
        backend: "gjc",
        label: "GJC",
        detail: "Unable to resynchronize desktop events",
        workspace: "",
      };
    }
    const failed: BackendConnection = {
      ...connection,
      state: "error",
      detail: `Unable to resynchronize desktop events: ${String(error)}`,
    };
    for (const listener of [...eventListeners]) {
      try {
        listener({ type: "connection.updated", connection: failed });
      } catch (listenerError) {
        console.error("Desktop event listener failed during resync", listenerError);
      }
    }
  }
}

const gjc: GjcDesktopBridge = Object.freeze({
  getConnection: () => ipcRenderer.invoke(GJC_IPC.getConnection),
  listSessions: () => ipcRenderer.invoke(GJC_IPC.listSessions),
  createSession: (input: CreateSessionInput) =>
    ipcRenderer.invoke(GJC_IPC.createSession, input),
  handoffSession: (input: HandoffSessionInput) =>
    ipcRenderer.invoke(GJC_IPC.handoffSession, input),
  forkSession: (input: ForkSessionInput) =>
    ipcRenderer.invoke(GJC_IPC.forkSession, input),
  renameSession: (sessionId: string, title: string) =>
    ipcRenderer.invoke(GJC_IPC.renameSession, sessionId, title),
  resumeSession: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.resumeSession, sessionId),
  listHistorySessions: () => ipcRenderer.invoke(GJC_IPC.listHistorySessions),
  openHistorySession: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.openHistorySession, sessionId),
  confirmSessionRemoval: (sessionId: string, action: "delete" | "hide") =>
    ipcRenderer.invoke(GJC_IPC.confirmSessionRemoval, sessionId, action),
  deleteSession: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.deleteSession, sessionId),
  hideSession: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.hideSession, sessionId),
  getTranscript: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.getTranscript, sessionId),
  getTranscriptPage: (sessionId: string, request?: TranscriptPageRequest) =>
    ipcRenderer.invoke(GJC_IPC.getTranscriptPage, sessionId, request),
  getTranscriptChanges: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.getTranscriptChanges, sessionId),
  getTranscriptRevision: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.getTranscriptRevision, sessionId),
  watchTranscripts: (sessionIds: readonly string[]) => {
    const key = sessionIds.join("\0");
    if (key === watchedTranscriptKey) return;
    watchedTranscriptKey = key;
    watchedTranscriptIds = new Set(sessionIds);
    void ipcRenderer
      .invoke(GJC_IPC.watchTranscripts, [...sessionIds])
      .catch(() => undefined);
  },
  refreshSessionContext: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.refreshSessionContext, sessionId),
  setSessionConfig: (sessionId: string, configId: string, value: string) =>
    ipcRenderer.invoke(GJC_IPC.setSessionConfig, sessionId, configId, value),
  cycleThinking: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.cycleThinking, sessionId),
  askSideQuestion: (sessionId: string, question: string) =>
    ipcRenderer.invoke(GJC_IPC.askSideQuestion, sessionId, question),
  suggestNextInput: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.suggestNextInput, sessionId),
  controlRetry: (sessionId: string, action: "now" | "abort") =>
    ipcRenderer.invoke(GJC_IPC.controlRetry, sessionId, action),
  compactSession: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.compactSession, sessionId),
  getContextBreakdown: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.getContextBreakdown, sessionId),
  cancelSubagent: (sessionId: string, subagentId: string) =>
    ipcRenderer.invoke(GJC_IPC.cancelSubagent, sessionId, subagentId),
  steerSubagent: (sessionId: string, subagentId: string, message: string) =>
    ipcRenderer.invoke(GJC_IPC.steerSubagent, sessionId, subagentId, message),
  getSubagentMessages: (sessionId: string, subagentId: string) =>
    ipcRenderer.invoke(GJC_IPC.getSubagentMessages, sessionId, subagentId),
  promoteQueuedMessage: (sessionId: string, text: string) =>
    ipcRenderer.invoke(GJC_IPC.promoteQueuedMessage, sessionId, text),
  removeQueuedMessage: (sessionId: string, text: string, mode: "steer" | "followUp") =>
    ipcRenderer.invoke(GJC_IPC.removeQueuedMessage, sessionId, text, mode),
  setRuntimeMode: (sessionId: string, mode: RuntimeModeId, enabled: boolean) =>
    ipcRenderer.invoke(GJC_IPC.setRuntimeMode, sessionId, mode, enabled),
  getSessionStats: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.getSessionStats, sessionId),
  exportSessionHtml: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.exportSessionHtml, sessionId),
  getSessionTree: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.getSessionTree, sessionId),
  navigateSessionTree: (sessionId: string, entryId: string) =>
    ipcRenderer.invoke(GJC_IPC.navigateSessionTree, sessionId, entryId),
  abortUserShell: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.abortUserShell, sessionId),
  queueFollowUp: (sessionId: string, input: MessageInput) =>
    ipcRenderer.invoke(GJC_IPC.queueFollowUp, sessionId, input),
  listQueuedMessages: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.listQueuedMessages, sessionId),
  flushQueuedNow: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.flushQueuedNow, sessionId),
  steerSession: (sessionId: string, input: MessageInput) =>
    ipcRenderer.invoke(GJC_IPC.steerSession, sessionId, input),
  sendMessage: (sessionId: string, input: MessageInput) =>
    ipcRenderer.invoke(GJC_IPC.sendMessage, sessionId, input),
  cancelRun: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.cancelRun, sessionId),
  resolveToolCall: (toolId: string, decision: ToolDecision) =>
    ipcRenderer.invoke(GJC_IPC.resolveToolCall, toolId, decision),
  answerQuestion: (
    sessionId: string,
    gateId: string,
    submission: QuestionSubmission,
    idempotencyKey: string,
  ) =>
    ipcRenderer.invoke(
      GJC_IPC.answerQuestion,
      sessionId,
      gateId,
      submission,
      idempotencyKey,
    ),
  listPendingQuestions: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.listPendingQuestions, sessionId),
  markSessionRead: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.markSessionRead, sessionId),
  getDiff: (sessionId: string, options?: { scope: import("../shared/turn-diff.js").DiffScope }) =>
    (options
      ? ipcRenderer.invoke(GJC_IPC.getDiff, sessionId, options)
      : ipcRenderer.invoke(GJC_IPC.getDiff, sessionId)) as Promise<DiffSnapshot>,
  readArtifact: (sessionId: string, artifactId: string) =>
    ipcRenderer.invoke(
      GJC_IPC.readArtifact,
      sessionId,
      artifactId,
    ) as Promise<ArtifactContent>,
  previewFile: (sessionId: string, filePath: string) =>
    ipcRenderer.invoke(GJC_IPC.previewFile, sessionId, filePath),
  listWorkspaceFiles: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.listWorkspaceFiles, sessionId),
  attachWorkspaceFiles: (sessionId: string, paths: string[]) =>
    ipcRenderer.invoke(GJC_IPC.attachWorkspaceFiles, sessionId, paths),
  getGoal: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.getGoal, sessionId),
  operateGoal: (
    sessionId: string,
    operation: import("../shared/agent-contract.js").GoalOperation,
  ) => ipcRenderer.invoke(GJC_IPC.operateGoal, sessionId, operation),
  endWorkflow: (sessionId: string, skill: string) =>
    ipcRenderer.invoke(GJC_IPC.endWorkflow, sessionId, skill),
  listSubagents: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.listSubagents, sessionId),
  refreshRuntimeState: (sessionId: string) =>
    ipcRenderer.invoke(
      GJC_IPC.refreshRuntimeState,
      sessionId,
    ) as Promise<EffectiveRuntimeState>,
  reconnect: () => ipcRenderer.invoke(GJC_IPC.reconnect),
  getGitStatus: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.getGitStatus, sessionId),
  stageFiles: (sessionId: string, paths: string[]) =>
    ipcRenderer.invoke(GJC_IPC.stageFiles, sessionId, paths),
  unstageFiles: (sessionId: string, paths: string[]) =>
    ipcRenderer.invoke(GJC_IPC.unstageFiles, sessionId, paths),
  commitChanges: (sessionId: string, message: string) =>
    ipcRenderer.invoke(GJC_IPC.commitChanges, sessionId, message),
  pushChanges: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.pushChanges, sessionId),
  findPullRequest: (sessionId: string) =>
    ipcRenderer.invoke(GJC_IPC.findPullRequest, sessionId),
  createPullRequest: (
    sessionId: string,
    input: import("../shared/pull-request.js").PullRequestInput,
  ) => ipcRenderer.invoke(GJC_IPC.createPullRequest, sessionId, input),
  onEvent: (listener: (event: AgentEvent) => void) => {
    eventListeners.add(listener);
    startEventStream();
    return () => {
      if (!eventListeners.delete(listener)) return;
      if (eventListeners.size === 0) stopEventStream();
    };
  },
});

const settings: SettingsDesktopBridge = Object.freeze({
  getPreferences: () => ipcRenderer.invoke(SETTINGS_IPC.getPreferences),
  chooseWorkspace: (currentPath: string) =>
    ipcRenderer.invoke(SETTINGS_IPC.chooseWorkspace, currentPath),
  inspectWorkspace: (workspace: string) =>
    ipcRenderer.invoke(SETTINGS_IPC.inspectWorkspace, workspace),
  isNativeFile: (file: File) => Boolean(webUtils.getPathForFile(file)),
  prepareImages: (files: File[]) =>
    ipcRenderer.invoke(SETTINGS_IPC.prepareImages, files.map((file) => ({
      path: webUtils.getPathForFile(file), name: file.name, type: file.type, size: file.size,
    }))),
  prepareFiles: (files: File[]) =>
    ipcRenderer.invoke(SETTINGS_IPC.prepareFiles, files.map((file) => ({
      path: webUtils.getPathForFile(file), name: file.name, type: file.type, size: file.size,
    }))),
  discardAttachments: (tokens: string[]) =>
    ipcRenderer.invoke(SETTINGS_IPC.discardAttachments, tokens),
  setWorkspaceLabel: (label: string) =>
    ipcRenderer.invoke(SETTINGS_IPC.setWorkspaceLabel, label),
  setThoughtsExpanded: (expanded: boolean) =>
    ipcRenderer.invoke(SETTINGS_IPC.setThoughtsExpanded, expanded),
  setToolViewMode: (mode: ToolViewMode) =>
    ipcRenderer.invoke(SETTINGS_IPC.setToolViewMode, mode),
  setNotificationPreferences: (preferences: NotificationPreferences) =>
    ipcRenderer.invoke(
      SETTINGS_IPC.setNotificationPreferences,
      preferences,
    ),
  setDesktopIntegration: (preferences: DesktopIntegrationPreferences) =>
    ipcRenderer.invoke(SETTINGS_IPC.setDesktopIntegration, preferences),
  setLanguage: (language: UiLanguage) =>
    ipcRenderer.invoke(SETTINGS_IPC.setLanguage, language),
  setViewedSession: (sessionId: string | null) =>
    ipcRenderer.invoke(SETTINGS_IPC.setViewedSession, sessionId),
  setRunningSubmission: (value: "queue" | "steer") =>
    ipcRenderer.invoke(SETTINGS_IPC.setRunningSubmission, value),
  setNewSession: (value: NewSessionChoice | null) =>
    ipcRenderer.invoke(SETTINGS_IPC.setNewSession, value),
  setAgentPreferences: (agentKind: AgentKindId, value: AgentPreferences) =>
    ipcRenderer.invoke(SETTINGS_IPC.setAgentPreferences, agentKind, value),
  savePreferences: (preferences: AgentControlPreferences) =>
    ipcRenderer.invoke(SETTINGS_IPC.savePreferences, preferences),
  checkGjcUpdate: () => ipcRenderer.invoke(SETTINGS_IPC.checkGjcUpdate),
  installGjcUpdate: () => ipcRenderer.invoke(SETTINGS_IPC.installGjcUpdate),
  confirm: (message: string, detail?: string) =>
    ipcRenderer.invoke(SETTINGS_IPC.confirm, message, detail),
  getAppUpdateStatus: () => ipcRenderer.invoke(SETTINGS_IPC.getAppUpdateStatus),
  checkAppUpdate: () => ipcRenderer.invoke(SETTINGS_IPC.checkAppUpdate),
  installAppUpdate: () => ipcRenderer.invoke(SETTINGS_IPC.installAppUpdate),
  checkEnvironment: () => ipcRenderer.invoke(SETTINGS_IPC.checkEnvironment),
  listGjcSettings: () => ipcRenderer.invoke(SETTINGS_IPC.listGjcSettings),
  applyGjcSettings: (changes: GjcSettingChange[]) => ipcRenderer.invoke(SETTINGS_IPC.applyGjcSettings, changes),
  listCommandRules: () => ipcRenderer.invoke(SETTINGS_IPC.listCommandRules),
  removeCommandRule: (root: string, prefix: string) =>
    ipcRenderer.invoke(SETTINGS_IPC.removeCommandRule, root, prefix),
  listProjectSettings: () => ipcRenderer.invoke(SETTINGS_IPC.listProjectSettings),
  setProjectSettings: (projectPath: string, settings: ProjectSettings) =>
    ipcRenderer.invoke(SETTINGS_IPC.setProjectSettings, projectPath, settings),
  environmentCheckDue: () => ipcRenderer.invoke(SETTINGS_IPC.environmentCheckDue),
  quickInputShortcutStatus: () =>
    ipcRenderer.invoke(SETTINGS_IPC.quickInputShortcutStatus),
  getSystemInfo: () => ipcRenderer.invoke(SETTINGS_IPC.getSystemInfo),
  revealDataFolder: () => ipcRenderer.invoke(SETTINGS_IPC.revealDataFolder),
});
const management: ManagementDesktopBridge = Object.freeze({
  getSnapshot: (w: string) =>
    ipcRenderer.invoke(SERVICES_IPC.management.getSnapshot, w),
  addMcpServer: (w: string, i: McpServerInput) =>
    ipcRenderer.invoke(SERVICES_IPC.management.addMcpServer, w, i),
  removeMcpServer: (w: string, s: "user" | "project", n: string) =>
    ipcRenderer.invoke(SERVICES_IPC.management.removeMcpServer, w, s, n),
  setPluginEnabled: (w: string, n: string, e: boolean) =>
    ipcRenderer.invoke(SERVICES_IPC.management.setPluginEnabled, w, n, e),
  installPlugin: (w: string, target: string, scope: "user" | "project") =>
    ipcRenderer.invoke(SERVICES_IPC.management.installPlugin, w, target, scope),
  uninstallPlugin: (w: string, n: string) =>
    ipcRenderer.invoke(SERVICES_IPC.management.uninstallPlugin, w, n),
  getUsageReport: (w: string, q: UsageReportQuery) =>
    ipcRenderer.invoke(SERVICES_IPC.management.getUsageReport, w, q),
});
const productivity: ProductivityDesktopBridge = Object.freeze({
  previewLink: (url: string) =>
    ipcRenderer.invoke(PRODUCTIVITY_IPC.previewLink, url),
  searchTranscripts: (query: string, limit?: number) =>
    ipcRenderer.invoke(PRODUCTIVITY_IPC.searchTranscripts, query, limit),
  searchSessions: (query: string, limit?: number) =>
    ipcRenderer.invoke(PRODUCTIVITY_IPC.searchSessions, query, limit),
  rebuildSearch: () => ipcRenderer.invoke(PRODUCTIVITY_IPC.rebuildSearch),
});
/**
 * The project and repository surface.
 *
 * Every call here is read-only; the one exception is handing an https link to the
 * OS browser, which is why the main process validates that URL again on arrival.
 */
const repo: RepoDesktopBridge = Object.freeze({
  resolveProjects: (paths: string[]) =>
    ipcRenderer.invoke(REPO_IPC.resolveProjects, paths),
  readRepository: (root: string) =>
    ipcRenderer.invoke(REPO_IPC.readRepository, root),
  readGithub: (root: string) => ipcRenderer.invoke(REPO_IPC.readGithub, root),
  listIssues: (root: string) => ipcRenderer.invoke(REPO_IPC.listIssues, root),
  getIssue: (root: string, number: number) =>
    ipcRenderer.invoke(REPO_IPC.getIssue, root, number),
  listPulls: (root: string) => ipcRenderer.invoke(REPO_IPC.listPulls, root),
  getPull: (root: string, number: number) =>
    ipcRenderer.invoke(REPO_IPC.getPull, root, number),
  readFailedLog: (root: string, runIds: number[]) =>
    ipcRenderer.invoke(REPO_IPC.readFailedLog, root, runIds),
  openExternal: (url: string) => ipcRenderer.invoke(REPO_IPC.openExternal, url),
  revealFolder: (path: string) =>
    ipcRenderer.invoke(REPO_IPC.revealFolder, path),
});
const automations: AutomationDesktopBridge = Object.freeze({
  list: () => ipcRenderer.invoke(AUTOMATION_IPC.list),
  create: (input: AutomationInput) =>
    ipcRenderer.invoke(AUTOMATION_IPC.create, input),
  updateEnabled: (id: string, enabled: boolean) =>
    ipcRenderer.invoke(AUTOMATION_IPC.updateEnabled, { id, enabled }),
  delete: (id: string) => ipcRenderer.invoke(AUTOMATION_IPC.delete, id),
  listRuns: (automationId?: string) =>
    ipcRenderer.invoke(AUTOMATION_IPC.listRuns, automationId),
  runNow: (id: string) => ipcRenderer.invoke(AUTOMATION_IPC.runNow, id),
});
/** Pull request watches (#256); the main process does every read and keeps the files. */
const watch: WatchDesktopBridge = Object.freeze({
  read: () => ipcRenderer.invoke(WATCH_IPC.read),
  create: (input: PullWatchInput) => ipcRenderer.invoke(WATCH_IPC.create, input),
  remove: (id: string) => ipcRenderer.invoke(WATCH_IPC.remove, id),
  resume: (id: string) => ipcRenderer.invoke(WATCH_IPC.resume, id),
  setOptions: (id: string, options: { ci: boolean; reviews: boolean }) =>
    ipcRenderer.invoke(WATCH_IPC.setOptions, id, options),
  unmute: (id: string, mute: WatchMute) => ipcRenderer.invoke(WATCH_IPC.unmute, id, mute),
  setEnabled: (enabled: boolean) => ipcRenderer.invoke(WATCH_IPC.setEnabled, enabled),
  setDelivery: (id: string, delivery: WatchDelivery) => ipcRenderer.invoke(WATCH_IPC.setDelivery, id, delivery),
  setDigestCadence: (cadence: WatchDigestCadence) => ipcRenderer.invoke(WATCH_IPC.setDigestCadence, cadence),
  markSeen: (findingIds: string[]) => ipcRenderer.invoke(WATCH_IPC.markSeen, findingIds),
  feedback: (input: WatchFeedbackInput) => ipcRenderer.invoke(WATCH_IPC.feedback, input),
  dismiss: (findingId: string) => ipcRenderer.invoke(WATCH_IPC.dismiss, findingId),
  onChanged: (listener: (state: WatchState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: WatchState) => listener(state);
    ipcRenderer.on(WATCH_IPC.changed, wrapped);
    return () => ipcRenderer.removeListener(WATCH_IPC.changed, wrapped);
  },
});
const terminal: TerminalDesktopBridge = Object.freeze({
  start: (request: TerminalStartRequest) =>
    ipcRenderer.invoke(TERMINAL_IPC.start, request),
  write: (id: string, data: string) => {
    if (typeof data !== "string" || data.length === 0) return;
    ipcRenderer.send(TERMINAL_IPC.input, id, data);
  },
  resize: (id: string, cols: number, rows: number) => {
    ipcRenderer.send(TERMINAL_IPC.resize, id, cols, rows);
  },
  setPaused: (id: string, paused: boolean) => {
    ipcRenderer.send(TERMINAL_IPC.pause, id, paused);
  },
  dispose: (token: number) => ipcRenderer.invoke(TERMINAL_IPC.dispose, token),
  listSessions: () => ipcRenderer.invoke(TERMINAL_IPC.listSessions),
  createSession: (input: TerminalSessionCreateInput) =>
    ipcRenderer.invoke(TERMINAL_IPC.createSession, input),
  renameSession: (sessionId: string, title: string) =>
    ipcRenderer.invoke(TERMINAL_IPC.renameSession, sessionId, title),
  confirmSessionRemoval: (sessionId: string) =>
    ipcRenderer.invoke(TERMINAL_IPC.confirmSessionRemoval, sessionId),
  deleteSession: (sessionId: string) =>
    ipcRenderer.invoke(TERMINAL_IPC.deleteSession, sessionId),
  killBackground: () => ipcRenderer.invoke(TERMINAL_IPC.killBackground),
  listAgents: () => ipcRenderer.invoke(TERMINAL_IPC.listAgents),
  pathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
  savePastedImage: (mimeType: string, data: ArrayBuffer) =>
    ipcRenderer.invoke(TERMINAL_IPC.savePastedImage, mimeType, data),
  onOutput: (listener: (event: TerminalOutputEvent) => void) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      payload: TerminalOutputEvent,
    ) => {
      if (!payload || typeof payload.id !== "string" || typeof payload.data !== "string")
        return;
      listener(payload);
    };
    ipcRenderer.on(TERMINAL_IPC.output, wrapped);
    return () => ipcRenderer.removeListener(TERMINAL_IPC.output, wrapped);
  },
  onExit: (listener: (event: TerminalExitEvent) => void) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      payload: TerminalExitEvent,
    ) => {
      if (!payload || typeof payload.id !== "string" || typeof payload.exitCode !== "number")
        return;
      listener(payload);
    };
    ipcRenderer.on(TERMINAL_IPC.exit, wrapped);
    return () => ipcRenderer.removeListener(TERMINAL_IPC.exit, wrapped);
  },
  onAttention: (listener: (event: TerminalAttentionEvent) => void) => {
    const wrapped = (
      _event: Electron.IpcRendererEvent,
      payload: TerminalAttentionEvent,
    ) => {
      if (!payload || typeof payload.id !== "string" || typeof payload.state !== "string") return;
      listener(payload);
    };
    ipcRenderer.on(TERMINAL_IPC.attention, wrapped);
    return () => ipcRenderer.removeListener(TERMINAL_IPC.attention, wrapped);
  },
});
const quickInput: QuickInputDesktopBridge = Object.freeze({
  state: () => ipcRenderer.invoke(QUICK_INPUT_IPC.state),
  capture: () => ipcRenderer.invoke(QUICK_INPUT_IPC.capture),
  submit: (submission: QuickInputSubmission) =>
    ipcRenderer.invoke(QUICK_INPUT_IPC.submit, submission),
  dismiss: () => ipcRenderer.invoke(QUICK_INPUT_IPC.dismiss),
  openScreenRecordingSettings: () =>
    ipcRenderer.invoke(QUICK_INPUT_IPC.openScreenRecordingSettings),
  onShown: (listener: () => void) => {
    const wrapped = () => listener();
    ipcRenderer.on(QUICK_INPUT_IPC.shown, wrapped);
    return () => ipcRenderer.removeListener(QUICK_INPUT_IPC.shown, wrapped);
  },
});
const remote: RemoteDesktopBridge = Object.freeze({
  getState: () => ipcRenderer.invoke(REMOTE_IPC.getState),
  setEnabled: (enabled: boolean) =>
    ipcRenderer.invoke(REMOTE_IPC.setEnabled, enabled),
  setPort: (port: number) => ipcRenderer.invoke(REMOTE_IPC.setPort, port),
  issuePairingCode: (permission: RemotePermission) =>
    ipcRenderer.invoke(REMOTE_IPC.issuePairingCode, permission),
  clearPairingCode: () => ipcRenderer.invoke(REMOTE_IPC.clearPairingCode),
  setDevicePermission: (deviceId: string, permission: RemotePermission) =>
    ipcRenderer.invoke(REMOTE_IPC.setDevicePermission, deviceId, permission),
  revokeDevice: (deviceId: string) =>
    ipcRenderer.invoke(REMOTE_IPC.revokeDevice, deviceId),
  forgetDevice: (deviceId: string) =>
    ipcRenderer.invoke(REMOTE_IPC.forgetDevice, deviceId),
  refresh: () => ipcRenderer.invoke(REMOTE_IPC.refresh),
  setDeviceTerminal: (deviceId: string, enabled: boolean) =>
    ipcRenderer.invoke(REMOTE_IPC.setDeviceTerminal, deviceId, enabled),
  setTerminalMachine: (machineId: string, allowed: boolean) =>
    ipcRenderer.invoke(REMOTE_IPC.setTerminalMachine, machineId, allowed),
});
const parallel: ParallelDesktopBridge = Object.freeze({
  list: () => ipcRenderer.invoke(PARALLEL_IPC.list),
  agents: () => ipcRenderer.invoke(PARALLEL_IPC.agents),
  start: (input: ParallelStartInput) => ipcRenderer.invoke(PARALLEL_IPC.start, input),
  adopt: (groupId: string, attemptId: string) =>
    ipcRenderer.invoke(PARALLEL_IPC.adopt, groupId, attemptId),
  discard: (groupId: string) => ipcRenderer.invoke(PARALLEL_IPC.discard, groupId),
  cleanup: (groupId: string) => ipcRenderer.invoke(PARALLEL_IPC.cleanup, groupId),
  onChanged: (listener: (groups: ParallelGroup[]) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, groups: ParallelGroup[]) =>
      listener(groups);
    ipcRenderer.on(PARALLEL_IPC.changed, wrapped);
    return () => ipcRenderer.removeListener(PARALLEL_IPC.changed, wrapped);
  },
});
const onboarding: OnboardingDesktopBridge = Object.freeze({
  pendingStep: () => ipcRenderer.invoke(ONBOARDING_IPC.pendingStep),
  listAgents: () => ipcRenderer.invoke(ONBOARDING_IPC.listAgents),
  chooseAgent: (agentKind: AgentKindId) => ipcRenderer.invoke(ONBOARDING_IPC.chooseAgent, agentKind),
  needsSignIn: () => ipcRenderer.invoke(ONBOARDING_IPC.needsSignIn),
  installGjc: () => ipcRenderer.invoke(ONBOARDING_IPC.installGjc),
  signIn: (providerId: string) => ipcRenderer.invoke(ONBOARDING_IPC.signIn, providerId),
  answer: (text: string) => ipcRenderer.invoke(ONBOARDING_IPC.answer, text),
  cancelSignIn: () => ipcRenderer.invoke(ONBOARDING_IPC.cancelSignIn),
  dismiss: () => ipcRenderer.invoke(ONBOARDING_IPC.dismiss),
  onEvent: (listener: (event: OnboardingEvent) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, payload: OnboardingEvent) => {
      if (payload && typeof payload.type === "string") listener(payload);
    };
    ipcRenderer.on(ONBOARDING_IPC.event, wrapped);
    return () => ipcRenderer.removeListener(ONBOARDING_IPC.event, wrapped);
  },
});
// Main sends a gajae:// link once the document has loaded, which can be before the
// app has subscribed. The link waits here instead of being dropped.
let sessionShortcutListener: ((shortcut: SessionShortcut) => void) | undefined;
const unheardSessionShortcuts: SessionShortcut[] = [];
ipcRenderer.on(
  DESKTOP_IPC.sessionShortcut,
  (_event: Electron.IpcRendererEvent, shortcut: SessionShortcut) => {
    if (sessionShortcutListener) sessionShortcutListener(shortcut);
    else unheardSessionShortcuts.push(shortcut);
  },
);
const ompAccounts: OmpAccountsDesktopBridge = Object.freeze({
  listProviders: () => ipcRenderer.invoke(OMP_ACCOUNTS_IPC.listProviders),
  listAccounts: (providerId: string) => ipcRenderer.invoke(OMP_ACCOUNTS_IPC.listAccounts, providerId),
  login: (providerId: string) => ipcRenderer.invoke(OMP_ACCOUNTS_IPC.login, providerId),
  respond: (requestId: string, answer: OmpLoginAnswer) => ipcRenderer.invoke(OMP_ACCOUNTS_IPC.respond, requestId, answer),
  cancelLogin: () => ipcRenderer.invoke(OMP_ACCOUNTS_IPC.cancelLogin),
  logout: (providerId: string, credentialId: number) => ipcRenderer.invoke(OMP_ACCOUNTS_IPC.logout, providerId, credentialId),
  onLoginEvent: (listener: (event: OmpLoginEvent) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, loginEvent: OmpLoginEvent) => listener(loginEvent);
    ipcRenderer.on(OMP_ACCOUNTS_IPC.loginEvent, wrapped);
    return () => ipcRenderer.removeListener(OMP_ACCOUNTS_IPC.loginEvent, wrapped);
  },
});

const usage: ModelUsageDesktopBridge = Object.freeze({
  read: () => ipcRenderer.invoke(MODEL_USAGE_IPC.read),
});

const mesh: MeshDesktopBridge = Object.freeze({
  getState: () => ipcRenderer.invoke(MESH_IPC.getState),
  pairByLink: (input: { link: string; name?: string; relayUrl?: string; replace?: boolean }) =>
    ipcRenderer.invoke(MESH_IPC.pairByLink, input),
  lookupCode: (input: { code: string; relayUrl?: string }) =>
    ipcRenderer.invoke(MESH_IPC.lookupCode, input),
  pairByCode: (input: { code: string; fingerprint: string; name?: string; relayUrl?: string; replace?: boolean }) =>
    ipcRenderer.invoke(MESH_IPC.pairByCode, input),
  connectMachine: (machineId: string) => ipcRenderer.invoke(MESH_IPC.connectMachine, machineId),
  disconnectMachine: (machineId: string) => ipcRenderer.invoke(MESH_IPC.disconnectMachine, machineId),
  renameMachine: (machineId: string, name: string) => ipcRenderer.invoke(MESH_IPC.renameMachine, { machineId, name }),
  removeMachine: (machineId: string) => ipcRenderer.invoke(MESH_IPC.removeMachine, machineId),
  listTerminals: (machineId: string) => ipcRenderer.invoke(MESH_IPC.listTerminals, machineId),
  openRemoteTerminal: (input: OpenRemoteTerminalInput) => ipcRenderer.invoke(MESH_IPC.openRemoteTerminal, input),
  listFiles: (input: { machineId?: string; directory?: string }) => ipcRenderer.invoke(MESH_IPC.listFiles, input),
  readFile: (input: { machineId?: string; filePath: string }) => ipcRenderer.invoke(MESH_IPC.readFile, input),
  setHostUplink: (input: { enabled: boolean; relayUrl?: string }) =>
    ipcRenderer.invoke(MESH_IPC.setHostUplink, input),
  issueHostPairing: () => ipcRenderer.invoke(MESH_IPC.issueHostPairing),
  clearHostPairing: () => ipcRenderer.invoke(MESH_IPC.clearHostPairing),
  revokePairedDevice: (deviceId: string) => ipcRenderer.invoke(MESH_IPC.revokePairedDevice, deviceId),
  dismissRelayNotice: () => ipcRenderer.invoke(MESH_IPC.dismissRelayNotice),
  foundMesh: (name?: string) => ipcRenderer.invoke(MESH_IPC.foundMesh, name),
  revokeMeshMember: (input: { signPub: string; reason: "revoke" | "compromised" | "leave" }) =>
    ipcRenderer.invoke(MESH_IPC.revokeMeshMember, input),
  renameMeshMember: (input: { signPub: string; name: string }) =>
    ipcRenderer.invoke(MESH_IPC.renameMeshMember, input),
  leaveMesh: () => ipcRenderer.invoke(MESH_IPC.leaveMesh),
  exportMeshRecords: () => ipcRenderer.invoke(MESH_IPC.exportMeshRecords),
  mergeMeshRecords: (recordsJson: string) => ipcRenderer.invoke(MESH_IPC.mergeMeshRecords, recordsJson),
  resolveBrowserUrl: (input: { url: string; machineId?: string }) =>
    ipcRenderer.invoke(MESH_IPC.resolveBrowserUrl, input),
});

const browserPane: BrowserPaneDesktopBridge = Object.freeze({
  show: (id: string, url: string, bounds: BrowserPaneBounds) =>
    ipcRenderer.invoke(BROWSER_PANE_IPC.show, { id, url, bounds }),
  hide: (id: string) => ipcRenderer.invoke(BROWSER_PANE_IPC.hide, id),
  close: (id: string) => ipcRenderer.invoke(BROWSER_PANE_IPC.close, id),
  command: (id: string, command: BrowserPaneCommand) =>
    ipcRenderer.invoke(BROWSER_PANE_IPC.command, { id, command }),
  grant: (id: string, keyHash: string, driver?: string) =>
    ipcRenderer.invoke(BROWSER_PANE_IPC.grant, { id, keyHash, driver }),
  issueGrant: (id: string, driver?: string) =>
    ipcRenderer.invoke(BROWSER_PANE_IPC.issueGrant, { id, driver }),
  revoke: (id: string) => ipcRenderer.invoke(BROWSER_PANE_IPC.revoke, id),
  snapshot: (id: string) => ipcRenderer.invoke(BROWSER_PANE_IPC.snapshot, id),
  takeControl: (id: string) => ipcRenderer.invoke(BROWSER_PANE_IPC.takeControl, id),
  declineHelp: (id: string) => ipcRenderer.invoke(BROWSER_PANE_IPC.declineHelp, id),
  handBack: (id: string) => ipcRenderer.invoke(BROWSER_PANE_IPC.handBack, id),
  agentControls: () => ipcRenderer.invoke(BROWSER_PANE_IPC.agentControls),
  onState: (listener: (state: BrowserPaneState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: BrowserPaneState) => listener(state);
    ipcRenderer.on(BROWSER_PANE_IPC.state, wrapped);
    return () => ipcRenderer.removeListener(BROWSER_PANE_IPC.state, wrapped);
  },
});

contextBridge.exposeInMainWorld(
  "agentControlDesktop",
  Object.freeze({
    platform: process.platform,
    versions: Object.freeze({
      chrome: process.versions.chrome,
      electron: process.versions.electron,
    }),
    gjc,
    settings,
    management,
    productivity,
    automations,
    watch,
    repo,
    parallel,
    remote,
    terminal,
    quickInput,
    onboarding,
    ompAccounts,
    usage,
    mesh,
    browserPane,
    onCycleEffort: (listener: () => void) => {
      const wrapped = () => listener();
      ipcRenderer.on(DESKTOP_IPC.cycleEffort, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_IPC.cycleEffort, wrapped);
    },
    onAbortRun: (listener: () => void) => {
      const wrapped = () => listener();
      ipcRenderer.on(DESKTOP_IPC.abortRun, wrapped);
      return () => ipcRenderer.removeListener(DESKTOP_IPC.abortRun, wrapped);
    },
    onSessionShortcut: (listener: (shortcut: SessionShortcut) => void) => {
      sessionShortcutListener = listener;
      for (const shortcut of unheardSessionShortcuts.splice(0)) listener(shortcut);
      return () => {
        if (sessionShortcutListener === listener)
          sessionShortcutListener = undefined;
      };
    },
  }),
);
