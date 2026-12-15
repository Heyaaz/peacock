import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { AppErrorBoundary } from "./app/app-error-boundary";
import { BackendProvider } from "./backend/backend-provider";
import {
  announcesSessionActivity,
  sessionActivityBody,
  type AgentEvent,
} from "../shared/agent-contract";
import {
  ensureEnglishDictionary,
  getLanguage,
  getLanguageMode,
  initializeLanguage,
  setLanguageMode,
} from "./i18n";
import { initializeTheme } from "./theme";
import { invoke } from "@tauri-apps/api/core";
import type { SessionShortcut } from "../shared/settings-ipc";
import { nativeSessionShortcut } from "./native/shortcut";
import type { ParallelGroup } from "../shared/parallel-run";
import type { WatchState } from "../shared/watch-ipc";
import { TauriAgentBackend } from "./native/tauri-agent-backend";
import { TauriGjcBridge } from "./native/tauri-gjc-bridge";
import { createTauriAutomationsBridge } from "./native/tauri-automations-bridge";
import { createTauriManagementBridge } from "./native/tauri-management-bridge";
import { createTauriOmpAccountsBridge } from "./native/tauri-omp-accounts-bridge";
import { createTauriOnboardingBridge } from "./native/tauri-onboarding-bridge";
import { createTauriProductivityBridge } from "./native/tauri-productivity-bridge";
import {
  applyQuickInputShortcut,
  createTauriQuickInputBridge,
  quickInputShortcutStatus,
  subscribeQuickInputHandoff,
  syncQuickInputProjects,
} from "./native/tauri-quick-input-bridge";
import { createTauriMeshBridge } from "./native/tauri-mesh-bridge";
import { createTauriBrowserBridge } from "./native/tauri-browser-bridge";
import { createTauriRepoBridge } from "./native/tauri-repo-bridge";
import { createTauriParallelBridge } from "./native/tauri-parallel-bridge";
import { getVersion } from "@tauri-apps/api/app";
import { createTauriRemoteBridge, publishTauriRemoteEvent } from "./native/tauri-remote-bridge";
import { createTauriSettingsBridge } from "./native/tauri-settings-bridge";
import { createTauriTerminalBridge } from "./native/tauri-terminal-bridge";
import { createLocalHcTransport } from "./native/local-hc-transport";
import { createTauriUsageBridge } from "./native/tauri-usage-bridge";
import { createTauriWatchBridge } from "./native/tauri-watch-bridge";
import { createNativeCommandRulesStore } from "./native/command-rules-store";
import { nativeNotify } from "./native/native-bridge";
import "./index.css";

initializeLanguage();
const commandRules = createNativeCommandRulesStore();
const settingsBridge = createTauriSettingsBridge(commandRules);
let meshBridgeRef: ReturnType<typeof createTauriMeshBridge> | undefined;
const terminalBridge = createTauriTerminalBridge(() => settingsBridge.getPreferences(), {
  connectRemoteMachine: async (machineId) => {
    if (!meshBridgeRef) throw new Error("Mesh bridge is not ready");
    return meshBridgeRef.connectRemoteTerminal(machineId);
  },
});
const bridge = new TauriGjcBridge({
  terminal: terminalBridge,
  preferences: () => settingsBridge.getPreferences(),
  commandRules,
});
try {
  await bridge.start();
} catch (error) {
  const root = document.getElementById("root");
  if (root) root.textContent = `세션을 불러오지 못했습니다. 저장소를 확인한 뒤 다시 시작해 주세요. ${String(error)}`;
  throw error;
}
let viewedSessionId: string | null = null;
const recordViewedSession = settingsBridge.setViewedSession.bind(settingsBridge);
settingsBridge.setViewedSession = async (sessionId: string | null): Promise<void> => {
  viewedSessionId = sessionId;
  await recordViewedSession(sessionId);
};

async function announceSessionActivity(
  event: Extract<AgentEvent, { type: "session.activity" }>,
): Promise<void> {
  const focused = document.hasFocus();
  const viewing = focused && viewedSessionId === event.sessionId;
  if (!announcesSessionActivity(event.category, focused, viewing)) return;
  const preferences = await settingsBridge.getPreferences().catch(() => undefined);
  if (!preferences) return;
  const category = event.category === "recovered" ? "message" : event.category;
  if (!preferences.notificationPreferences[category]?.enabled) return;
  const body = sessionActivityBody(
    { title: event.title, category: event.category },
    preferences.language,
  );
  await nativeNotify("Peacock", body).catch(() => undefined);
}

