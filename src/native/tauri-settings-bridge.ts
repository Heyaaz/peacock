import { open } from "@tauri-apps/plugin-dialog";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import type {
  AgentControlPreferences,
  AgentKindId,
  AgentPreferences,
  AgentPreferencesMap,
  FileAttachment,
  GjcUpdateStatus,
  ImageAttachment,
  NewSessionChoice,
  NotificationPreferences,
  SettingsDesktopBridge,
  ToolViewMode,
  UiLanguage,
} from "../../shared/agent-contract";
import type { AppUpdateInstallResult, AppUpdateStatus } from "../../shared/app-update";
import {
  DEFAULT_MODEL_PRESET,
  DEFAULT_NOTIFICATION_PREFERENCES,
  DEFAULT_TOOL_VIEW_MODE,
} from "../../shared/agent-contract";
import {
  DEFAULT_DESKTOP_INTEGRATION,
  type DesktopIntegrationPreferences,
} from "../../shared/desktop-integration";
import type { EnvironmentCheckRow } from "../../shared/environment-check";
import type { ProjectCommandRules } from "../../shared/command-rules";
import {
  createNativeCommandRulesStore,
  type NativeCommandRulesStore,
} from "./command-rules-store";
import {
  parseProjectSettings,
  projectSettingsFault,
  type ProjectSettings,
  type ProjectSettingsEntry,
} from "../../shared/project-settings";
import {
  editableGjcSettings,
  type GjcSetting,
  type GjcSettingChange,
} from "../../shared/gjc-settings";
import {
  nativeDataDir,
  nativeInspectWorkspace,
  nativeOmpConfig,
  nativeOmpVersion,
  nativeRevealDataFolder,
  nativeSaveAttachment,
  nativeSmokeMode,
  nativeStoreRead,
  nativeStoreWrite,
  nativeWorkspace,
} from "./native-bridge";

const PREFERENCES_KEY = "peacock-native:preferences";
const PROJECT_SETTINGS_KEY = "peacock-native:project-settings";
const ENVIRONMENT_KEY = "peacock-native:environment";
const PREFERENCES_FILE = "preferences.json";
const PROJECT_SETTINGS_FILE = "project-settings.json";
const ENVIRONMENT_FILE = "environment-state.json";

const fallbackStore = new Map<string, string>();
const fileQueues = new Map<string, Promise<void>>();

function readText(key: string): string | null {
  try {
    if (typeof localStorage !== "undefined") return localStorage.getItem(key);
  } catch {
    return fallbackStore.get(key) ?? null;
  }
  return fallbackStore.get(key) ?? null;
}

function writeText(key: string, value: string): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(key, value);
      return;
    }
  } catch {
  }
  fallbackStore.set(key, value);
}

function writeJson(key: string, value: unknown): void {
  try {
    writeText(key, JSON.stringify(value));
  } catch {
  }
}

function scheduleFileWrite(file: string, content: string): Promise<void> {
  const operation = (fileQueues.get(file) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => nativeStoreWrite(file, content));
  fileQueues.set(
    file,
    operation.then(
      () => undefined,
      () => undefined,
    ),
  );
  return operation;
}

async function loadStoredJson<T>(file: string, key: string): Promise<T | undefined> {
  const raw = await nativeStoreRead(file);
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) as T;
    } catch {
    }
  }
  const local = readText(key);
  if (local) {
    let parsed: T | undefined;
    let valid = false;
    try {
      parsed = JSON.parse(local) as T;
      valid = true;
    } catch {
    }
    if (valid) {
      await scheduleFileWrite(file, JSON.stringify(parsed));
      return parsed;
    }
  }
  return undefined;
}

function defaultPreferences(): AgentControlPreferences {
  return {
    workspace: "",
    workspaceLabel: "",
    modelPreset: DEFAULT_MODEL_PRESET,
    permissionHandling: "prompt",
    agents: {},
    notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES,
    desktopIntegration: DEFAULT_DESKTOP_INTEGRATION,
    language: "ko",
    toolViewMode: DEFAULT_TOOL_VIEW_MODE,
    runningSubmission: "queue",
    thoughtsExpanded: false,
  };
}

