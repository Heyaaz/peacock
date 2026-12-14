import type {
  ModelRoleSection,
  ModelSettingsChange,
  ModelSettingsModel,
  ModelSettingsRole,
  ModelSettingsSnapshot,
} from "../../shared/model-settings";

const ROLES: { id: string; name: string; section: ModelRoleSection }[] = [
  { id: "default", name: "Default", section: "chat" },
  { id: "smol", name: "Fast", section: "chat" },
  { id: "slow", name: "Thinking", section: "chat" },
  { id: "vision", name: "Vision", section: "chat" },
  { id: "plan", name: "Architect", section: "chat" },
  { id: "commit", name: "Commit", section: "chat" },
  { id: "tiny", name: "Tiny", section: "chat" },
  { id: "memory", name: "Memory", section: "chat" },
  { id: "task", name: "Subtask", section: "chat" },
  { id: "advisor", name: "Advisor", section: "chat" },
  { id: "widget", name: "Job widgets", section: "chat" },
  { id: "image", name: "Image generation", section: "kind" },
  { id: "web", name: "Web search", section: "kind" },
  { id: "speech", name: "Speech", section: "kind" },
  { id: "dictation", name: "Dictation", section: "kind" },
  { id: "judge", name: "Judge", section: "kind" },
];

const LEVELS = ["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"];

type Row = [string, string, string, string, number | undefined, number | undefined, number, number, number, number, boolean];
const ROWS: Row[] = [
  ["openai-codex", "gpt-6.3-astra", "GPT-6.3 Astra", "gpt", 63.2, 74, 1050000, 128000, 5, 30, true],
  ["openai-codex", "gpt-6.2-astra", "GPT-6.2 Astra", "gpt", 58.4, 81, 1050000, 128000, 3, 18, true],
  ["openai-codex", "gpt-6.1-sol", "GPT-6.1 Sol", "gpt", 54.9, 96, 400000, 128000, 1.75, 14, true],
  ["openai-codex", "gpt-6-luna", "GPT-6 Luna", "gpt", 41.7, 140, 400000, 64000, 0.25, 2, true],
  ["openai-codex", "gpt-6.1-mini", "GPT-6.1 mini", "gpt", 36.1, 188, 400000, 64000, 0.15, 1.2, true],
  ["anthropic", "claude-opus-5-5", "Claude Opus 5.5", "opus", 66.8, 52, 1000000, 64000, 15, 75, true],
  ["anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5", "sonnet", 57.3, 78, 1000000, 64000, 3, 15, true],
  ["anthropic", "claude-haiku-5-5", "Claude Haiku 5.5", "haiku", 38.5, 156, 400000, 32000, 0.8, 4, true],
  ["anthropic", "claude-sonnet-4-6", "Claude Sonnet 4.6", "sonnet", 49.2, 71, 200000, 64000, 3, 15, true],
  ["google", "gemini-3-pro", "Gemini 3 Pro", "gemini", 55.6, 112, 2000000, 65000, 2.5, 12, true],
  ["google", "gemini-3-flash", "Gemini 3 Flash", "gemini", 43.9, 215, 1000000, 65000, 0.3, 2.5, true],
  ["google", "gemini-3-flash-lite", "Gemini 3 Flash Lite", "gemini", 29.4, 330, 1000000, 32000, 0.1, 0.4, false],
  ["xai", "grok-4.7", "Grok 4.7", "grok", 35.4, 94, 524288, 524288, 2, 6, true],
  ["xai", "grok-4.6", "Grok 4.6", "grok", 31, 88, 500000, 500000, 2, 6, true],
  ["xai", "grok-4.5-fast", "Grok 4.5 Fast", "grok", 27.8, 240, 2000000, 30000, 0.2, 0.5, true],
  ["moonshot", "kimi-k3", "Kimi K3", "kimi", 47.5, 66, 256000, 32000, 0.6, 2.5, true],
  ["moonshot", "kimi-k3-turbo", "Kimi K3 Turbo", "kimi", 39.3, 148, 256000, 32000, 0.3, 1.2, true],
  ["deepseek", "deepseek-v4.1", "DeepSeek V4.1", "deepseek", 45.1, 58, 128000, 32000, 0.55, 2.2, true],
  ["deepseek", "deepseek-v4.1-flash", "DeepSeek V4.1 Flash", "deepseek", 34.6, 172, 128000, 32000, 0.14, 0.28, true],
  ["deepseek", "deepseek-v4.1-flash-eco", "DeepSeek V4.1 Flash Eco", "deepseek", 31.9, 205, 128000, 16000, 0.07, 0.14, true],
  ["zai", "glm-5.4", "GLM 5.4", "glm", 42.8, 79, 200000, 96000, 0.6, 2.2, true],
  ["zai", "glm-5.3-air", "GLM 5.3 Air", "glm", 30.2, 190, 128000, 32000, 0.2, 1.1, true],
  ["qwen", "qwen3-coder-480b", "Qwen3 Coder 480B", "qwen", 40.4, 85, 262144, 65536, 1, 5, false],
  ["qwen", "qwen3-235b-thinking", "Qwen3 235B Thinking", "qwen", 44.6, 61, 262144, 81920, 0.7, 8.4, true],
  ["mistral", "mistral-large-3", "Mistral Large 3", "mistral", 37.2, 72, 131072, 32000, 2, 6, false],
  ["mistral", "devstral-2", "Devstral 2", "mistral", 33.1, 130, 256000, 64000, 0.4, 2, false],
  ["meta", "llama-5-maverick", "Llama 5 Maverick", "meta", 33.9, 144, 1000000, 32000, 0.2, 0.6, false],
  ["minimax", "minimax-m3", "MiniMax M3", "minimax", 41.2, 88, 1000000, 40000, 0.3, 1.2, true],
  ["stepfun", "step-4", "Step 4", "stepfun", 36.8, undefined, 262144, 32000, 0.4, 1.6, true],
  ["opencodex", "opengateway/amazon/ergo-1.0-ultrafast", "Ergo 1.0 Ultrafast", "amazon", 28.6, 410, 300000, 32000, 0.06, 0.24, false],
  ["opencodex", "opengateway/deepseek/deepseek-v4.1-flash-eco", "DeepSeek V4.1 Flash Eco (gateway)", "deepseek", 31.9, 198, 128000, 16000, 0.07, 0.14, true],
];

