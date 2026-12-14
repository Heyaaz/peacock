import { spawn } from "node:child_process";
import type {
  ModelKind,
  ModelRoleSection,
  ModelSettingsChange,
  ModelSettingsModel,
  ModelSettingsProvider,
  ModelSettingsRole,
  ModelSettingsSnapshot,
} from "../../shared/model-settings.js";
import { withoutInherited } from "../herdr-core/env.js";
import { record, string } from "../herdr-core/transcript/transcript-records.js";

export const OMP_MODEL_ROLES: readonly { id: string; tag: string; name: string; section: ModelRoleSection }[] = [
  { id: "default", tag: "DEFAULT", name: "Default", section: "chat" },
  { id: "smol", tag: "SMOL", name: "Fast", section: "chat" },
  { id: "slow", tag: "SLOW", name: "Thinking", section: "chat" },
  { id: "vision", tag: "VISION", name: "Vision", section: "chat" },
  { id: "plan", tag: "PLAN", name: "Architect", section: "chat" },
  { id: "commit", tag: "COMMIT", name: "Commit", section: "chat" },
  { id: "tiny", tag: "TINY", name: "Tiny", section: "chat" },
  { id: "memory", tag: "MEMORY", name: "Memory", section: "chat" },
  { id: "task", tag: "TASK", name: "Subtask", section: "chat" },
  { id: "advisor", tag: "ADVISOR", name: "Advisor", section: "chat" },
  { id: "widget", tag: "WIDGET", name: "Job widgets", section: "chat" },
  { id: "image", tag: "IMAGE", name: "Image generation", section: "kind" },
  { id: "web", tag: "WEB", name: "Web search", section: "kind" },
  { id: "speech", tag: "SPEECH", name: "Speech", section: "kind" },
  { id: "dictation", tag: "DICTATION", name: "Dictation", section: "kind" },
  { id: "judge", tag: "JUDGE", name: "Judge", section: "kind" },
];

export const ROLE_THINKING_LEVELS: readonly string[] = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"];
const DEFAULT_THINKING_LEVELS: readonly string[] = ["minimal", "low", "medium", "high", "xhigh", "max", "persistent", "auto"];
const PRESET_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/u;
const ROLE_ID = /^[A-Za-z][A-Za-z0-9_-]*$/u;
const CONFIG_TIMEOUT_MS = 15_000;
const SETTLE_ATTEMPTS = 20;
const SETTLE_DELAY_MS = 150;

export type OmpConfigRunner = (args: readonly string[]) => Promise<string>;

export function ompConfigRunner(options: {
  binary: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
}): OmpConfigRunner {
  return (args) =>
    new Promise<string>((resolve, reject) => {
      const [command, argv] = withoutInherited(options.binary, ["config", ...args]);
      const child = spawn(command, argv, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let finished = false;
      const finish = (action: () => void): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        action();
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() => reject(new Error(`omp config ${args.slice(0, 2).join(" ")} timed out`)));
      }, options.timeoutMs ?? CONFIG_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer | string) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer | string) => (stderr += chunk.toString()));
      child.on("error", (error) => finish(() => reject(error)));
      child.on("close", (code) =>
        finish(() => {
          if (code === 0) resolve(stdout);
          else reject(new Error(`omp config ${args.slice(0, 2).join(" ")} failed: ${(stderr || stdout).trim() || `exit ${code}`}`));
        }),
      );
    });
}


export interface OmpPreset {
  modelRoles: Record<string, string | null>;
  defaultThinkingLevel?: string;
}

export interface OmpSettings {
  modelRoles: Record<string, string>;
  fallbackChains: Record<string, string[]>;
  cycleOrder: string[];
  presets: Record<string, OmpPreset>;
  modelPreset?: string;
  defaultThinkingLevel?: string;
  compaction: { thresholdTokens?: number; thresholdPercent?: number; modelThresholds: Record<string, number> };
}

type ConfigList = Record<string, { value?: unknown } | undefined>;

