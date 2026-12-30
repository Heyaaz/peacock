import { open } from "@tauri-apps/plugin-dialog";
import { legacyImportNotes, parseLegacyImport } from "./native-legacy-import";
import { getLanguage } from "../i18n";

function legacyImportNotesOf(raw: unknown): { legacyImportNotes?: string[] } {
  const parsed = parseLegacyImport(raw);
  return parsed ? { legacyImportNotes: legacyImportNotes(parsed, getLanguage() === "en" ? "en" : "ko") } : {};
}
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
import { isToolViewMode, parseNotificationPreferences } from "../../shared/agent-contract";
import type { AppUpdateInstallResult } from "../../shared/app-update";
import {
  parseDesktopIntegration,
  type DesktopIntegrationPreferences,
} from "../../shared/desktop-integration";
import { launchCheckSatisfied, type EnvironmentReport } from "../../shared/environment-check";
import type { ProjectCommandRules } from "../../shared/command-rules";
import {
  DEFAULT_PROJECT_SETTINGS,
  isDefaultProjectSettings,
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
import type { SystemInfo } from "../../shared/settings-ipc";
import {
  createNativeCommandRulesStore,
  type NativeCommandRulesStore,
} from "./command-rules-store";
import {
  appUpdateFetcher,
  createAnnouncedVersionStore,
  installableStatus,
  NativeAppUpdateMonitor,
} from "./native-app-updates";
import { nativeConfirm, type NativeConfirm } from "./native-confirm";
import {
  checkAttachmentFiles,
  checkAttachmentImages,
  MAX_FILES_PER_MESSAGE,
  MAX_IMAGES_PER_MESSAGE,
  NativeAttachmentLedger,
} from "./native-guards";
import { checkEnvironment, nativeEnvironmentContext } from "./native-environment-check";
import { hostText, setHostLanguage } from "./native-host-text";
import {
  agentPreferencePaths,
  applyValidatedPreferences,
  firstRunToolView,
  nativePathInspector,
  parsePreferences,
  parseNewSessionChoice,
  parseProjectSettingsDocument,
  preferencePaths,
  preferencesDocument,
  projectSettingsDocument,
  validAgentPreferenceChange,
  validatePreferences,
  validWorkspaceLabel,
  type PathInspector,
} from "./native-settings-model";
import {
  nativeDataDir,
  nativeInspectWorkspace,
  nativeRevealDataFolder,
  nativeSaveAttachment,
  nativeSmokeMode,
  nativeStoreRead,
  nativeStoreWrite,
  nativeWorkspace,
} from "./native-bridge";
import { originalPathOf } from "./native-workspace-ops";
import { quickInputShortcutStatus } from "./tauri-quick-input-bridge";

const PREFERENCES_KEY = "themis-native:preferences";
const PROJECT_SETTINGS_KEY = "themis-native:project-settings";
const ENVIRONMENT_KEY = "themis-native:environment";
const PREFERENCES_FILE = "preferences.json";
const PROJECT_SETTINGS_FILE = "project-settings.json";
const ENVIRONMENT_FILE = "environment-state.json";
const GJC_SETTINGS_TIMEOUT_MS = 30_000;
const PROJECT_PATH_LIMIT = 4096;
const SETUP_SCRIPT_DETAIL_LIMIT = 1500;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const FILE_MIME_TYPES: Readonly<Record<string, string>> = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".xml": "application/xml",
  ".csv": "text/csv",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".scss": "text/x-scss",
  ".js": "text/javascript",
  ".jsx": "text/javascript",
  ".mjs": "text/javascript",
  ".cjs": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".py": "text/x-python",
  ".rb": "text/x-ruby",
  ".go": "text/x-go",
  ".rs": "text/x-rust",
  ".java": "text/x-java-source",
  ".kt": "text/x-kotlin",
  ".kts": "text/x-kotlin",
  ".swift": "text/x-swift",
  ".c": "text/x-c",
  ".h": "text/x-c",
  ".cc": "text/x-c++",
  ".cpp": "text/x-c++",
  ".hpp": "text/x-c++",
  ".sh": "text/x-shellscript",
  ".bash": "text/x-shellscript",
  ".zsh": "text/x-shellscript",
  ".fish": "text/x-shellscript",
  ".sql": "application/sql",
  ".graphql": "application/graphql",
  ".ini": "text/plain",
  ".conf": "text/plain",
  ".config": "text/plain",
  ".properties": "text/plain",
};

