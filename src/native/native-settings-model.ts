import { invoke } from "@tauri-apps/api/core";
import { agentSupportsSurface } from "../../shared/agent-catalog";
import type {
  AgentControlPreferences,
  AgentKindId,
  AgentPreferences,
  AgentPreferencesMap,
  GjcPermissionHandling,
  NewSessionChoice,
  ToolViewMode,
} from "../../shared/agent-contract";
import {
  AGENT_KIND_IDS,
  DEFAULT_MODEL_PRESET,
  DEFAULT_TOOL_VIEW_MODE,
  isAgentKindId,
  isToolViewMode,
  parseNotificationPreferences,
} from "../../shared/agent-contract";
import { launchOptions, launchOptionsFault } from "../../shared/agent-launch";
import { parseDesktopIntegration } from "../../shared/desktop-integration";
import {
  isDefaultProjectSettings,
  parseProjectSettings,
  type ProjectSettings,
} from "../../shared/project-settings";
import { resolveAbsolutePath } from "./native-deep-link";

const PERMISSION_MODES = new Set<GjcPermissionHandling>(["prompt", "auto", "always-allow"]);
const DEFAULT_WORKSPACE_LABEL = "내 작업 공간";
const WORKSPACE_LABEL_LIMIT = 60;

export interface PathFact {
  kind: "dir" | "file" | "other" | "missing";
  executable: boolean;
}

export type PathFacts = ReadonlyMap<string, PathFact>;

export type PathInspector = (paths: readonly string[]) => Promise<PathFacts>;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function nativePathInspector(invokeNative: typeof invoke = invoke): PathInspector {
  return async (paths) => {
    const unique = [
      ...new Set(paths.filter((path) => typeof path === "string" && path !== "")),
    ];
    const facts = new Map<string, PathFact>();
    if (unique.length === 0) return facts;
    const raw = await invokeNative<unknown>("native_path_info", { paths: unique });
    if (!Array.isArray(raw)) throw new Error("경로를 확인하지 못했습니다.");
    for (const entry of raw) {
      const info = record(entry);
      if (!info || typeof info.path !== "string") continue;
      const kind =
        info.kind === "dir" || info.kind === "file" || info.kind === "other"
          ? info.kind
          : "missing";
      facts.set(info.path, { kind, executable: info.executable === true });
    }
    return facts;
  };
}

export function validDirectory(facts: PathFacts, value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("/")) return false;
  if (value.split("/").some((segment) => segment.toLowerCase().endsWith(".asar"))) return false;
  return facts.get(value)?.kind === "dir";
}

export function validExecutable(facts: PathFacts, value: unknown): value is string {
  if (value === "") return true;
  if (typeof value !== "string" || !value.startsWith("/")) return false;
  return facts.get(value)?.executable === true;
}

export function validModelPreset(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim().length <= 128 &&
    !/[\p{Cc}\p{Cf}]/u.test(value)
  );
}

export function preferencePaths(value: unknown, defaultWorkspace: string): string[] {
  const candidate = record(value);
  const paths: string[] = [];
  if (defaultWorkspace) paths.push(defaultWorkspace);
  if (!candidate) return paths;
  if (typeof candidate.workspace === "string") paths.push(candidate.workspace);
  if (typeof candidate.gjcExecutable === "string") paths.push(candidate.gjcExecutable);
  const agents = record(candidate.agents);
  if (agents)
    for (const id of AGENT_KIND_IDS) {
      const executable = record(agents[id])?.executable;
      if (typeof executable === "string") paths.push(executable);
    }
  return paths;
}

export function parseNewSessionChoice(value: unknown): NewSessionChoice | undefined {
  const candidate = record(value);
  if (!candidate) return undefined;
  const { agentKind, surface } = candidate;
  if (!isAgentKindId(agentKind) || (surface !== "chat" && surface !== "terminal"))
    return undefined;
  return agentSupportsSurface(agentKind, surface) ? { agentKind, surface } : undefined;
}