export async function readOmpSettings(run: OmpConfigRunner): Promise<OmpSettings> {
  const text = await run(["list", "--json"]);
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end < start) throw new Error("omp config list answered no JSON");
  const list = JSON.parse(text.slice(start, end + 1)) as ConfigList;
  if (!list.modelRoles) throw new Error("omp config list has no modelRoles");
  const value = (key: string): unknown => list[key]?.value;
  const positive = (entry: unknown): number | undefined => (typeof entry === "number" && Number.isFinite(entry) && entry > 0 ? entry : undefined);
  const thresholdTokens = positive(value("compaction.thresholdTokens"));
  const thresholdPercent = positive(value("compaction.thresholdPercent"));
  const modelPreset = string(value("modelPreset"));
  const defaultThinkingLevel = string(value("defaultThinkingLevel"));
  return {
    modelRoles: stringRecord(value("modelRoles")),
    fallbackChains: Object.fromEntries(
      Object.entries(record(value("retry.fallbackChains"))).flatMap(([key, chain]) => {
        const models = stringList(chain);
        return models.length > 0 ? [[key, models]] : [];
      }),
    ),
    cycleOrder: stringList(value("cycleOrder")),
    presets: Object.fromEntries(Object.entries(record(value("modelPresets"))).map(([name, preset]) => [name, ompPreset(preset)])),
    ...(modelPreset ? { modelPreset } : {}),
    ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
    compaction: {
      ...(thresholdTokens !== undefined ? { thresholdTokens } : {}),
      ...(thresholdPercent !== undefined ? { thresholdPercent } : {}),
      modelThresholds: Object.fromEntries(
        Object.entries(record(value("compaction.modelThresholds"))).flatMap(([model, tokens]) => {
          const limit = positive(tokens);
          return limit === undefined ? [] : [[model, limit]];
        }),
      ),
    },
  };
}

function stringRecord(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(record(value)).flatMap(([key, entry]) => (typeof entry === "string" && entry.trim() ? [[key, entry.trim()]] : [])));
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.flatMap((entry) => (typeof entry === "string" && entry.trim() ? [entry.trim()] : [])) : [];
}

function ompPreset(value: unknown): OmpPreset {
  const entry = record(value);
  const level = string(entry.defaultThinkingLevel);
  return {
    modelRoles: Object.fromEntries(
      Object.entries(record(entry.modelRoles)).flatMap(([role, model]): [string, string | null][] =>
        model === null ? [[role, null]] : typeof model === "string" && model.trim() ? [[role, model.trim()]] : [],
      ),
    ),
    ...(level ? { defaultThinkingLevel: level } : {}),
  };
}


export function parseRoleValue(value: string): { model: string; thinking?: string } {
  const at = value.lastIndexOf(":");
  const level = at > 0 ? value.slice(at + 1) : "";
  if (ROLE_THINKING_LEVELS.includes(level)) return { model: value.slice(0, at), thinking: level };
  return { model: value };
}

export function formatRoleValue(model: string, thinking?: string): string {
  return thinking ? `${model}:${thinking}` : model;
}

function activeConfigPreset(settings: OmpSettings): string | undefined {
  return settings.modelPreset && settings.presets[settings.modelPreset] ? settings.modelPreset : undefined;
}

export function effectiveRoles(settings: OmpSettings): Record<string, string> {
  const roles = { ...settings.modelRoles };
  const preset = activeConfigPreset(settings);
  if (!preset) return roles;
  for (const [role, model] of Object.entries(settings.presets[preset]!.modelRoles)) {
    if (model === null) delete roles[role];
    else roles[role] = model;
  }
  return roles;
}

export function activePresetOf(settings: OmpSettings): string | null {
  const running = activeConfigPreset(settings);
  if (running) return running;
  const roles = effectiveRoles(settings);
  for (const [name, preset] of Object.entries(settings.presets)) {
    const own = Object.entries(preset.modelRoles);
    if (own.length > 0 && own.every(([role, model]) => (model === null ? !(role in roles) : roles[role] === model))) return name;
  }
  return null;
}


export interface RoleExpectation {
  roles: Record<string, string>;
  removed: string[];
}

async function writeSetting(run: OmpConfigRunner, key: string, value: unknown): Promise<void> {
  await run(["set", key, JSON.stringify(value)]);
}

