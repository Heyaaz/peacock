
export interface ProjectSettings {
  newSessionWorktree: boolean;
  setupScript: string;
  copyFiles: string[];
}

export const DEFAULT_PROJECT_SETTINGS: Readonly<ProjectSettings> = Object.freeze({
  newSessionWorktree: false,
  setupScript: "",
  copyFiles: [],
});

export const PROJECT_SETTINGS_LIMITS = {
  setupScriptLength: 8000,
  copyFiles: 50,
  copyPathLength: 512,
} as const;

export interface ProjectSettingsEntry {
  root: string;
  settings: ProjectSettings;
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code < 32 || code === 127;
  });
}

export function normalizeCopyPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || text.length > PROJECT_SETTINGS_LIMITS.copyPathLength) return undefined;
  if (hasControlCharacter(text) || text.includes("\\")) return undefined;
  if (text.startsWith("/") || text.startsWith("~") || text.endsWith("/")) return undefined;
  const segments = text.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0) return undefined;
  if (segments.some((segment) => segment === ".." || segment.toLowerCase() === ".git")) return undefined;
  return segments.join("/");
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function copyList(value: unknown, onInvalid?: (entry: unknown) => void): string[] {
  if (!Array.isArray(value)) return [];
  const paths: string[] = [];
  for (const entry of value) {
    const normalized = normalizeCopyPath(entry);
    if (!normalized) onInvalid?.(entry);
    else if (!paths.includes(normalized)) paths.push(normalized);
  }
  return paths;
}

function validScript(value: unknown): value is string {
  return typeof value === "string" && value.length <= PROJECT_SETTINGS_LIMITS.setupScriptLength && !value.includes("\0");
}

export function parseProjectSettings(value: unknown): ProjectSettings {
  const record = asRecord(value);
  if (!record) return { ...DEFAULT_PROJECT_SETTINGS, copyFiles: [] };
  return {
    newSessionWorktree: record.newSessionWorktree === true,
    setupScript: validScript(record.setupScript) ? record.setupScript.trim() : "",
    copyFiles: copyList(record.copyFiles).slice(0, PROJECT_SETTINGS_LIMITS.copyFiles),
  };
}

export function projectSettingsFault(value: unknown): string | null {
  const record = asRecord(value);
  if (!record) return "Project settings are required";
  if (typeof record.newSessionWorktree !== "boolean") return "Project settings need newSessionWorktree";
  if (!validScript(record.setupScript)) return "Project setup script is invalid";
  if (!Array.isArray(record.copyFiles)) return "Project copy files must be a list";
  if (record.copyFiles.length > PROJECT_SETTINGS_LIMITS.copyFiles) return "Project copy files has too many entries";
  let invalid: unknown;
  copyList(record.copyFiles, (entry) => {
    invalid ??= entry;
  });
  return invalid === undefined ? null : `Project copy path is invalid: ${String(invalid).slice(0, 80)}`;
}

export function isDefaultProjectSettings(settings: ProjectSettings): boolean {
  return !settings.newSessionWorktree && settings.setupScript === "" && settings.copyFiles.length === 0;
}
