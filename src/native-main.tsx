import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { AppErrorBoundary } from "./app/app-error-boundary";
import { BackendProvider } from "./backend/backend-provider";
import {
  ensureEnglishDictionary,
  getLanguage,
  getLanguageMode,
  initializeLanguage,
  setLanguageMode,
} from "./i18n";
import { initializeTheme } from "./theme";
import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { DEFAULT_DESKTOP_INTEGRATION } from "../shared/desktop-integration";
import type { SessionShortcut } from "../shared/settings-ipc";
import { nativeSessionShortcut } from "./native/shortcut";
import type { ParallelGroup } from "../shared/parallel-run";
import type { WatchState } from "../shared/watch-ipc";
import type { AutomationDesktopBridge } from "../shared/automation-ipc";
import type { ManagementDesktopBridge } from "../shared/agent-contract";
import type { ResourcesDesktopBridge } from "../shared/resource-usage";
import { TauriAgentBackend } from "./native/tauri-agent-backend";
import { TauriGjcBridge } from "./native/tauri-gjc-bridge";
import { createTauriOnboardingBridge } from "./native/tauri-onboarding-bridge";
import { createTauriProductivityBridge } from "./native/tauri-productivity-bridge";
import {
  applyQuickInputShortcut,
  createTauriQuickInputBridge,
  refreshQuickInputProjects,
  subscribeQuickInputHandoff,
} from "./native/tauri-quick-input-bridge";
import { createTauriRepoBridge } from "./native/tauri-repo-bridge";
import { getVersion } from "@tauri-apps/api/app";
import { createTauriSettingsBridge } from "./native/tauri-settings-bridge";
import { createTauriTerminalBridge } from "./native/tauri-terminal-bridge";
import { createTauriUsageBridge } from "./native/tauri-usage-bridge";
import {
  createLazyAsyncBridge,
  createLazyBrowserBridge,
  createLazyMeshBridge,
  createLazyOmpAccountsBridge,
  createLazyParallelBridge,
  createLazyRemoteBridge,
  createLazyWatchBridge,
  type LazyMeshBridgeHandle,
  type LazyRemoteBridgeHandle,
} from "./native/lazy-desktop-bridges";
import { installMainWindowDrag } from "./native/main-window-drag";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { createNativeCommandRulesStore } from "./native/command-rules-store";
import { routeTerminalAgents } from "./native/terminal-agent-router";
import { SessionWorktreeRemoval } from "./native/native-session-worktree";
import { nativeConfirm } from "./native/native-confirm";
import { delegationCleanupConfirmation } from "./native/native-host-text";
import { NativeAttachmentLedger } from "./native/native-guards";
import type { AgentSession } from "../shared/agent-contract";
import { nativeSmokeMode, nativeStoreRead, nativeStoreWrite } from "./native/native-bridge";
import {
  appUpdateFetcher,
  createAnnouncedVersionStore,
  NativeAppUpdateMonitor,
} from "./native/native-app-updates";
import { createDesktopRuntime, type DesktopRuntime } from "./native/native-desktop-runtime";
import { setHostLanguage } from "./native/native-host-text";
import { appUpdateNotice, sendNotice, watchNotice } from "./native/native-notifications";
import { installExternalLinks } from "./native/external-links";
import { installNativeClipboard } from "./native/native-clipboard";
import "./index.css";

initializeLanguage();
const commandRules = createNativeCommandRulesStore();
const repoBridge = createTauriRepoBridge();
let resolvedAppVersion = "";
const appVersionPromise = getVersion().then((version) => {
  resolvedAppVersion = version;
  return version;
});
const nativePlatformPromise = invoke<string>("native_platform")
  .catch(() => {
    if (typeof navigator === "undefined") return "linux";
    const hint = `${navigator.platform} ${navigator.userAgent}`;
    if (/Mac/i.test(hint)) return "darwin";
    if (/Win/i.test(hint)) return "win32";
    if (/Linux/i.test(hint)) return "linux";
    return "linux";
  })
  .then((value) => value as NodeJS.Platform);