function parseAgentPreferences(
  facts: PathFacts,
  agentKind: AgentKindId,
  value: unknown,
): AgentPreferences | undefined {
  const candidate = record(value);
  if (!candidate) return undefined;
  const { executable, launch, promptSuggestions, todoReminder } = candidate;
  const parsed: AgentPreferences = {};
  if (agentKind === "omp" && typeof promptSuggestions === "boolean")
    parsed.promptSuggestions = promptSuggestions;
  if (agentKind === "omp" && typeof todoReminder === "boolean")
    parsed.todoReminder = todoReminder;
  if (typeof executable === "string" && executable !== "" && validExecutable(facts, executable))
    parsed.executable = executable;
  if (launch !== undefined && launchOptionsFault(agentKind, launch) === null) {
    const options = launchOptions(agentKind, launch);
    if (options) parsed.launch = options;
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined;
}

function parseAgents(facts: PathFacts, candidate: Record<string, unknown>): AgentPreferencesMap {
  const stored = record(candidate.agents) ?? {};
  const agents: AgentPreferencesMap = {};
  for (const id of AGENT_KIND_IDS) {
    const parsed = parseAgentPreferences(facts, id, stored[id]);
    if (parsed) agents[id] = parsed;
  }
  const legacy = candidate.gjcExecutable;
  if (
    !agents.gjc?.executable &&
    typeof legacy === "string" &&
    legacy !== "" &&
    validExecutable(facts, legacy)
  )
    agents.gjc = { ...agents.gjc, executable: legacy };
  return agents;
}

function parseNewSession(
  candidate: Record<string, unknown>,
  stored: boolean,
): NewSessionChoice | undefined {
  const chosen = parseNewSessionChoice(candidate.newSession);
  if (chosen) return chosen;
  const saved = candidate.newSession as
    | { agentKind?: unknown; surface?: unknown }
    | null
    | undefined;
  if (saved?.agentKind === "omp" && saved.surface === "terminal")
    return { agentKind: "omp", surface: "chat" };
  if (candidate.newSession === null) return undefined;
  if (candidate.newSessionKind === "cli") return { agentKind: "shell", surface: "terminal" };
  if (candidate.newSessionKind === "app" || (stored && candidate.newSession === undefined))
    return { agentKind: "gjc", surface: "chat" };
  return undefined;
}

export function parsePreferences(
  value: unknown,
  defaultWorkspace: string,
  facts: PathFacts,
  firstRunToolView: ToolViewMode = "reasoning",
): AgentControlPreferences {
  const raw = record(value);
  const stored = raw !== undefined && Object.keys(raw).length > 0;
  const candidate = raw ?? {};
  const workspace = validDirectory(facts, candidate.workspace)
    ? resolveAbsolutePath(candidate.workspace)
    : validDirectory(facts, defaultWorkspace)
      ? resolveAbsolutePath(defaultWorkspace)
      : defaultWorkspace;
  const newSession = parseNewSession(candidate, stored);
  const label =
    typeof candidate.workspaceLabel === "string" ? candidate.workspaceLabel.trim() : "";
  return {
    workspace,
    workspaceLabel:
      label && label !== "Private workspace"
        ? label.slice(0, WORKSPACE_LABEL_LIMIT)
        : DEFAULT_WORKSPACE_LABEL,
    modelPreset: validModelPreset(candidate.modelPreset)
      ? candidate.modelPreset.trim()
      : DEFAULT_MODEL_PRESET,
    permissionHandling: PERMISSION_MODES.has(candidate.permissionHandling as GjcPermissionHandling)
      ? (candidate.permissionHandling as GjcPermissionHandling)
      : "prompt",
    agents: parseAgents(facts, candidate),
    thoughtsExpanded: candidate.thoughtsExpanded === true,
    toolViewMode: isToolViewMode(candidate.toolViewMode)
      ? candidate.toolViewMode
      : firstRunToolView,
    notificationPreferences: parseNotificationPreferences(candidate.notificationPreferences),
    desktopIntegration: parseDesktopIntegration(candidate.desktopIntegration),
    language: candidate.language === "en" ? "en" : "ko",
    runningSubmission: candidate.runningSubmission === "steer" ? "steer" : "queue",
    ...(newSession ? { newSession } : {}),
  };
}

export function firstRunToolView(stored: boolean): ToolViewMode {
  return stored ? "reasoning" : DEFAULT_TOOL_VIEW_MODE;
}

export function validatePreferences(
  value: unknown,
  defaultWorkspace: string,
  facts: PathFacts,
): AgentControlPreferences {
  const candidate = (record(value) ?? {}) as Partial<AgentControlPreferences>;
  const preferences = parsePreferences(value, defaultWorkspace, facts);
  if (!validDirectory(facts, candidate.workspace))
    throw new Error("Workspace must be an existing absolute directory");
  if (!validModelPreset(candidate.modelPreset))
    throw new Error("GJC model profile must be a non-empty profile ID of at most 128 characters");
  if (!PERMISSION_MODES.has(candidate.permissionHandling as GjcPermissionHandling))
    throw new Error("Unsupported GJC permission mode");
  const gjcExecutable = record(candidate.agents)?.gjc;
  const executable = record(gjcExecutable)?.executable;
  if (executable !== undefined && !validExecutable(facts, executable))
    throw new Error("GJC executable must be blank or an executable absolute path");
  if (candidate.thoughtsExpanded !== undefined && typeof candidate.thoughtsExpanded !== "boolean")
    throw new Error("Thought card expansion must be a boolean");
  if (candidate.toolViewMode !== undefined && !isToolViewMode(candidate.toolViewMode))
    throw new Error("Tool view mode must be reader, basic, reasoning, or detailed");
  if (candidate.language !== undefined && candidate.language !== "ko" && candidate.language !== "en")
    throw new Error("UI language must be ko or en");
  return preferences;
}

function withoutExecutable(value: AgentPreferences | undefined): AgentPreferences | undefined {
  if (!value) return undefined;
  const { executable: _executable, ...rest } = value;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export function applyValidatedPreferences(
  current: AgentControlPreferences,
  validated: AgentControlPreferences,
): AgentControlPreferences {
  const { workspace, modelPreset, permissionHandling, agents } = validated;
  const { gjc: _previous, ...others } = current.agents;
  const gjc = agents.gjc?.executable
    ? { ...current.agents.gjc, executable: agents.gjc.executable }
    : withoutExecutable(current.agents.gjc);
  return {
    ...current,
    workspace,
    modelPreset,
    permissionHandling,
    agents: { ...others, ...(gjc ? { gjc } : {}) },
  };
}

export function validWorkspaceLabel(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Workspace name cannot be empty");
  return value.trim().slice(0, WORKSPACE_LABEL_LIMIT);
}

export function validAgentPreferenceChange(
  current: AgentPreferencesMap,
  agentKind: unknown,
  value: unknown,
  facts: PathFacts,
): AgentPreferencesMap {
  if (!isAgentKindId(agentKind)) throw new Error("Unknown agent");
  const change = record(value);
  if (!change) throw new Error("Agent settings must be an object");
  const { executable, launch, promptSuggestions, todoReminder } = change;
  if (executable !== undefined && executable !== "" && !validExecutable(facts, executable))
    throw new Error("Executable must be blank or an executable absolute path");
  if (agentKind === "gjc" && executable !== undefined)
    throw new Error("GJC executable is saved with the GJC settings");
  const fault = launch === undefined ? null : launchOptionsFault(agentKind, launch);
  if (fault) throw new Error(fault);
  if (promptSuggestions !== undefined && (agentKind !== "omp" || typeof promptSuggestions !== "boolean"))
    throw new Error("Prompt suggestions are an omp setting and must be true or false");
  if (todoReminder !== undefined && (agentKind !== "omp" || typeof todoReminder !== "boolean"))
    throw new Error("The todo reminder is an omp setting and must be true or false");
  const next: AgentPreferences = { ...current[agentKind] };
  if (executable !== undefined) {
    if (executable === "") delete next.executable;
    else next.executable = executable as string;
  }
  if (launch !== undefined) {
    const options = launchOptions(agentKind, launch);
    if (options) next.launch = options;
    else delete next.launch;
  }
  if (typeof promptSuggestions === "boolean") next.promptSuggestions = promptSuggestions;
  if (typeof todoReminder === "boolean") next.todoReminder = todoReminder;
  const agents = { ...current };
  if (Object.keys(next).length > 0) agents[agentKind] = next;
  else delete agents[agentKind];
  return agents;
}

export function agentPreferencePaths(value: unknown): string[] {
  const executable = record(value)?.executable;
  return typeof executable === "string" ? [executable] : [];
}

export function preferencesDocument(preferences: AgentControlPreferences): string {
  return JSON.stringify({ ...preferences, newSession: preferences.newSession ?? null });
}

export function parseProjectSettingsDocument(raw: unknown): Map<string, ProjectSettings> {
  const projects = new Map<string, ProjectSettings>();
  const document = record(raw);
  if (!document) return projects;
  const electron = record(document.projects);
  const entries = electron ? Object.entries(electron) : Object.entries(document);
  for (const [root, value] of entries) {
    if (!root || (!electron && !root.startsWith("/"))) continue;
    const settings = parseProjectSettings(value);
    if (!isDefaultProjectSettings(settings)) projects.set(root, settings);
  }
  return projects;
}

export function projectSettingsDocument(projects: ReadonlyMap<string, ProjectSettings>): string {
  return JSON.stringify({ projects: Object.fromEntries(projects) });
}