async function readFileData(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

export interface TauriFileAttachment extends FileAttachment {
  nativePath?: string;
}

export function attachmentNativePath(attachment: FileAttachment): string | undefined {
  const value = (attachment as TauriFileAttachment).nativePath;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function confirmDestructive(message: string, unavailable: string): void {
  const confirm =
    typeof window !== "undefined" && typeof window.confirm === "function"
      ? window.confirm.bind(window)
      : undefined;
  if (!confirm) throw new Error(unavailable);
  if (!confirm(message)) throw new Error("Operation cancelled");
}

export function createTauriSettingsBridge(
  commandRules: NativeCommandRulesStore = createNativeCommandRulesStore(),
): SettingsDesktopBridge {
  let preferences: AgentControlPreferences | undefined;
  let preferencesLoading: Promise<AgentControlPreferences> | undefined;
  let projectMap: Record<string, ProjectSettings> | undefined;
  let projectLoading: Promise<Record<string, ProjectSettings>> | undefined;
  let environmentState: { environmentReady?: boolean } | undefined;
  let environmentLoading: Promise<{ environmentReady?: boolean }> | undefined;
  let appUpdate: AppUpdateStatus | undefined;

  const workspaceLabel = (workspace: string): string => {
    const trimmed = workspace.replace(/[\\/]+$/u, "");
    const parts = trimmed.split(/[\\/]/u).filter(Boolean);
    return parts.length <= 2 ? trimmed : `…/${parts.slice(-2).join("/")}`;
  };

  const ensurePreferences = async (): Promise<AgentControlPreferences> => {
    if (preferences) return preferences;
    preferencesLoading ??= loadStoredJson<Partial<AgentControlPreferences>>(
      PREFERENCES_FILE,
      PREFERENCES_KEY,
    ).then(
      (stored) => {
        const defaults = defaultPreferences();
        const merged: AgentControlPreferences = {
          ...defaults,
          ...(stored ?? {}),
          notificationPreferences:
            stored?.notificationPreferences ?? defaults.notificationPreferences,
          desktopIntegration: stored?.desktopIntegration ?? defaults.desktopIntegration,
          agents: stored?.agents ?? defaults.agents,
        };
        preferences = merged;
        return merged;
      },
      (error: unknown) => {
        preferencesLoading = undefined;
        throw error;
      },
    );
    return preferencesLoading;
  };

  const writePreferences = async (next: AgentControlPreferences): Promise<void> => {
    await scheduleFileWrite(PREFERENCES_FILE, JSON.stringify(next));
    preferences = next;
    writeJson(PREFERENCES_KEY, next);
  };

  const update = async (
    change: Partial<AgentControlPreferences>,
  ): Promise<AgentControlPreferences> => {
    const current = await ensurePreferences();
    const next = { ...current, ...change };
    await writePreferences(next);
    return next;
  };

  const ensureProjectMap = async (): Promise<Record<string, ProjectSettings>> => {
    if (projectMap) return projectMap;
    projectLoading ??= loadStoredJson<Record<string, ProjectSettings>>(
      PROJECT_SETTINGS_FILE,
      PROJECT_SETTINGS_KEY,
    ).then(
      (stored) => {
        projectMap = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
        return projectMap;
      },
      (error: unknown) => {
        projectLoading = undefined;
        throw error;
      },
    );
    return projectLoading;
  };

  const entriesFrom = (
    map: Record<string, ProjectSettings>,
  ): ProjectSettingsEntry[] =>
    Object.entries(map)
      .map(([root, settings]) => ({ root, settings: parseProjectSettings(settings) }))
      .sort((left, right) => left.root.localeCompare(right.root));

  const projectEntries = async (): Promise<ProjectSettingsEntry[]> =>
    entriesFrom(await ensureProjectMap());

  const ensureEnvironmentState = async (): Promise<{ environmentReady?: boolean }> => {
    if (environmentState) return environmentState;
    environmentLoading ??= loadStoredJson<{ environmentReady?: boolean }>(
      ENVIRONMENT_FILE,
      ENVIRONMENT_KEY,
    ).then(
      (stored) => {
        environmentState =
          stored && typeof stored === "object" && stored.environmentReady === true
            ? { environmentReady: true }
            : {};
        return environmentState;
      },
      (error: unknown) => {
        environmentLoading = undefined;
        throw error;
      },
    );
    return environmentLoading;
  };

  const markEnvironmentReady = async (): Promise<void> => {
    const current = await ensureEnvironmentState();
    if (current.environmentReady) return;
    const next = { ...current, environmentReady: true };
    await scheduleFileWrite(ENVIRONMENT_FILE, JSON.stringify(next));
    environmentState = next;
    writeJson(ENVIRONMENT_KEY, next);
  };

  const readRules = (): Promise<ProjectCommandRules[]> => commandRules.list();

  const listGjcSettingsFromOmp = async (): Promise<GjcSetting[]> => {
    const stdout = await nativeOmpConfig(["list", "--json"]);
    return editableGjcSettings(JSON.parse(stdout));
  };

  return {
    getPreferences: async () => {
      let current = await ensurePreferences();
      if (!current.workspace) {
        const workspace = await nativeWorkspace().catch(() => "");
        if (workspace) {
          current = {
            ...current,
            workspace,
            workspaceLabel: current.workspaceLabel || workspaceLabel(workspace),
          };
          await writePreferences(current);
        }
      }
      return current;
    },
    async chooseWorkspace(currentPath: string): Promise<string | null> {
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath: currentPath || undefined,
        title: "작업 폴더 선택",
      });
      return typeof selected === "string" ? selected : null;
    },
    async inspectWorkspace(workspace: string) {
      const inspection = await nativeInspectWorkspace(workspace).catch(() => ({
        broad: false,
        git: false,
      }));
      const project = (await ensureProjectMap())[workspace];
      const settings = project ? parseProjectSettings(project) : undefined;
      return {
        ...inspection,
        ...(inspection.git && settings?.newSessionWorktree
          ? { newSessionWorktreeRoot: workspace }
          : {}),
      };
    },
    isNativeFile: (file: File) => Boolean(file && typeof file.arrayBuffer === "function"),
    async prepareImages(files: File[]): Promise<ImageAttachment[]> {
      return Promise.all(
        files.map(async (file) => {
          const data = await readFileData(file);
          const token = `native-image-${crypto.randomUUID()}`;
          return {
            id: `native-image-${crypto.randomUUID()}`,
            name: file.name,
            mimeType: file.type || "image/png",
            token,
            data,
          };
        }),
      );
    },
    async prepareFiles(files: File[]): Promise<FileAttachment[]> {
      const prepared: TauriFileAttachment[] = [];
      for (const file of files) {
        if (!file.name) continue;
        const data = await readFileData(file);
        const dot = file.name.lastIndexOf(".");
        const extension = dot > 0 ? file.name.slice(dot + 1) : null;
        const nativePath = await nativeSaveAttachment(file.name, extension, data);
        prepared.push({
          id: `native-file-${crypto.randomUUID()}`,
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          size: file.size,
          token: `native-file-${crypto.randomUUID()}`,
          nativePath,
        });
      }
      return prepared;
    },
    async discardAttachments() {
      return undefined;
    },
    async setWorkspaceLabel(label: string) {
      await update({ workspaceLabel: label });
      return label;
    },
    async confirm(message: string, detail?: string) {
      return window.confirm(detail ? `${message}\n\n${detail}` : message);
    },
    async setThoughtsExpanded(expanded: boolean) {
      await update({ thoughtsExpanded: expanded });
      return expanded;
    },
    async setToolViewMode(mode: ToolViewMode) {
      await update({ toolViewMode: mode });
      return mode;
    },
    async setNotificationPreferences(next: NotificationPreferences) {
      await update({ notificationPreferences: next });
      return next;
    },
    async setDesktopIntegration(next: DesktopIntegrationPreferences) {
      await update({ desktopIntegration: next });
      return next;
    },
    async setLanguage(language: UiLanguage) {
      await update({ language });
      return language;
    },
    async setRunningSubmission(value: "queue" | "steer") {
      await update({ runningSubmission: value });
      return value;
    },
    async setNewSession(value: NewSessionChoice | null) {
      await update({ newSession: value ?? undefined });
      return value;
    },
    async setAgentPreferences(
      agentKind: AgentKindId,
      value: AgentPreferences,
    ): Promise<AgentPreferencesMap> {
      const current = await ensurePreferences();
      const agents = { ...current.agents, [agentKind]: value };
      await update({ agents });
      return agents;
    },
    async setViewedSession() {
      return undefined;
    },
    async savePreferences(next: AgentControlPreferences) {
      const saved = { ...defaultPreferences(), ...next };
      await writePreferences(saved);
      return { preferences: saved, runtimeReconnected: false };
    },
    async getAppUpdateStatus() {
      if (appUpdate) return appUpdate;
      return {
        state: "unchecked" as const,
        currentVersion: await getVersion().catch(() => "0.1.0"),
      };
    },
    async checkAppUpdate() {
      const currentVersion = await getVersion().catch(() => "0.1.0");
      try {
        const status = await invoke<AppUpdateStatus>("native_app_update_check");
        appUpdate = status;
        return status;
      } catch {
        const status: AppUpdateStatus = {
          state: "unknown",
          currentVersion,
          reason: "unreachable",
          checkedAtMs: Date.now(),
        };
        appUpdate = status;
        return status;
      }
    },
    async installAppUpdate() {
      confirmDestructive(
        "Peacock을 새 버전으로 바꾸고 앱을 다시 열까요? 지금 열린 세션은 앱이 다시 뜬 뒤에도 남아 있습니다.",
        "이 빌드에서는 앱 업데이트를 설치할 수 없습니다.",
      );
      const result = await invoke<AppUpdateInstallResult>("native_app_update_install");
      appUpdate = undefined;
      return result;
    },
    async checkGjcUpdate() {
      return invoke<GjcUpdateStatus>("native_gjc_update_check");
    },
    async installGjcUpdate() {
      confirmDestructive(
        "GJC를 업데이트할까요? 업데이트 후 GJC runtime이 다시 연결됩니다.",
        "이 빌드에서는 GJC를 업데이트할 수 없습니다.",
      );
      return invoke<GjcUpdateStatus>("native_gjc_update_install");
    },
    async checkEnvironment() {
      let version = "";
      let available = true;
      try {
        version = await nativeOmpVersion();
      } catch {
        available = false;
      }
      const rows: EnvironmentCheckRow[] = [
        available
          ? { id: "gjc", required: true, status: "ok", detail: version.trim() || "omp" }
          : {
              id: "gjc",
              required: true,
              status: "missing",
              problem: "not-found",
              fix: "omp를 설치하고 PATH 또는 OMP_PATH에 추가하세요",
            },
      ];
      if (available) await markEnvironmentReady();
      return { rows, ready: available, checkedAtMs: Date.now() };
    },
    async listGjcSettings() {
      return listGjcSettingsFromOmp();
    },
    async applyGjcSettings(changes: GjcSettingChange[]) {
      const offered = new Map(
        (await listGjcSettingsFromOmp()).map((setting) => [setting.key, setting]),
      );
      for (const change of changes) {
        const setting = offered.get(change.key);
        if (!setting) throw new Error(`GJC setting ${change.key} cannot be changed here`);
        if (
          typeof change.value !== setting.type ||
          (setting.type === "number" && !Number.isFinite(change.value))
        )
          throw new Error(`GJC setting ${change.key} needs a ${setting.type}`);
      }
      for (const change of changes)
        await nativeOmpConfig(["set", change.key, String(change.value)]);
      return listGjcSettingsFromOmp();
    },
    async listCommandRules() {
      return readRules();
    },
    async getSystemInfo() {
      const appVersion = await getVersion().catch(() => "0.1.0");
      const userData = await nativeDataDir().catch(() => "");
      return { appVersion, userData };
    },
    async revealDataFolder() {
      await nativeRevealDataFolder();
    },
    async removeCommandRule(root: string, prefix: string) {
      return commandRules.remove(root, prefix);
    },
    async listProjectSettings() {
      return projectEntries();
    },
    async setProjectSettings(projectPath: string, settings: ProjectSettings) {
      const fault = projectSettingsFault(settings);
      if (fault) throw new Error(fault);
      const current = await ensureProjectMap();
      const next = {
        ...current,
        [projectPath]: parseProjectSettings(settings),
      };
      await scheduleFileWrite(PROJECT_SETTINGS_FILE, JSON.stringify(next));
      projectMap = next;
      writeJson(PROJECT_SETTINGS_KEY, next);
      return entriesFrom(next);
    },
    async environmentCheckDue() {
      if (await nativeSmokeMode()) return false;
      const state = await ensureEnvironmentState();
      return state.environmentReady !== true;
    },
    async quickInputShortcutStatus() {
      return { state: "off" };
    },
  };
}
