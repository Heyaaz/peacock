import { invoke } from "@tauri-apps/api/core";
import {
  GJC_AGENT_ROLES,
  type GjcAgentRole,
  type ModelRoleSource,
  type ModelSettingsChange,
  type ModelSettingsModel,
  type ModelSettingsRole,
  type ModelSettingsScope,
  type ModelSettingsSnapshot,
} from "../../shared/model-settings";
import { record, string } from "../../shared/omp-rpc/transcript-records";

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "persistent"];
const CATALOG_MS = 60_000;
const DESCRIPTIONS: Readonly<Record<string, string>> = {
  default: "대화 기본 모델",
  executor: "구현",
  planner: "계획",
  architect: "설계·분석",
  critic: "검토",
};
const SOURCES: Readonly<Record<string, ModelRoleSource>> = {
  session: "session",
  profile: "preset",
  runtime: "preset",
  global: "global",
};

export interface GjcSessionRef {
  acpSessionId: string;
  workspace: string;
}

export interface GjcRoleModelsDeps {
  run?: (args: string[], cwd: string) => Promise<string>;
  listModels?: () => Promise<string>;
  now?: () => number;
}

interface GjcRoleRow {
  role: string;
  target?: string;
  model?: string;
  thinking?: string;
  source: ModelRoleSource;
  global: string[];
}

export function splitSelector(value: string): { model: string; thinking?: string } {
  const at = value.lastIndexOf(":");
  const level = at > 0 ? value.slice(at + 1) : "";
  return THINKING_LEVELS.includes(level) ? { model: value.slice(0, at), thinking: level } : { model: value };
}

function tokens(value: string): number | undefined {
  const match = /^(\d+(?:\.\d+)?)([KM]?)$/u.exec(value);
  if (!match) return undefined;
  return Math.round(Number(match[1]) * (match[2] === "M" ? 1_000_000 : match[2] === "K" ? 1_000 : 1));
}

export function parseGjcModels(listing: string): ModelSettingsModel[] {
  const lines = listing.split(/\r?\n/u);
  const header = lines.findIndex((line) => /^provider\s{2,}model\s{2,}context\s{2,}max-out\s{2,}thinking\s{2,}images\s*$/u.test(line));
  if (header < 0) return [];
  return lines.slice(header + 1).flatMap((line): ModelSettingsModel[] => {
    const row = /^(\S+)\s{2,}(\S+)\s{2,}(\S+)\s{2,}(\S+)\s{2,}(\S+)\s{2,}(yes|no)\s*$/u.exec(line);
    if (!row) return [];
    const [, provider, id, context, output, thinking, images] = row as unknown as string[];
    const contextWindow = tokens(context!);
    const maxOutput = tokens(output!);
    const thinkingLevels = thinking!.split(",").filter((level) => THINKING_LEVELS.includes(level));
    return [
      {
        value: `${provider}/${id}`,
        provider: provider!,
        id: id!,
        name: id!,
        kind: "chat",
        ...(contextWindow !== undefined ? { contextWindow } : {}),
        ...(maxOutput !== undefined ? { maxOutput } : {}),
        input: images === "yes" ? ["text", "image"] : ["text"],
        reasoning: thinkingLevels.length > 0,
        thinkingLevels,
      },
    ];
  });
}

function parseRow(value: unknown): GjcRoleRow[] {
  const row = record(value);
  const role = string(row.role);
  if (!role) return [];
  const effective = record(row.effective);
  const provider = string(effective.provider);
  const modelId = string(effective.modelId);
  const thinking = string(effective.thinkingLevel);
  const target = string(row.target);
  const chosen = [row.configured].flat().find((entry): entry is string => typeof entry === "string" && entry.length > 0);
  const configured = chosen === undefined ? undefined : splitSelector(chosen);
  return [
    {
      role,
      ...(target ? { target } : {}),
      ...(provider && modelId ? { model: `${provider}/${modelId}`, ...(thinking ? { thinking } : {}) } : (configured ?? {})),
      source: SOURCES[string(row.source) ?? ""] ?? "default",
      global: Array.isArray(row.global) ? row.global.filter((entry): entry is string => typeof entry === "string") : [],
    },
  ];
}

function rows(value: unknown): GjcRoleRow[] {
  return Array.isArray(value) ? value.flatMap(parseRow) : [];
}

function settingsRole(row: GjcRoleRow, scope: ModelSettingsScope): ModelSettingsRole {
  const base = {
    id: row.role,
    tag: row.role.toUpperCase(),
    description: DESCRIPTIONS[row.role] ?? "",
    section: "chat" as const,
    source: row.source,
  };
  if (scope === "session")
    return {
      ...base,
      ...(row.model ? (row.source === "session" ? { model: row.model } : { autoModel: row.model }) : {}),
      ...(row.thinking ? { thinking: row.thinking } : {}),
      fallbacks: [],
    };
  const [first, ...fallbacks] = row.global;
  const own = first === undefined ? undefined : splitSelector(first);
  return { ...base, ...(own ?? {}), fallbacks };
}

export class GjcRoleModels {
  private readonly run: (args: string[], cwd: string) => Promise<string>;
  private readonly listModels: () => Promise<string>;
  private readonly now: () => number;
  private catalog: { at: number; models: Promise<ModelSettingsModel[]> } | undefined;