const fallbackStore = new Map<string, string>();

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
    fallbackStore.set(key, value);
    return;
  }
  fallbackStore.set(key, value);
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
  originalPath?: string;
}

export function attachmentNativePath(attachment: FileAttachment): string | undefined {
  const value = (attachment as TauriFileAttachment).nativePath;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

interface StoredDocument {
  found: boolean;
  value?: unknown;
}

export interface TauriSettingsBridgeOptions {
  invokeNative?: typeof invoke;
  readStore?: (file: string) => Promise<string | null>;
  writeStore?: (file: string, content: string) => Promise<void>;
  defaultWorkspace?: () => Promise<string>;
  inspectPaths?: PathInspector;
  confirm?: NativeConfirm;
  attachments?: NativeAttachmentLedger;
  saveAttachment?: typeof nativeSaveAttachment;
  resolveProjectRoot?: (path: string) => Promise<string>;
  appVersion?: () => Promise<string>;
  smokeMode?: () => Promise<boolean>;
  packaged?: () => Promise<boolean>;
  appUpdates?: Pick<NativeAppUpdateMonitor, "status" | "check">;
  onDesktopIntegration?: (preferences: DesktopIntegrationPreferences) => void | Promise<void>;
  onLanguage?: (language: UiLanguage) => void;
  onPreferencesSaved?: (
    saved: AgentControlPreferences,
    previous: AgentControlPreferences,
  ) => Promise<boolean>;
  onGjcUpdated?: () => Promise<void>;
  onGjcSettingsApplied?: (changes: readonly GjcSettingChange[]) => Promise<void>;
  onViewedSession?: (sessionId: string | null) => void;
  runGjc?: (args: string[]) => Promise<string>;
  onError?: (message: string, error: unknown) => void;
}

export type TauriSettingsBridge = SettingsDesktopBridge & {
  applyModelPreset(modelPreset: string): Promise<AgentControlPreferences>;
};

function gjcSettingChanges(value: unknown): GjcSettingChange[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100)
    throw new Error("GJC setting changes must be a non-empty list");
  return value.map((entry) => {
    const { key, value: setting } = (entry ?? {}) as Record<string, unknown>;
    if (typeof key !== "string" || !/^[A-Za-z0-9_.-]+$/u.test(key))
      throw new Error("Invalid GJC setting key");
    if (typeof setting !== "boolean" && !(typeof setting === "number" && Number.isFinite(setting)))
      throw new Error(`Invalid value for GJC setting ${key}`);
    return { key, value: setting };
  });
}

function validProjectPath(value: unknown): string {
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.length > PROJECT_PATH_LIMIT ||
    /[\0\r\n]/u.test(value)
  )
    throw new Error("Project path is invalid");
  return value;
}

function copySettings(settings: Readonly<ProjectSettings>): ProjectSettings {
  return { ...settings, copyFiles: [...settings.copyFiles] };
}