interface MockRole {
  model: string;
  thinking?: string;
}

interface MockState {
  roles: Record<string, MockRole>;
  fallbacks: Record<string, string[]>;
  cycle: string[];
  presets: Record<string, Record<string, MockRole>>;
  thresholds: Record<string, number>;
}

const value = (row: Row): string => `${row[0]}/${row[1]}`;

function initialState(): MockState {
  return {
    roles: {
      default: { model: "openai-codex/gpt-6.2-astra", thinking: "high" },
      smol: { model: "openai-codex/gpt-6-luna", thinking: "low" },
      slow: { model: "anthropic/claude-opus-5-5", thinking: "xhigh" },
      plan: { model: "anthropic/claude-sonnet-5-5", thinking: "high" },
      commit: { model: "deepseek/deepseek-v4.1-flash-eco" },
      task: { model: "deepseek/deepseek-v4.1-flash" },
      web: { model: "web/parallel" },
    },
    fallbacks: { default: ["anthropic/claude-sonnet-5-5", "xai/grok-4.7"] },
    cycle: ["smol", "default", "slow"],
    presets: {
      fast: {
        default: { model: "openai-codex/gpt-6-luna", thinking: "low" },
        smol: { model: "google/gemini-3-flash-lite" },
        slow: { model: "openai-codex/gpt-6.1-sol", thinking: "high" },
      },
      deep: {
        default: { model: "anthropic/claude-opus-5-5", thinking: "high" },
        smol: { model: "openai-codex/gpt-6-luna" },
        slow: { model: "anthropic/claude-opus-5-5", thinking: "max" },
        plan: { model: "openai-codex/gpt-6.3-astra", thinking: "xhigh" },
      },
    },
    thresholds: { "google/gemini-3-pro": 600000 },
  };
}

const same = (left: Record<string, MockRole>, right: Record<string, MockRole>): boolean => {
  const names = Object.keys(left);
  return names.length === Object.keys(right).length && names.every((name) => right[name]?.model === left[name]!.model && right[name]?.thinking === left[name]!.thinking);
};