let appUpdatesInstance: NativeAppUpdateMonitor | undefined;
const getAppUpdates = async (): Promise<NativeAppUpdateMonitor> => {
  if (appUpdatesInstance) return appUpdatesInstance;
  const version = await appVersionPromise;
  appUpdatesInstance ??= new NativeAppUpdateMonitor({
    currentVersion: version,
    fetchStatus: appUpdateFetcher({
      currentVersion: version,
      onError: (error) => console.error("App update check failed", error),
    }),
    announced: createAnnouncedVersionStore(nativeStoreRead, nativeStoreWrite),
    notify: (update) => sendNotice(appUpdateNotice(update)),
    onError: (message, error) => console.error(message, error),
  });
  return appUpdatesInstance;
};
let viewedSessionId: string | null = null;
let desktopRuntime: DesktopRuntime | undefined;
const deliverNotice = (notice: Parameters<DesktopRuntime["deliver"]>[0]): Promise<unknown> =>
  desktopRuntime ? desktopRuntime.deliver(notice) : sendNotice(notice);
const attachments = new NativeAttachmentLedger();
const settingsBridge = createTauriSettingsBridge(commandRules, {
  attachments,
  onGjcSettingsApplied: async () => {
    await bridge.reconnect();
  },
  onGjcUpdated: async () => {
    await bridge.reconnect();
  },
  appVersion: () => appVersionPromise,
  appUpdates: {
    status: () =>
      appUpdatesInstance
        ? appUpdatesInstance.status()
        : { state: "unchecked", currentVersion: resolvedAppVersion },
    check: (options) => getAppUpdates().then((monitor) => monitor.check(options)),
  },
  resolveProjectRoot: async (path) => (await repoBridge.resolveProjects([path]))[0]?.root ?? path,
  onDesktopIntegration: async (saved) => {
    desktopRuntime?.applyDesktopIntegration(saved);
    await applyQuickInputShortcut(saved.quickInputShortcut);
  },
  onLanguage: (language) => {
    setLanguageMode(language);
    void emit("native:language", language).catch(() => undefined);
    desktopRuntime?.refreshStatus();
  },
  onViewedSession: (sessionId) => {
    viewedSessionId = sessionId;
  },
  onPreferencesSaved: async (saved, previous) => {
    const gjcExecutableChanged =
      (saved.agents.gjc?.executable ?? "") !== (previous.agents.gjc?.executable ?? "");
    if (gjcExecutableChanged) {
      try {
        await invoke("native_automation_resync", {});
      } catch (error) {
        console.error("Automation schedules could not be refreshed", error);
        await deliverNotice({
          title: "Peacock",
          body: `자동화 일정을 새 GJC 경로로 갱신하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
    const runtimeChanged =
      saved.workspace !== previous.workspace ||
      saved.modelPreset !== previous.modelPreset ||
      saved.permissionHandling !== previous.permissionHandling ||
      (saved.agents.omp?.executable ?? "") !== (previous.agents.omp?.executable ?? "");
    if (!runtimeChanged) return false;
    await bridge.reconnect();
    return true;
  },
});
let meshBridgeRef: LazyMeshBridgeHandle["bridge"] | undefined;
let remoteHandleRef: LazyRemoteBridgeHandle | undefined;
let gjcSessions: () => Promise<readonly AgentSession[]> = async () => [];
const worktreeRemoval = new SessionWorktreeRemoval({
  listSessions: async () => {
    const [own, terminal] = await Promise.all([gjcSessions(), terminalBridge.listSessions()]);
    const ids = new Set(own.map((session) => session.id));
    return [...own, ...terminal.filter((session) => !ids.has(session.id))];
  },
  discardFolder: (workspace) => invoke("delegate_worktree_discard", { workspace }),
});
const terminalBridge = createTauriTerminalBridge(() => settingsBridge.getPreferences(), {
  connectRemoteMachine: async (machineId) => {
    if (!meshBridgeRef) throw new Error("Mesh bridge is not ready");
    return meshBridgeRef.connectRemoteTerminal(machineId);
  },
  commandRules,
  worktrees: worktreeRemoval,
});
const bridge = new TauriGjcBridge({
  terminal: terminalBridge,
  preferences: () => settingsBridge.getPreferences(),
  commandRules,
  worktreeRemoval,
  attachments,
});
gjcSessions = () => bridge.listSessions();
const routedBridge = routeTerminalAgents(bridge, terminalBridge.agents);
const [appVersion, nativePlatform, loaded] = await Promise.all([
  appVersionPromise,
  nativePlatformPromise,
  settingsBridge.getPreferences().catch((error: unknown) => {
    console.error("Preferences could not be loaded", error);
    return undefined;
  }),
  bridge.start().catch((error: unknown) => {
    const root = document.getElementById("root");
    if (root) root.textContent = `세션을 불러오지 못했습니다. 저장소를 확인한 뒤 다시 시작해 주세요. ${String(error)}`;
    throw error;
  }),
  import("./native/native-delegation-start")
    .then(({ startNativeDelegation }) =>
      startNativeDelegation({
        bridge,
        routed: routedBridge,
        findAgent: (kind) => terminalBridge.findAgent(kind),
        host: {
          agentPreferences: async () => (await settingsBridge.getPreferences()).agents,
          viewedSession: () => viewedSessionId,
          worktrees: worktreeRemoval,
          turnSnapshotTree: async (workspace) => {
            const raw = await invoke<{ kind?: unknown; tree?: unknown }>("native_turn_snapshot", { workspace, whole: true });
            return raw?.kind === "tree" && typeof raw.tree === "string" ? raw.tree : undefined;
          },
          confirmCleanup: async (summary) => {
            const prompt = delegationCleanupConfirmation(summary);
            return (await nativeConfirm(prompt.message, prompt.detail)) === true;
          },
        },
        terminal: async ({ composerInput }) =>
          (await import("./native/terminal-delegation")).createTerminalDelegationAdapter({
            terminal: terminalBridge,
            composerInput,
          }),
      }),
    )
    .catch((error: unknown) => console.error("Delegation could not be started", error)),
]);
setHostLanguage(loaded?.language ?? "ko");
const desktop = createDesktopRuntime({
  desktopIntegration: loaded?.desktopIntegration ?? DEFAULT_DESKTOP_INTEGRATION,
  listSessions: () => routedBridge.listSessions(),
  getPreferences: () => settingsBridge.getPreferences(),
  viewedSession: () => viewedSessionId,
  hasFocus: () => document.hasFocus(),
  onActivityAnnounced: (event) => remoteHandleRef?.notifyActivity(event.sessionId, event.category),
});
desktopRuntime = desktop;

const productivityBridge = createTauriProductivityBridge(routedBridge);
const managementBridge = createLazyAsyncBridge<ManagementDesktopBridge>(async () =>
  (await import("./native/tauri-management-bridge")).createTauriManagementBridge(),
);
const uiEventListeners = {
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
  desktop.shortcuts.publish(shortcut);
});
const backend = new TauriAgentBackend(routedBridge, productivityBridge, terminalBridge);
backend.subscribe((event) => {
  if (event.type === "session.created" || event.type === "session.deleted") {
    void refreshQuickProjects().catch(console.error);
  }
  void remoteHandleRef?.publishEvent(event);
  desktop.observe(event);
});
const watchHandle = createLazyWatchBridge(
  async () =>
    (await import("./native/tauri-watch-bridge")).createTauriWatchBridge({
      announce: (message, notice) => void desktop.deliver(watchNotice(notice ?? message)),
      language: () => getLanguage(),
    }),
  nativeStoreRead,
  uiEventListeners.watch,
);
const parallelBridge = createLazyParallelBridge(
  async () =>
    (await import("./native/tauri-parallel-bridge")).createTauriParallelBridge({
      bridge,
      terminal: terminalBridge,
      notify: (groups) => dispatchUiEvent(uiEventListeners.parallel, groups),
    }),
  nativeStoreRead,
  uiEventListeners.parallel,
);
const openNativeExternal = async (url: string): Promise<void> => {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") throw new Error("External URL must use https");
  await invoke("native_open_external", { url: parsed.href });
};
installExternalLinks(window, openNativeExternal);
installNativeClipboard(navigator, invoke);
const onboardingBridge = createTauriOnboardingBridge({
  settings: settingsBridge,
  reconnect: async () => {
    await bridge.reconnect();
  },
  listAgents: () => terminalBridge.listAgents(),
  applyModelPreset: async (modelPreset) => {
    const saved = await settingsBridge.applyModelPreset(modelPreset);
    if (saved.modelPreset !== modelPreset) throw new Error("모델 설정 저장에 실패했습니다.");
  },
  openExternal: openNativeExternal,
});
const ompAccountsBridge = createLazyOmpAccountsBridge(async () =>
  (await import("./native/tauri-omp-accounts-bridge")).createTauriOmpAccountsBridge({
    openExternal: openNativeExternal,
  }),
);
const automationsBridge = createLazyAsyncBridge<AutomationDesktopBridge>(async () =>
  (await import("./native/tauri-automations-bridge")).createTauriAutomationsBridge(),
);
const usageBridge = createTauriUsageBridge();
const remoteHandle = createLazyRemoteBridge(async () => {
  const mod = await import("./native/tauri-remote-bridge");
  return {
    bridge: mod.createTauriRemoteBridge({
      host: routedBridge,
      workspace: async () => (await bridge.getConnection()).workspace ?? "",
      version: appVersion,
      readModelUsage: () => usageBridge.read(),
      search: () => productivityBridge,
      terminals: {
        listSessions: () => terminalBridge.listSessions(),
        connect: async (machineId) => {
          if (!meshBridgeRef) throw new Error("Mesh bridge is not ready");
          return meshBridgeRef.connectRemoteTerminal(machineId);
        },
      },
    }),
    publishEvent: mod.publishTauriRemoteEvent,
    notifyActivity: mod.notifyTauriRemoteActivity,
  };
});
remoteHandleRef = remoteHandle;
const quickInputBridge = createTauriQuickInputBridge();
subscribeQuickInputHandoff((prefill) => {
  desktop.shortcuts.publish({ type: "new", prefill });
});
async function refreshQuickProjects(): Promise<void> {
  await refreshQuickInputProjects({
    listSessions: () => routedBridge.listSessions(),
    fallbackWorkspace: async () => (await settingsBridge.getPreferences()).workspace,
  });
}

const meshHandle = createLazyMeshBridge(async () => {
  const [{ createTauriMeshBridge }, { createLocalHcTransport }] = await Promise.all([
    import("./native/tauri-mesh-bridge"),
    import("./native/local-hc-transport"),
  ]);
  return createTauriMeshBridge({
    openLocalHc: async () => createLocalHcTransport({ invokeNative: invoke }),
    createRemoteTerminal: (context) => terminalBridge.openRemoteTerminal(context),
  });
}, nativeStoreRead);
meshBridgeRef = meshHandle.bridge;
const browserPaneBridge = createLazyBrowserBridge(async () =>
  (await import("./native/tauri-browser-bridge")).createTauriBrowserBridge(),
);
const resourcesBridge = createLazyAsyncBridge<ResourcesDesktopBridge>(async () =>
  (await import("./native/tauri-resources-bridge")).createTauriResourcesBridge(),
);

Object.defineProperty(window, "agentControlDesktop", {
  configurable: true,
  value: {
    platform: nativePlatform,
    nativeRuntime: true,
    versions: { chrome: "", electron: "" },
    gjc: routedBridge,
    settings: settingsBridge,
    productivity: productivityBridge,
    management: managementBridge,
    repo: repoBridge,
    terminal: terminalBridge,
    watch: watchHandle.bridge,
    parallel: parallelBridge,
    remote: remoteHandle.bridge,
    mesh: meshHandle.bridge,
    browserPane: browserPaneBridge,
    automations: automationsBridge,
    onboarding: onboardingBridge,
    ompAccounts: ompAccountsBridge,
    usage: usageBridge,
    resources: resourcesBridge,
    quickInput: quickInputBridge,
    onCycleEffort: (listener: () => void) => {
      desktop.cycleEffort.add(listener);
      return () => desktop.cycleEffort.delete(listener);
    },
    onAbortRun: (listener: () => void) => {
      desktop.abortRun.add(listener);
      return () => desktop.abortRun.delete(listener);
    },
    onSessionShortcut: (listener: (value: SessionShortcut) => void) =>
      desktop.shortcuts.subscribe(listener),
  },
});
void meshHandle.warmupIfConfigured().catch(() => undefined);
void watchHandle.warmupIfConfigured().catch(() => undefined);
void remoteHandle
  .warmupIfEnabled(async () => {
    const raw = await invoke<{ enabled?: unknown }>("native_remote_state").catch(() => null);
    return raw?.enabled === true;
  })
  .catch(() => undefined);
if (loaded) {
  if (getLanguageMode() !== "system") setLanguageMode(loaded.language);
  void refreshQuickProjects().catch(console.error);
  void applyQuickInputShortcut(loaded.desktopIntegration.quickInputShortcut).catch(console.error);
}
if (getLanguage() === "en") await ensureEnglishDictionary();
initializeTheme();
installMainWindowDrag(document, getCurrentWindow());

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

void desktop.start().catch((error: unknown) => console.error("Desktop events failed to start", error));
void nativeSmokeMode()
  .then(async (smoke) => {
    if (smoke) return;
    if ((await invoke("native_app_packaged", {})) === true) {
      const updates = await getAppUpdates();
      updates.startAutomaticChecks(
        async () => (await settingsBridge.getPreferences()).desktopIntegration.checkAppUpdates,
      );
    }
  })
  .catch((error: unknown) => {
    console.error("Automatic update checks could not be scheduled", error);
  });