export function createTauriSettingsBridge(
  commandRules: NativeCommandRulesStore = createNativeCommandRulesStore(),
  options: TauriSettingsBridgeOptions = {},
): TauriSettingsBridge {
  const invokeNative = options.invokeNative ?? invoke;
  const readStore = options.readStore ?? nativeStoreRead;
  const writeStore = options.writeStore ?? nativeStoreWrite;
  const ask = options.confirm ?? nativeConfirm;
  const attachments = options.attachments ?? new NativeAttachmentLedger();
  const saveAttachment = options.saveAttachment ?? nativeSaveAttachment;
  const defaultWorkspace = options.defaultWorkspace ?? (() => nativeWorkspace().catch(() => ""));
  const inspectPaths = options.inspectPaths ?? nativePathInspector(invokeNative);
  const appVersion = options.appVersion ?? (() => getVersion());
  const smokeMode = options.smokeMode ?? nativeSmokeMode;
  const reportError = options.onError ?? ((message, error) => console.error(message, error));
  const resolveProjectRoot = options.resolveProjectRoot ?? (async (path: string) => path);
  const packaged =
    options.packaged ??
    (async () => (await invokeNative<unknown>("native_app_packaged", {})) === true);
  const runGjc =
    options.runGjc ??
    (async (args: string[]) => {
      const output = await invokeNative<unknown>("native_gjc_run", {
        args,
        timeoutMs: GJC_SETTINGS_TIMEOUT_MS,
      });
      if (typeof output !== "string") throw new Error("GJC returned an invalid response");
      return output;
    });
  const announced = createAnnouncedVersionStore(readStore, writeStore);
  const appUpdates =
    options.appUpdates ??
    new NativeAppUpdateMonitor({
      currentVersion: "",
      fetchStatus: async () =>
        appUpdateFetcher({
          currentVersion: await appVersion(),
          invokeNative,
          onError: (error) => reportError("App update check failed", error),
        })(),
      announced,
      notify: async () => undefined,
      onError: reportError,
    });

  const queues = new Map<string, Promise<void>>();
  let preferences: AgentControlPreferences | undefined;
  let preferencesLoading: Promise<AgentControlPreferences> | undefined;
  let preferencesLock: Promise<unknown> = Promise.resolve();
  let projectMap: Map<string, ProjectSettings> | undefined;
  let projectLoading: Promise<Map<string, ProjectSettings>> | undefined;
  let projectLock: Promise<unknown> = Promise.resolve();
  let environmentReady: boolean | undefined;
  let environmentLoading: Promise<boolean> | undefined;

  const scheduleFileWrite = (file: string, content: string): Promise<void> => {
    const operation = (queues.get(file) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => writeStore(file, content));
    queues.set(
      file,
      operation.then(
        () => undefined,
        () => undefined,
      ),
    );
    return operation;
  };

  const mirror = (key: string, value: string): void => {
    try {
      writeText(key, value);
    } catch (error) {
      reportError("Settings mirror write failed", error);
    }
  };

  const loadDocument = async (file: string, key: string): Promise<StoredDocument> => {
    const raw = await readStore(file);
    if (typeof raw === "string") {
      try {
        return { found: true, value: JSON.parse(raw) as unknown };
      } catch (error) {
        reportError(`${file} is not valid JSON`, error);
      }
    }
    const local = readText(key);
    if (local) {
      try {
        const value = JSON.parse(local) as unknown;
        await scheduleFileWrite(file, local);
        return { found: true, value };
      } catch (error) {
        reportError(`Local copy of ${file} is not valid JSON`, error);
      }
    }
    return { found: typeof raw === "string" };
  };

  const exclusive = <T>(lock: "preferences" | "projects", task: () => Promise<T>): Promise<T> => {
    const previous = lock === "preferences" ? preferencesLock : projectLock;
    const run = previous.then(task, task);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    if (lock === "preferences") preferencesLock = settled;
    else projectLock = settled;
    return run;
  };

  const confirmDestructive = async (message: string, detail?: string): Promise<void> => {
    if ((await ask(message, detail)) !== true) throw new Error("Operation cancelled");
  };

  const ensurePreferences = async (): Promise<AgentControlPreferences> => {
    if (preferences) return preferences;
    preferencesLoading ??= (async () => {
      const [document, workspace] = await Promise.all([
        loadDocument(PREFERENCES_FILE, PREFERENCES_KEY),
        defaultWorkspace(),
      ]);
      const facts = await inspectPaths(preferencePaths(document.value, workspace));
      const parsed = parsePreferences(
        document.value,
        workspace,
        facts,
        firstRunToolView(document.found),
      );
      preferences = parsed;
      return parsed;
    })().catch((error: unknown) => {
      preferencesLoading = undefined;
      throw error;
    });
    return preferencesLoading;
  };

  const writePreferences = async (next: AgentControlPreferences): Promise<void> => {
    const document = preferencesDocument(next);
    await scheduleFileWrite(PREFERENCES_FILE, document);
    preferences = next;
    mirror(PREFERENCES_KEY, document);
  };

  const mutate = <T>(
    change: (current: AgentControlPreferences) => Promise<AgentControlPreferences> | AgentControlPreferences,
    result: (saved: AgentControlPreferences) => T,
  ): Promise<T> =>
    exclusive("preferences", async () => {
      const current = await ensurePreferences();
      const next = await change(current);
      await writePreferences(next);
      return result(next);
    });

  const ensureProjectMap = async (): Promise<Map<string, ProjectSettings>> => {
    if (projectMap) return projectMap;
    projectLoading ??= loadDocument(PROJECT_SETTINGS_FILE, PROJECT_SETTINGS_KEY).then(
      (document) => {
        projectMap = parseProjectSettingsDocument(document.value);
        return projectMap;
      },
      (error: unknown) => {
        projectLoading = undefined;
        throw error;
      },
    );
    return projectLoading;
  };

  const entriesFrom = (map: ReadonlyMap<string, ProjectSettings>): ProjectSettingsEntry[] =>
    [...map]
      .map(([root, settings]) => ({ root, settings: copySettings(settings) }))
      .sort((left, right) => left.root.localeCompare(right.root));

  const ensureEnvironmentReady = async (): Promise<boolean> => {
    if (environmentReady !== undefined) return environmentReady;
    environmentLoading ??= loadDocument(ENVIRONMENT_FILE, ENVIRONMENT_KEY).then(
      (document) => {
        const value = document.value as { environmentReady?: unknown } | undefined;
        environmentReady = value?.environmentReady === true;
        return environmentReady;
      },
      (error: unknown) => {
        environmentLoading = undefined;
        throw error;
      },
    );
    return environmentLoading;
  };

  const markEnvironmentReady = async (): Promise<void> => {
    if (await ensureEnvironmentReady()) return;
    const document = JSON.stringify({ environmentReady: true });
    await scheduleFileWrite(ENVIRONMENT_FILE, document);
    environmentReady = true;
    mirror(ENVIRONMENT_KEY, document);
  };

  const listGjcSettingsFromGjc = async (): Promise<GjcSetting[]> =>
    editableGjcSettings(JSON.parse(await runGjc(["config", "list", "--json"])));

  const validateForSave = async (
    candidate: unknown,
  ): Promise<AgentControlPreferences> => {
    const workspace = await defaultWorkspace();
    const facts = await inspectPaths(preferencePaths(candidate, workspace));
    return validatePreferences(candidate, workspace, facts);
  };

  const persistValidated = (validated: AgentControlPreferences) =>
    mutate(
      (current) => applyValidatedPreferences(current, validated),
      (saved) => saved,
    );

  const notifySaved = async (
    saved: AgentControlPreferences,
    previous: AgentControlPreferences,
  ): Promise<boolean> => (await options.onPreferencesSaved?.(saved, previous)) ?? false;

  const readRules = (): Promise<ProjectCommandRules[]> => commandRules.list();

  return {
    async getPreferences() {
      return ensurePreferences();
    },
    async chooseWorkspace(currentPath: string): Promise<string | null> {
      const trimmed = typeof currentPath === "string" && currentPath.startsWith("/")
        ? currentPath.replace(/\/+$/u, "")
        : "";
      const defaultPath = trimmed ? trimmed.slice(0, trimmed.lastIndexOf("/")) || "/" : undefined;
      const selected = await open({
        directory: true,
        multiple: false,
        defaultPath,
        title: hostText("프로젝트 폴더 선택"),
      });
      return typeof selected === "string" ? selected : null;
    },
    async inspectWorkspace(workspace: string) {
      if (typeof workspace !== "string" || !workspace.startsWith("/"))
        return { broad: false, git: false };
      const inspection = await nativeInspectWorkspace(workspace);
      if (!inspection.git) return inspection;
      try {
        const root = await resolveProjectRoot(workspace);
        const settings = (await ensureProjectMap()).get(root);
        return {
          ...inspection,
          ...(settings?.newSessionWorktree ? { newSessionWorktreeRoot: root } : {}),
        };
      } catch (error) {
        reportError("Project settings lookup failed", error);
        return inspection;
      }
    },
    isNativeFile: (file: File) => Boolean(file && typeof file.arrayBuffer === "function"),
    async prepareImages(files: File[]): Promise<ImageAttachment[]> {
      checkAttachmentImages(files);
      const checked = files.map((file) => {
        const dot = file.name.lastIndexOf(".");
        const extension = dot > 0 ? file.name.slice(dot).toLowerCase() : "";
        const mimeType = IMAGE_MIME_TYPES[extension];
        if (!mimeType) throw new Error(`${file.name}은(는) 지원하는 이미지 형식이 아닙니다`);
        if (file.size > MAX_IMAGE_BYTES) throw new Error(`${file.name}은(는) 10 MiB 제한을 초과합니다`);
        return { file, mimeType };
      });
      return Promise.all(
        checked.map(async ({ file, mimeType }) => {
          const data = await readFileData(file);
          return {
            id: `native-image-${crypto.randomUUID()}`,
            name: file.name,
            mimeType,
            token: `native-image-${crypto.randomUUID()}`,
            data,
          };
        }),
      );
    },
    async prepareFiles(files: File[]): Promise<FileAttachment[]> {
      const named = files.filter((file) => file.name);
      checkAttachmentFiles(named);
      const prepared: TauriFileAttachment[] = [];
      try {
        for (const file of named) {
          const data = await readFileData(file);
          const dot = file.name.lastIndexOf(".");
          const extension = dot > 0 ? file.name.slice(dot + 1) : null;
          const nativePath = await saveAttachment(file.name, extension, data);
          const token = `native-file-${crypto.randomUUID()}`;
          attachments.track(token, nativePath);
          const originalPath = originalPathOf(file);
          prepared.push({
            id: `native-file-${crypto.randomUUID()}`,
            name: file.name,
            mimeType:
              (dot > 0 ? FILE_MIME_TYPES[file.name.slice(dot).toLowerCase()] : undefined) ??
              (file.type || "application/octet-stream"),
            size: file.size,
            token,
            nativePath,
            ...(originalPath ? { originalPath } : {}),
          });
        }
      } catch (error) {
        await attachments
          .discard(prepared.map((attachment) => attachment.token))
          .catch((cause: unknown) => reportError("Attachment cleanup failed", cause));
        throw error;
      }
      return prepared;
    },
    async discardAttachments(tokens: string[]) {
      if (
        !Array.isArray(tokens) ||
        tokens.length === 0 ||
        tokens.length > MAX_IMAGES_PER_MESSAGE + MAX_FILES_PER_MESSAGE ||
        tokens.some((token) => typeof token !== "string" || !/^[A-Za-z0-9_-]{1,200}$/u.test(token))
      )
        throw new Error("첨부 권한이 올바르지 않습니다");
      await attachments.discard([...new Set(tokens)]);
    },
    async setWorkspaceLabel(label: string) {
      const workspaceLabel = validWorkspaceLabel(label);
      return mutate(
        (current) => ({ ...current, workspaceLabel }),
        (saved) => saved.workspaceLabel,
      );
    },
    async confirm(message: string, detail?: string) {
      return (await ask(message, detail)) === true;
    },
    async setThoughtsExpanded(expanded: boolean) {
      if (typeof expanded !== "boolean")
        throw new Error("Thought card expansion must be a boolean");
      return mutate(
        (current) => ({ ...current, thoughtsExpanded: expanded }),
        (saved) => saved.thoughtsExpanded,
      );
    },
    async setToolViewMode(mode: ToolViewMode) {
      if (!isToolViewMode(mode))
        throw new Error("Tool view mode must be reader, basic, reasoning, or detailed");
      return mutate(
        (current) => ({ ...current, toolViewMode: mode }),
        (saved) => saved.toolViewMode,
      );
    },
    async setNotificationPreferences(next: NotificationPreferences) {
      const notificationPreferences = parseNotificationPreferences(next);
      return mutate(
        (current) => ({ ...current, notificationPreferences }),
        (saved) => saved.notificationPreferences,
      );
    },
    async setDesktopIntegration(next: DesktopIntegrationPreferences) {
      if (!next || typeof next !== "object" || Array.isArray(next))
        throw new Error("Desktop integration settings must be an object");
      const desktopIntegration = parseDesktopIntegration(next);
      const saved = await mutate(
        (current) => ({ ...current, desktopIntegration }),
        (value) => value.desktopIntegration,
      );
      await options.onDesktopIntegration?.(saved);
      return saved;
    },
    async setLanguage(language: UiLanguage) {
      if (language !== "ko" && language !== "en") throw new Error("UI language must be ko or en");
      const saved = await mutate(
        (current) => ({ ...current, language }),
        (value) => value.language,
      );
      setHostLanguage(saved);
      options.onLanguage?.(saved);
      return saved;
    },
    async setRunningSubmission(value: "queue" | "steer") {
      if (value !== "queue" && value !== "steer")
        throw new Error("Running submission must be queue or steer");
      return mutate(
        (current) => ({ ...current, runningSubmission: value }),
        (saved) => saved.runningSubmission,
      );
    },
    async setNewSession(value: NewSessionChoice | null) {
      if (value === null)
        return mutate(
          (current) => {
            const { newSession: _forgotten, ...rest } = current;
            return rest;
          },
          () => null,
        );
      const newSession = parseNewSessionChoice(value);
      if (!newSession) throw new Error("New session must name an agent and a screen it has");
      return mutate(
        (current) => ({ ...current, newSession }),
        () => newSession,
      );
    },
    async setAgentPreferences(
      agentKind: AgentKindId,
      value: AgentPreferences,
    ): Promise<AgentPreferencesMap> {
      const facts = await inspectPaths(agentPreferencePaths(value));
      return mutate(
        (current) => ({
          ...current,
          agents: validAgentPreferenceChange(current.agents, agentKind, value, facts),
        }),
        (saved) => ({ ...saved.agents }),
      );
    },
    async setViewedSession(sessionId: string | null) {
      if (sessionId !== null && (typeof sessionId !== "string" || !sessionId))
        throw new Error("Viewed session must be a session ID or null");
      options.onViewedSession?.(sessionId);
    },
    async savePreferences(next: AgentControlPreferences) {
      const validated = await validateForSave(next);
      await confirmDestructive(
        "런타임 설정을 적용할까요? GJC 연결이 다시 시작될 수 있습니다.",
        `${validated.workspace} · ${validated.modelPreset} · ${validated.permissionHandling}`,
      );
      const previous = await ensurePreferences();
      const saved = await persistValidated(validated);
      return { preferences: saved, runtimeReconnected: await notifySaved(saved, previous) };
    },
    async applyModelPreset(modelPreset: string) {
      const current = await ensurePreferences();
      const validated = await validateForSave({ ...current, modelPreset });
      const saved = await persistValidated(validated);
      await notifySaved(saved, current);
      return saved;
    },
    async getAppUpdateStatus() {
      return installableStatus(appUpdates.status(), await packaged());
    },
    async checkAppUpdate() {
      const status = await appUpdates.check({ notify: false });
      return installableStatus(status, await packaged());
    },
    async installAppUpdate(): Promise<AppUpdateInstallResult> {
      if (!(await packaged())) throw new Error("이 빌드에서는 앱 업데이트를 설치할 수 없습니다.");
      await confirmDestructive(
        "Themis를 새 버전으로 바꾸고 앱을 다시 열까요? 지금 열린 세션은 앱이 다시 뜬 뒤에도 남아 있습니다.",
      );
      return invokeNative<AppUpdateInstallResult>("native_app_update_install", {});
    },
    async checkGjcUpdate() {
      return invokeNative<GjcUpdateStatus>("native_gjc_update_check", {});
    },
    async installGjcUpdate() {
      await confirmDestructive("GJC를 업데이트할까요? 업데이트 후 GJC runtime이 다시 연결됩니다.");
      const status = await invokeNative<GjcUpdateStatus>("native_gjc_update_install", {});
      await options.onGjcUpdated?.();
      return status;
    },
    async checkEnvironment(): Promise<EnvironmentReport> {
      const current = await ensurePreferences();
      const report = await checkEnvironment(
        nativeEnvironmentContext({
          modelPreset: current.modelPreset,
          gjcRequired: current.newSession?.agentKind === "gjc",
          invokeNative,
        }),
      );
      if (launchCheckSatisfied(report.rows)) await markEnvironmentReady();
      return report;
    },
    async listGjcSettings() {
      return listGjcSettingsFromGjc();
    },
    async applyGjcSettings(changes: GjcSettingChange[]) {
      const parsed = gjcSettingChanges(changes);
      await confirmDestructive(
        "GJC 설정을 바꿀까요?",
        [
          hostText("터미널의 GJC에도 같이 적용됩니다."),
          parsed.map((change) => `${change.key} = ${change.value}`).join("\n"),
        ].join("\n\n"),
      );
      const offered = new Map(
        (await listGjcSettingsFromGjc()).map((setting) => [setting.key, setting]),
      );
      for (const change of parsed) {
        const setting = offered.get(change.key);
        if (!setting) throw new Error(`GJC setting ${change.key} cannot be changed here`);
        if (
          typeof change.value !== setting.type ||
          (setting.type === "number" && !Number.isFinite(change.value))
        )
          throw new Error(`GJC setting ${change.key} needs a ${setting.type}`);
      }
      for (const change of parsed)
        await runGjc(["config", "set", change.key, String(change.value)]);
      const listing = await listGjcSettingsFromGjc();
      await options.onGjcSettingsApplied?.(parsed);
      return listing;
    },
    async listCommandRules() {
      return readRules();
    },
    async getSystemInfo(): Promise<SystemInfo> {
      const [version, userData, legacy] = await Promise.all([
        appVersion(),
        nativeDataDir(),
        invokeNative<unknown>("native_legacy_info", {}),
      ]);
      const info = (legacy && typeof legacy === "object" ? legacy : {}) as Record<string, unknown>;
      const record = (info.migration ?? undefined) as Record<string, unknown> | undefined;
      const migratedAt = record && typeof record.migratedAtMs === "number" ? record.migratedAtMs : undefined;
      const migration =
        record && typeof record.from === "string" && migratedAt !== undefined
          ? {
              from: record.from,
              migratedAt: new Date(migratedAt).toISOString(),
              files: Number(record.files) || 0,
              bytes: Number(record.bytes) || 0,
            }
          : undefined;
      return {
        appVersion: version,
        userData,
        ...(migration ? { migration } : {}),
        ...(typeof info.legacyUserData === "string" ? { legacyUserData: info.legacyUserData } : {}),
        ...legacyImportNotesOf(info.legacyImport),
      };
    },
    async revealDataFolder() {
      await nativeRevealDataFolder();
    },
    async removeCommandRule(root: string, prefix: string) {
      if (typeof root !== "string" || !root || root.length > PROJECT_PATH_LIMIT)
        throw new Error("Command rule project is invalid");
      if (typeof prefix !== "string" || !prefix || prefix.length > 200)
        throw new Error("Command rule prefix is invalid");
      return commandRules.remove(root, prefix);
    },
    async listProjectSettings() {
      return entriesFrom(await ensureProjectMap());
    },
    async setProjectSettings(projectPath: string, settings: ProjectSettings) {
      const path = validProjectPath(projectPath);
      const fault = projectSettingsFault(settings);
      if (fault) throw new Error(fault);
      const next = parseProjectSettings(settings);
      return exclusive("projects", async () => {
        const root = await resolveProjectRoot(path);
        const current = await ensureProjectMap();
        const previous = current.get(root) ?? DEFAULT_PROJECT_SETTINGS;
        if (next.setupScript && next.setupScript !== previous.setupScript) {
          await confirmDestructive(
            "setup 스크립트를 저장할까요? 이 프로젝트의 새 worktree를 만들 때마다 실행됩니다.",
            `${path}\n\n${
              next.setupScript.length > SETUP_SCRIPT_DETAIL_LIMIT
                ? `${next.setupScript.slice(0, SETUP_SCRIPT_DETAIL_LIMIT)}…`
                : next.setupScript
            }`,
          );
        }
        const updated = new Map(current);
        if (isDefaultProjectSettings(next)) updated.delete(root);
        else updated.set(root, next);
        const document = projectSettingsDocument(updated);
        await scheduleFileWrite(PROJECT_SETTINGS_FILE, document);
        projectMap = updated;
        mirror(PROJECT_SETTINGS_KEY, document);
        return entriesFrom(updated);
      });
    },
    async environmentCheckDue() {
      if (await smokeMode()) return false;
      return !(await ensureEnvironmentReady());
    },
    async quickInputShortcutStatus() {
      return quickInputShortcutStatus(invokeNative);
    },
  };
}