const productivityBridge = createTauriProductivityBridge(bridge);
const managementBridge = createTauriManagementBridge();
const repoBridge = createTauriRepoBridge();
const uiEventListeners = {
  cycleEffort: new Set<() => void>(),
  abortRun: new Set<() => void>(),
  sessionShortcut: new Set<(value: SessionShortcut) => void>(),
  watch: new Set<(value: WatchState) => void>(),
  parallel: new Set<(value: ParallelGroup[]) => void>(),
};
const dispatchUiEvent = <T,>(listeners: Set<(value: T) => void>, value: T): void => {
  for (const listener of [...listeners]) listener(value);
};
window.addEventListener("keydown", (event) => {
  const shortcut = nativeSessionShortcut(event);
  if (!shortcut || (shortcut.type !== "new" && shortcut.type !== "select")) return;
  event.preventDefault();
  dispatchUiEvent(uiEventListeners.sessionShortcut, shortcut);
});
const backend = new TauriAgentBackend(bridge, productivityBridge, terminalBridge);
backend.subscribe((event) => {
  if (event.type === "session.created" || event.type === "session.deleted") {
    void refreshQuickProjects().catch(console.error);
  }
  void publishTauriRemoteEvent(event);
  if (event.type === "session.activity") void announceSessionActivity(event);
});
const watchBridge = createTauriWatchBridge({
  announce: (message) => void nativeNotify("PR watch", message).catch(() => undefined),
});
watchBridge.onChanged((state) => dispatchUiEvent(uiEventListeners.watch, state));
const parallelBridge = createTauriParallelBridge({
  bridge,
  notify: (groups) => dispatchUiEvent(uiEventListeners.parallel, groups),
});
const openNativeExternal = async (url: string): Promise<void> => {
  await invoke("native_open_external", { url });
};
const onboardingBridge = createTauriOnboardingBridge({
  settings: settingsBridge,
  listAgents: () => terminalBridge.listAgents(),
  applyModelPreset: async (modelPreset) => {
    const preferences = await settingsBridge.getPreferences();
    const saved = await settingsBridge.savePreferences({ ...preferences, modelPreset });
    if (saved.preferences.modelPreset !== modelPreset) throw new Error("모델 설정 저장에 실패했습니다.");
  },
  openExternal: openNativeExternal,
});
const ompAccountsBridge = createTauriOmpAccountsBridge({ openExternal: openNativeExternal });
const automationsBridge = createTauriAutomationsBridge();
const usageBridge = createTauriUsageBridge();
const remoteBridge = createTauriRemoteBridge({
  host: bridge,
  workspace: async () => (await bridge.getConnection()).workspace ?? "",
  version: await getVersion(),
  readModelUsage: () => usageBridge.read(),
  search: () => productivityBridge,
});
const quickInputBridge = createTauriQuickInputBridge();
const saveDesktopIntegration = settingsBridge.setDesktopIntegration.bind(settingsBridge);
settingsBridge.quickInputShortcutStatus = quickInputShortcutStatus;
settingsBridge.setDesktopIntegration = async (next) => {
  const saved = await saveDesktopIntegration(next);
  await applyQuickInputShortcut(saved.quickInputShortcut);
  return saved;
};
await subscribeQuickInputHandoff((prefill) => {
  dispatchUiEvent(uiEventListeners.sessionShortcut, { type: "new", prefill });
});
async function refreshQuickProjects(): Promise<void> {
  const sessions = await bridge.listSessions();
  const projects = new Set(sessions.map((session) => session.workspace).filter(Boolean));
  const fallback = (await settingsBridge.getPreferences()).workspace;
  if (fallback) projects.add(fallback);
  await syncQuickInputProjects([...projects]);
}

const meshBridge = createTauriMeshBridge({
  openLocalHc: async () => createLocalHcTransport({ invokeNative: invoke }),
  createRemoteTerminal: (context) => terminalBridge.openRemoteTerminal(context),
});
meshBridgeRef = meshBridge;

Object.defineProperty(window, "agentControlDesktop", {
  configurable: true,
  value: {
    platform: "darwin",
    nativeRuntime: true,
    versions: { chrome: "", electron: "" },
    gjc: bridge,
    settings: settingsBridge,
    productivity: productivityBridge,
    management: managementBridge,
    repo: repoBridge,
    terminal: terminalBridge,
    watch: {
      ...watchBridge,
      onChanged: (listener: (state: WatchState) => void) => {
        uiEventListeners.watch.add(listener);
        return () => uiEventListeners.watch.delete(listener);
      },
    },
    parallel: {
      ...parallelBridge,
      onChanged: (listener: (groups: ParallelGroup[]) => void) => {
        uiEventListeners.parallel.add(listener);
        return () => uiEventListeners.parallel.delete(listener);
      },
    },
    remote: remoteBridge,
    mesh: meshBridge,
    browserPane: createTauriBrowserBridge(),
    automations: automationsBridge,
    onboarding: onboardingBridge,
    ompAccounts: ompAccountsBridge,
    usage: usageBridge,
    quickInput: quickInputBridge,
    onCycleEffort: (listener: () => void) => {
      uiEventListeners.cycleEffort.add(listener);
      return () => uiEventListeners.cycleEffort.delete(listener);
    },
    onAbortRun: (listener: () => void) => {
      uiEventListeners.abortRun.add(listener);
      return () => uiEventListeners.abortRun.delete(listener);
    },
    onSessionShortcut: (listener: (value: SessionShortcut) => void) => {
      uiEventListeners.sessionShortcut.add(listener);
      return () => uiEventListeners.sessionShortcut.delete(listener);
    },
  },
});
const loaded = await settingsBridge.getPreferences().catch(() => undefined);
if (loaded) {
  if (getLanguageMode() !== "system") setLanguageMode(loaded.language);
  void refreshQuickProjects().catch(console.error);
  void applyQuickInputShortcut(loaded.desktopIntegration.quickInputShortcut).catch(console.error);
}
if (getLanguage() === "en") await ensureEnglishDictionary();
initializeTheme();

const mount = document.getElementById("root");
if (!mount) throw new Error("Application mount is missing");

createRoot(mount).render(
  <StrictMode>
    <AppErrorBoundary>
      <BackendProvider backend={backend}>
        <App />
      </BackendProvider>
    </AppErrorBoundary>
  </StrictMode>,
);