  constructor(deps: GjcRoleModelsDeps = {}) {
    this.run = deps.run ?? ((args, cwd) => invoke<string>("native_gjc_run", { args, cwd }));
    this.listModels = deps.listModels ?? (() => invoke<string>("native_onboarding_gjc_models", {}));
    this.now = deps.now ?? Date.now;
  }

  async snapshot(session: GjcSessionRef, scope: ModelSettingsScope, preset: string | undefined): Promise<ModelSettingsSnapshot> {
    const [answer, models] = await Promise.all([this.readRoles(session), this.models()]);
    const found = scope === "session" ? rows(answer.roles) : rows(record(answer.defaults).roles).filter((row) => row.role !== "image");
    const order = ["default", ...GJC_AGENT_ROLES] as string[];
    const rank = (role: string): number => (order.includes(role) ? order.indexOf(role) : order.length);
    const roles = found.map((row) => settingsRole(row, scope)).sort((left, right) => rank(left.id) - rank(right.id));
    const held = new Map<string, { role: string; auto?: boolean }[]>();
    for (const role of roles) {
      const value = role.model ?? role.autoModel;
      if (value) held.set(value, [...(held.get(value) ?? []), { role: role.id, ...(role.model ? {} : { auto: true }) }]);
    }
    return {
      scope,
      models: models.map((model) => (held.has(model.value) ? { ...model, roles: held.get(model.value)! } : model)),
      roles,
      providers: [...new Set(models.map((model) => model.provider))].map((id) => ({
        id,
        models: models.filter((model) => model.provider === id).length,
      })),
      presets: [],
      activePreset: preset ?? null,
      compaction: { modelThresholds: {} },
      thinkingLevels: THINKING_LEVELS,
    };
  }

  warm(): void {
    void this.models().catch(() => undefined);
  }

  async setSessionRole(session: GjcSessionRef, role: GjcAgentRole, model: string | null): Promise<void> {
    await this.control(session, "model.role.set", { role, modelId: model });
  }

  async changeDefaults(session: GjcSessionRef, change: ModelSettingsChange): Promise<void> {
    if (change.type !== "role" && change.type !== "fallbacks") throw new Error("GJC에서는 이 설정을 바꿀 수 없습니다");
    const row = rows(record((await this.readRoles(session)).defaults).roles).find((entry) => entry.role === change.role);
    if (!row?.target) throw new Error(`GJC에 '${change.role}' 역할이 없습니다`);
    const [first, ...fallbacks] = row.global;
    let chain: string[] | null;
    if (change.type === "fallbacks") {
      if (first === undefined) throw new Error("이 역할의 모델을 먼저 고르세요");
      chain = [first, ...change.chain];
    } else if (change.model === null) chain = null;
    else {
      const kept = first !== undefined && splitSelector(first).model === change.model ? splitSelector(first).thinking : undefined;
      const thinking = change.thinking === undefined ? kept : (change.thinking ?? undefined);
      const model = change.model;
      chain = [thinking ? `${model}:${thinking}` : model, ...fallbacks.filter((entry) => splitSelector(entry).model !== model)];
    }
    const bases = (chain ?? []).map((entry) => splitSelector(entry).model);
    if (new Set(bases).size !== bases.length) throw new Error("이 역할에 이미 있는 모델입니다");
    await this.control(session, "model.defaults.write", { roles: [{ target: row.target, role: row.role, chain }] });
  }

  private models(): Promise<ModelSettingsModel[]> {
    const known = this.catalog;
    if (known && this.now() - known.at < CATALOG_MS) return known.models;
    const fresh = { at: this.now(), models: this.listModels().then(parseGjcModels) };
    const shown = known ? { at: fresh.at, models: known.models } : fresh;
    this.catalog = shown;
    fresh.models.then(
      () => {
        if (this.catalog === shown) this.catalog = fresh;
      },
      () => {
        if (this.catalog === shown) this.catalog = known;
      },
    );
    return shown.models;
  }

  private async readRoles(session: GjcSessionRef): Promise<Record<string, unknown>> {
    let result: Record<string, unknown>;
    try {
      result = this.result(
        await this.run(["sdk", "session", "raw", "query", session.acpSessionId, "--query", "model.roles.get", "--json"], session.workspace),
      );
    } catch {
      throw new Error("GJC에서 역할별 모델을 읽지 못했습니다. GJC 0.24.0 이상이 필요합니다.");
    }
    return result;
  }

  private async control(session: GjcSessionRef, operation: string, input: Record<string, unknown>): Promise<void> {
    let result: Record<string, unknown>;
    try {
      result = this.result(
        await this.run(
          ["sdk", "session", "raw", "control", session.acpSessionId, "--op", operation, "--json-input", JSON.stringify(input), "--json"],
          session.workspace,
        ),
      );
    } catch {
      throw new Error("GJC가 이 변경을 받지 않았습니다. 지금 쓸 수 있는 모델인지 확인하세요.");
    }
    if (result.application === "recovery-required") throw new Error("GJC가 변경을 저장했는지 확인하지 못했습니다. 창을 다시 열어 확인하세요.");
  }

  private result(output: string): Record<string, unknown> {
    const answer = record(JSON.parse(output));
    if (answer.ok !== true) throw new Error("GJC refused the request");
    return record(answer.result);
  }
}