function roleId(value: string): string {
  if (!ROLE_ID.test(value)) throw new Error(`Invalid model role: ${value}`);
  return value;
}

function modelSelector(value: string): string {
  const model = value.trim();
  if (!model) throw new Error("A model is needed");
  return model;
}

async function leavePreset(run: OmpConfigRunner, settings: OmpSettings): Promise<void> {
  const preset = activeConfigPreset(settings);
  if (!preset) return;
  const level = settings.presets[preset]!.defaultThinkingLevel;
  if (level && level !== settings.defaultThinkingLevel && DEFAULT_THINKING_LEVELS.includes(level)) await run(["set", "defaultThinkingLevel", level]);
  await run(["reset", "modelPreset"]);
}

export async function applyModelSettingsChange(run: OmpConfigRunner, change: ModelSettingsChange): Promise<RoleExpectation | undefined> {
  const settings = await readOmpSettings(run);
  switch (change.type) {
    case "role": {
      const role = roleId(change.role);
      const roles = effectiveRoles(settings);
      if (change.model === null) delete roles[role];
      else {
        const given = parseRoleValue(modelSelector(change.model));
        const previous = roles[role] ? parseRoleValue(roles[role]!) : undefined;
        if (change.thinking && !ROLE_THINKING_LEVELS.includes(change.thinking)) throw new Error(`Unknown thinking level: ${change.thinking}`);
        const thinking = change.thinking === undefined ? (given.thinking ?? (previous?.model === given.model ? previous.thinking : undefined)) : (change.thinking ?? undefined);
        roles[role] = formatRoleValue(given.model, thinking);
      }
      await writeSetting(run, "modelRoles", roles);
      await leavePreset(run, settings);
      return { roles, removed: Object.keys(effectiveRoles(settings)).filter((id) => !(id in roles)) };
    }
    case "fallbacks": {
      const role = roleId(change.role);
      const chain = [...new Set(change.chain.map((model) => modelSelector(model)))];
      const chains = { ...settings.fallbackChains };
      if (chain.length === 0) delete chains[role];
      else chains[role] = chain;
      await writeSetting(run, "retry.fallbackChains", chains);
      return undefined;
    }
    case "cycle":
      await writeSetting(run, "cycleOrder", [...new Set(change.order.map(roleId))]);
      return undefined;
    case "compaction": {
      const model = modelSelector(change.model);
      const thresholds = { ...settings.compaction.modelThresholds };
      if (change.tokens === null) delete thresholds[model];
      else {
        if (!Number.isSafeInteger(change.tokens) || change.tokens <= 0) throw new Error("A compaction threshold is a positive number of tokens");
        thresholds[model] = change.tokens;
      }
      await writeSetting(run, "compaction.modelThresholds", thresholds);
      return undefined;
    }
    case "save-preset": {
      const name = change.name.trim();
      if (!PRESET_NAME.test(name)) throw new Error(`Invalid preset name "${name}": use a letter, then letters, digits, - or _`);
      const running = activeConfigPreset(settings);
      const level = (running ? settings.presets[running]!.defaultThinkingLevel : undefined) ?? settings.defaultThinkingLevel;
      await writeSetting(run, "modelPresets", { ...settings.presets, [name]: { modelRoles: effectiveRoles(settings), ...(level ? { defaultThinkingLevel: level } : {}) } });
      return undefined;
    }
    case "apply-preset": {
      const preset = settings.presets[change.name];
      if (!preset) throw new Error(`Model preset not found: ${change.name}`);
      const roles = effectiveRoles(settings);
      const removed: string[] = [];
      for (const [role, model] of Object.entries(preset.modelRoles)) {
        if (model !== null) roles[role] = model;
        else if (role in roles) {
          delete roles[role];
          removed.push(role);
        }
      }
      await writeSetting(run, "modelRoles", roles);
      if (preset.defaultThinkingLevel && DEFAULT_THINKING_LEVELS.includes(preset.defaultThinkingLevel)) await run(["set", "defaultThinkingLevel", preset.defaultThinkingLevel]);
      if (activeConfigPreset(settings)) await run(["reset", "modelPreset"]);
      return { roles, removed };
    }
  }
}