export class MockModelSettings {
  private state = initialState();
  private readonly current = "openai-codex/gpt-6.2-astra";

  snapshot(): ModelSettingsSnapshot {
    const held = new Map<string, string[]>();
    for (const [role, entry] of Object.entries(this.state.roles)) held.set(entry.model, [...(held.get(entry.model) ?? []), role]);
    const models: ModelSettingsModel[] = ROWS.map((row, index) => {
      const roles = held.get(value(row));
      return {
        value: value(row),
        provider: row[0],
        id: row[1],
        name: row[2],
        kind: "chat",
        family: row[3],
        ...(row[4] !== undefined ? { intelligence: row[4] } : {}),
        ...(row[5] !== undefined ? { tokensPerSecond: row[5] } : {}),
        contextWindow: row[6],
        maxOutput: row[7],
        cost: { input: row[8], output: row[9] },
        input: row[3] === "deepseek" || row[3] === "qwen" ? ["text"] : ["text", "image"],
        reasoning: row[10],
        thinkingLevels: row[10] ? LEVELS : LEVELS.filter((level) => level === "auto" || level === "off"),
        ...(roles ? { roles: roles.map((role) => ({ role })) } : {}),
        ...(value(row) === this.current ? { current: true } : {}),
        ...(index < 5 ? { recent: true } : {}),
        ...(row[3] === "grok" || row[3] === "gpt" ? { imageGeneration: true, webSearch: true } : {}),
      };
    });
    const roles: ModelSettingsRole[] = ROLES.map((definition) => {
      const entry = this.state.roles[definition.id];
      const cycle = this.state.cycle.indexOf(definition.id);
      return {
        id: definition.id,
        tag: definition.id.toUpperCase(),
        description: definition.name,
        section: definition.section,
        ...(entry ? { model: entry.model } : definition.id === "vision" ? { autoModel: "anthropic/claude-sonnet-5-5" } : {}),
        ...(entry?.thinking ? { thinking: entry.thinking } : {}),
        fallbacks: this.state.fallbacks[definition.id] ?? [],
        ...(cycle >= 0 ? { cycle: cycle + 1 } : {}),
      };
    });
    const providers = [...new Set(ROWS.map((row) => row[0]))].map((id) => ({
      id,
      models: ROWS.filter((row) => row[0] === id).length,
      ...(id === "opencodex" ? {} : { signedIn: id !== "meta" && id !== "stepfun" }),
    }));
    const active = Object.entries(this.state.presets).find(([, preset]) => same(preset, this.state.roles));
    return {
      models,
      roles,
      providers,
      presets: Object.keys(this.state.presets),
      activePreset: active?.[0] ?? null,
      compaction: { thresholdTokens: 200000, modelThresholds: { ...this.state.thresholds } },
      thinkingLevels: LEVELS,
      defaultThinkingLevel: "high",
      currentModel: this.current,
    };
  }

  update(change: ModelSettingsChange): ModelSettingsSnapshot {
    const state = this.state;
    switch (change.type) {
      case "role":
        if (change.model === null) delete state.roles[change.role];
        else {
          const kept = state.roles[change.role]?.model === change.model ? state.roles[change.role]!.thinking : undefined;
          const thinking = change.thinking === undefined ? kept : (change.thinking ?? undefined);
          state.roles[change.role] = { model: change.model, ...(thinking ? { thinking } : {}) };
        }
        break;
      case "fallbacks":
        if (change.chain.length === 0) delete state.fallbacks[change.role];
        else state.fallbacks[change.role] = [...change.chain];
        break;
      case "cycle":
        state.cycle = [...change.order];
        break;
      case "compaction":
        if (change.tokens === null) delete state.thresholds[change.model];
        else state.thresholds[change.model] = change.tokens;
        break;
      case "save-preset":
        state.presets[change.name] = structuredClone(state.roles);
        break;
      case "apply-preset": {
        const preset = state.presets[change.name];
        if (!preset) throw new Error(`Model preset not found: ${change.name}`);
        state.roles = { ...state.roles, ...structuredClone(preset) };
        break;
      }
    }
    return this.snapshot();
  }
}