export interface OmpModelCatalog {
  picker: Record<string, unknown>;
  available?: Record<string, unknown> | undefined;
  login?: Record<string, unknown> | undefined;
}

const THINKING_ORDER = ROLE_THINKING_LEVELS;

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function modelKind(id: string): ModelKind {
  return /embedding/iu.test(id) ? "embedding" : "chat";
}

export function pickerShowsRoles(expectation: RoleExpectation, picker: Record<string, unknown>): boolean {
  const rows = (Array.isArray(picker.rows) ? picker.rows.map(record) : []).map((row) => ({
    value: `${string(row.provider) ?? ""}/${string(row.id) ?? ""}`,
    set: new Set((Array.isArray(row.roles) ? row.roles.map(record) : []).filter((entry) => entry.auto !== true).flatMap((entry) => (string(entry.role) ? [string(entry.role)!] : []))),
  }));
  for (const [role, value] of Object.entries(expectation.roles)) {
    const row = rows.find((candidate) => candidate.value === parseRoleValue(value).model);
    if (row && !row.set.has(role)) return false;
  }
  return !rows.some((row) => expectation.removed.some((role) => row.set.has(role)));
}

export function buildModelSettingsSnapshot(settings: OmpSettings, catalog: OmpModelCatalog): ModelSettingsSnapshot {
  const facts = new Map<string, Record<string, unknown>>();
  for (const model of Array.isArray(catalog.available?.models) ? catalog.available.models.map(record) : []) {
    const provider = string(model.provider);
    const id = string(model.id);
    if (provider && id) facts.set(`${provider}/${id}`, model);
  }
  const recentCount = typeof catalog.picker.recent === "number" ? catalog.picker.recent : 0;
  const rows = Array.isArray(catalog.picker.rows) ? catalog.picker.rows.map(record) : [];
  const models: ModelSettingsModel[] = [];
  const seen = new Set<string>();
  const autoModels = new Map<string, string>();
  const toModel = (provider: string, id: string, row: Record<string, unknown>, index: number): ModelSettingsModel => {
    const value = `${provider}/${id}`;
    const model = facts.get(value) ?? {};
    const cost = record(model.cost);
    const identity = record(model.identity);
    const roles = (Array.isArray(row.roles) ? row.roles.map(record) : []).flatMap((entry) => {
      const role = string(entry.role);
      return role ? [{ role, ...(entry.auto === true ? { auto: true } : {}) }] : [];
    });
    for (const entry of roles) if (entry.auto && !autoModels.has(entry.role)) autoModels.set(entry.role, value);
    const levels = Array.isArray(row.thinking) ? row.thinking.filter((level): level is string => typeof level === "string") : [];
    const input = Array.isArray(model.input) ? model.input.filter((kind): kind is string => typeof kind === "string") : [];
    const imageGeneration = string(model.imageModel) !== undefined;
    const webSearch = string(model.webSearchModel) !== undefined || string(model.webSearch) !== undefined;
    return {
      value,
      provider,
      id,
      name: string(row.name, model.name) ?? id,
      kind: modelKind(id),
      family: string(identity.family) ?? provider,
      ...(finiteNumber(model.int) !== undefined ? { intelligence: finiteNumber(model.int)! } : {}),
      ...(finiteNumber(model.tps) !== undefined ? { tokensPerSecond: finiteNumber(model.tps)! } : {}),
      ...(finiteNumber(model.contextWindow) !== undefined ? { contextWindow: finiteNumber(model.contextWindow)! } : {}),
      ...(finiteNumber(model.maxTokens) !== undefined ? { maxOutput: finiteNumber(model.maxTokens)! } : {}),
      ...(finiteNumber(cost.input) !== undefined && finiteNumber(cost.output) !== undefined ? { cost: { input: finiteNumber(cost.input)!, output: finiteNumber(cost.output)! } } : {}),
      ...(input.length > 0 ? { input } : {}),
      ...(typeof model.reasoning === "boolean" ? { reasoning: model.reasoning } : {}),
      ...(levels.length > 0 ? { thinkingLevels: levels } : {}),
      ...(roles.length > 0 ? { roles } : {}),
      ...(row.current === true ? { current: true } : {}),
      ...(index < recentCount ? { recent: true } : {}),
      ...(imageGeneration ? { imageGeneration: true } : {}),
      ...(webSearch ? { webSearch: true } : {}),
    };
  };
  rows.forEach((row, index) => {
    const provider = string(row.provider);
    const id = string(row.id);
    if (!provider || !id || seen.has(`${provider}/${id}`)) return;
    seen.add(`${provider}/${id}`);
    models.push(toModel(provider, id, row, index));
  });
  for (const [value, model] of facts) {
    if (seen.has(value)) continue;
    seen.add(value);
    models.push(toModel(string(model.provider)!, string(model.id)!, {}, Number.MAX_SAFE_INTEGER));
  }

  const signedIn = new Map<string, boolean>();
  for (const provider of Array.isArray(catalog.login?.providers) ? catalog.login.providers.map(record) : []) {
    const id = string(provider.id);
    if (id && typeof provider.authenticated === "boolean") signedIn.set(id, provider.authenticated);
  }
  const counts = new Map<string, number>();
  for (const model of models) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
  const providers: ModelSettingsProvider[] = [...counts].map(([id, count]) => ({ id, models: count, ...(signedIn.has(id) ? { signedIn: signedIn.get(id)! } : {}) }));

  const roles = effectiveRoles(settings);
  const known = new Set(OMP_MODEL_ROLES.map((role) => role.id));
  const roleIds = (value: string): boolean => known.has(value) || (/^[A-Za-z][A-Za-z0-9_-]*$/u.test(value) && !value.includes("/"));
  const custom = [...new Set([...Object.keys(roles), ...settings.cycleOrder, ...Object.keys(settings.fallbackChains)])].filter((id) => !known.has(id) && roleIds(id));
  const definitions: { id: string; tag: string; name: string; section: ModelRoleSection; custom?: boolean }[] = [
    ...OMP_MODEL_ROLES,
    ...custom.map((id) => ({ id, tag: id.toUpperCase(), name: id, section: "chat" as const, custom: true })),
  ];
  const roleRows: ModelSettingsRole[] = definitions.map((definition) => {
    const configured = roles[definition.id] ? parseRoleValue(roles[definition.id]!) : undefined;
    const cycle = settings.cycleOrder.indexOf(definition.id);
    const auto = configured ? undefined : autoModels.get(definition.id);
    return {
      id: definition.id,
      tag: definition.tag,
      description: definition.name,
      section: definition.section,
      ...(configured ? { model: configured.model } : {}),
      ...(auto ? { autoModel: auto } : {}),
      ...(configured?.thinking ? { thinking: configured.thinking } : {}),
      fallbacks: settings.fallbackChains[definition.id] ?? [],
      ...(cycle >= 0 ? { cycle: cycle + 1 } : {}),
      ...(definition.custom ? { custom: true } : {}),
    };
  });

  const offered = new Set(models.flatMap((model) => model.thinkingLevels ?? []));
  const levels = THINKING_ORDER.filter((level) => offered.size === 0 || offered.has(level));
  const current = models.find((model) => model.current);
  return {
    models,
    roles: roleRows,
    providers,
    presets: Object.keys(settings.presets),
    activePreset: activePresetOf(settings),
    compaction: {
      ...(settings.compaction.thresholdTokens !== undefined ? { thresholdTokens: settings.compaction.thresholdTokens } : {}),
      ...(settings.compaction.thresholdPercent !== undefined ? { thresholdPercent: settings.compaction.thresholdPercent } : {}),
      modelThresholds: settings.compaction.modelThresholds,
    },
    thinkingLevels: levels,
    ...(settings.defaultThinkingLevel ? { defaultThinkingLevel: settings.defaultThinkingLevel } : {}),
    ...(current ? { currentModel: current.value } : {}),
  };
}

export const MODEL_SETTLE = { attempts: SETTLE_ATTEMPTS, delayMs: SETTLE_DELAY_MS } as const;
