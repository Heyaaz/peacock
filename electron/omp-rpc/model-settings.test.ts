import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import catalog from "./fixtures/model-settings-catalog.json" with { type: "json" };
import {
  activePresetOf,
  applyModelSettingsChange,
  buildModelSettingsSnapshot,
  effectiveRoles,
  formatRoleValue,
  OMP_MODEL_ROLES,
  ompConfigRunner,
  parseRoleValue,
  pickerShowsRoles,
  readOmpSettings,
  type OmpConfigRunner,
} from "./model-settings.js";
import { fakeOmpConfig } from "./fake-config.test-util.js";

const ERGO = "opencodex/opengateway/amazon/ergo-1.0-ultrafast";
const ASTRA_63 = "opencodex/gpt-6.3-astra";
const ASTRA_62 = "opencodex/gpt-6.2-astra";
const ECO = "opencodex/opengateway/deepseek/deepseek-v4.1-flash-eco";

const USER_CONFIG: Record<string, unknown> = {
  modelRoles: {
    slow: `${ASTRA_63}:high`,
    plan: `${ERGO}:max`,
    commit: ECO,
    tiny: ECO,
    task: ECO,
    smol: `${ERGO}:high`,
    advisor: `${ASTRA_62}:xhigh`,
    web: "web/parallel",
    default: `${ERGO}:high`,
  },
  "retry.fallbackChains": { default: [ECO, "opencodex/xai/grok-4.7"] },
  modelPresets: {
    gpt: { modelRoles: { default: "opencodex/gpt-6.1-sol", smol: ECO }, defaultThinkingLevel: "high" },
    deepseek: { modelRoles: { default: `opencodex/opencode-go/deepseek-v4.1-flash:high` }, defaultThinkingLevel: "medium" },
  },
  "compaction.thresholdTokens": 200000,
};

const fakeConfig = (initial: Record<string, unknown> = USER_CONFIG) => fakeOmpConfig(initial);

describe("a role's value", () => {
  it("splits a thinking suffix from the model and joins it again", () => {
    expect(parseRoleValue(`${ERGO}:high`)).toEqual({ model: ERGO, thinking: "high" });
    expect(parseRoleValue(`${ERGO}:auto`)).toEqual({ model: ERGO, thinking: "auto" });
    expect(parseRoleValue(ERGO)).toEqual({ model: ERGO });
    expect(formatRoleValue(ERGO, "max")).toBe(`${ERGO}:max`);
    expect(formatRoleValue(ERGO)).toBe(ERGO);
  });

  it("keeps a colon that belongs to the model id, and a special value as written", () => {
    expect(parseRoleValue("amazon-bedrock/anthropic.claude-3-5-haiku-20241022-v1:0")).toEqual({ model: "amazon-bedrock/anthropic.claude-3-5-haiku-20241022-v1:0" });
    expect(parseRoleValue("amazon-bedrock/anthropic.claude-3-5-haiku-20241022-v1:0:low")).toEqual({ model: "amazon-bedrock/anthropic.claude-3-5-haiku-20241022-v1:0", thinking: "low" });
    expect(parseRoleValue("web/parallel")).toEqual({ model: "web/parallel" });
  });
});

describe("reading omp's settings", () => {
  it("reads every key the dialog shows with one omp config list --json", async () => {
    const config = fakeConfig();
    const settings = await readOmpSettings(config.run);
    expect(config.calls).toEqual([["list", "--json"]]);
    expect(settings.modelRoles.web).toBe("web/parallel");
    expect(settings.modelRoles.default).toBe(`${ERGO}:high`);
    expect(settings.fallbackChains).toEqual({ default: [ECO, "opencodex/xai/grok-4.7"] });
    expect(settings.cycleOrder).toEqual(["smol", "default", "slow"]);
    expect(Object.keys(settings.presets)).toEqual(["gpt", "deepseek"]);
    expect(settings.presets.gpt).toEqual({ modelRoles: { default: "opencodex/gpt-6.1-sol", smol: ECO }, defaultThinkingLevel: "high" });
    expect(settings.defaultThinkingLevel).toBe("high");
    expect(settings.modelPreset).toBeUndefined();
  });

  it("reads omp's -1 for a limit that is not set as no limit", async () => {
    const settings = await readOmpSettings(fakeConfig().run);
    expect(settings.compaction).toEqual({ thresholdTokens: 200000, modelThresholds: {} });
    const bare = await readOmpSettings(fakeConfig({}).run);
    expect(bare.compaction).toEqual({ modelThresholds: {} });
  });

  it("drops what is not a model, and reads a preset that unsets a role", async () => {
    const config = fakeConfig({
      modelRoles: { default: ERGO, smol: "", plan: 3, tiny: null },
      "retry.fallbackChains": { default: [ECO, 7, ""], "google/*": [] },
      modelPresets: { p: { modelRoles: { default: ECO, web: null, bad: 1 } } },
      "compaction.modelThresholds": { "a/b": 120000, "c/d": -1, "e/f": "x" },
    });
    const settings = await readOmpSettings(config.run);
    expect(settings.modelRoles).toEqual({ default: ERGO });
    expect(settings.fallbackChains).toEqual({ default: [ECO] });
    expect(settings.presets.p).toEqual({ modelRoles: { default: ECO, web: null } });
    expect(settings.compaction.modelThresholds).toEqual({ "a/b": 120000 });
  });

  it("reads a key an older omp lacks as none, and fails when omp answers no modelRoles or no JSON", async () => {
    const older: OmpConfigRunner = async () => JSON.stringify({ modelRoles: { value: { default: ERGO } } });
    const settings = await readOmpSettings(older);
    expect(settings).toEqual({ modelRoles: { default: ERGO }, fallbackChains: {}, cycleOrder: [], presets: {}, compaction: { modelThresholds: {} } });
    await expect(readOmpSettings(async () => JSON.stringify({ cycleOrder: { value: [] } }))).rejects.toThrow("no modelRoles");
    await expect(readOmpSettings(async () => "Error: nothing")).rejects.toThrow("no JSON");
  });

  it("finds the JSON when omp prints a notice around it", async () => {
    const noisy: OmpConfigRunner = async () => `update available\n${JSON.stringify({ modelRoles: { value: { default: ERGO } } })}\n`;
    expect((await readOmpSettings(noisy)).modelRoles).toEqual({ default: ERGO });
  });
});

describe("changing a role", () => {
  it("writes the whole modelRoles with the one role changed, keeping the others and a special value", async () => {
    const config = fakeConfig();
    await applyModelSettingsChange(config.run, { type: "role", role: "slow", model: ASTRA_62, thinking: "xhigh" });
    expect(config.writes()).toEqual([["set", "modelRoles", expect.any(String)]]);
    expect(config.store.modelRoles).toEqual({
      ...(USER_CONFIG.modelRoles as Record<string, string>),
      slow: `${ASTRA_62}:xhigh`,
    });
    expect((config.store.modelRoles as Record<string, string>).web).toBe("web/parallel");
  });

  it("clears a role back to auto-selection", async () => {
    const config = fakeConfig();
    const result = await applyModelSettingsChange(config.run, { type: "role", role: "advisor", model: null });
    expect(config.store.modelRoles).not.toHaveProperty("advisor");
    expect(Object.keys(config.store.modelRoles as object)).toHaveLength(8);
    expect(result).toMatchObject({ removed: ["advisor"] });
  });

  it("keeps the level of the same model when none is said, drops it for another model, and takes null as none", async () => {
    const config = fakeConfig();
    await applyModelSettingsChange(config.run, { type: "role", role: "slow", model: ASTRA_63 });
    expect((config.store.modelRoles as Record<string, string>).slow).toBe(`${ASTRA_63}:high`);
    await applyModelSettingsChange(config.run, { type: "role", role: "slow", model: ASTRA_62 });
    expect((config.store.modelRoles as Record<string, string>).slow).toBe(ASTRA_62);
    await applyModelSettingsChange(config.run, { type: "role", role: "plan", model: ERGO, thinking: null });
    expect((config.store.modelRoles as Record<string, string>).plan).toBe(ERGO);
    await applyModelSettingsChange(config.run, { type: "role", role: "plan", model: ERGO, thinking: "auto" });
    expect((config.store.modelRoles as Record<string, string>).plan).toBe(`${ERGO}:auto`);
  });

  it("takes a level written into the model, and writes a special value as it is", async () => {
    const config = fakeConfig();
    await applyModelSettingsChange(config.run, { type: "role", role: "tiny", model: `${ECO}:low` });
    await applyModelSettingsChange(config.run, { type: "role", role: "web", model: "web/exa" });
    expect(config.store.modelRoles).toMatchObject({ tiny: `${ECO}:low`, web: "web/exa" });
  });

  it("sets a role that was never set, as a custom role too", async () => {
    const config = fakeConfig();
    await applyModelSettingsChange(config.run, { type: "role", role: "vision", model: ASTRA_63 });
    await applyModelSettingsChange(config.run, { type: "role", role: "reviewer", model: ECO });
    expect(config.store.modelRoles).toMatchObject({ vision: ASTRA_63, reviewer: ECO });
  });

  it("refuses an unknown thinking level, a role that is no name and an empty model before writing anything", async () => {
    const config = fakeConfig();
    await expect(applyModelSettingsChange(config.run, { type: "role", role: "slow", model: ERGO, thinking: "ludicrous" })).rejects.toThrow("Unknown thinking level");
    await expect(applyModelSettingsChange(config.run, { type: "role", role: "a/b", model: ERGO })).rejects.toThrow("Invalid model role");
    await expect(applyModelSettingsChange(config.run, { type: "role", role: "slow", model: "  " })).rejects.toThrow("A model is needed");
    expect(config.writes()).toEqual([]);
  });

  it("answers the roles it left and the ones gone, for the picker to be waited on", async () => {
    const config = fakeConfig();
    const result = await applyModelSettingsChange(config.run, { type: "role", role: "slow", model: ASTRA_62 });
    expect(result?.roles.slow).toBe(ASTRA_62);
    expect(result?.removed).toEqual([]);
  });
});

describe("changing fallbacks, the cycle and compaction", () => {
  it("replaces one role's chain and keeps the other keys, model selectors and wildcards included", async () => {
    const config = fakeConfig({ "retry.fallbackChains": { default: ["a/b"], "google/*": ["google-vertex/*"], "x/y": ["z/w"] } });
    await applyModelSettingsChange(config.run, { type: "fallbacks", role: "default", chain: [ECO, "opencodex/xai/grok-4.7:low", ECO] });
    expect(config.store["retry.fallbackChains"]).toEqual({
      default: [ECO, "opencodex/xai/grok-4.7:low"],
      "google/*": ["google-vertex/*"],
      "x/y": ["z/w"],
    });
  });

  it("removes a chain that is emptied", async () => {
    const config = fakeConfig();
    await applyModelSettingsChange(config.run, { type: "fallbacks", role: "default", chain: [] });
    expect(config.store["retry.fallbackChains"]).toEqual({});
  });

  it("writes the cycle as given, without repeats, and refuses a role that is no name", async () => {
    const config = fakeConfig();
    await applyModelSettingsChange(config.run, { type: "cycle", order: ["slow", "default", "slow", "plan"] });
    expect(config.store.cycleOrder).toEqual(["slow", "default", "plan"]);
    await expect(applyModelSettingsChange(config.run, { type: "cycle", order: ["a b"] })).rejects.toThrow("Invalid model role");
  });

  it("sets and drops a model's own threshold, keeping a model id's colon", async () => {
    const config = fakeConfig();
    const model = "amazon-bedrock/anthropic.claude-3-5-haiku-20241022-v1:0";
    await applyModelSettingsChange(config.run, { type: "compaction", model, tokens: 120000 });
    await applyModelSettingsChange(config.run, { type: "compaction", model: ECO, tokens: 80000 });
    expect(config.store["compaction.modelThresholds"]).toEqual({ [model]: 120000, [ECO]: 80000 });
    await applyModelSettingsChange(config.run, { type: "compaction", model, tokens: null });
    expect(config.store["compaction.modelThresholds"]).toEqual({ [ECO]: 80000 });
    await expect(applyModelSettingsChange(config.run, { type: "compaction", model, tokens: 0 })).rejects.toThrow("positive number of tokens");
    await expect(applyModelSettingsChange(config.run, { type: "compaction", model, tokens: 1.5 })).rejects.toThrow("positive number of tokens");
    expect(config.calls.some((call) => call[1] === "compaction.thresholdTokens" && call[0] !== "get")).toBe(false);
  });
});

describe("presets", () => {
  it("saves the current roles and default level under a name, keeping the presets already there", async () => {
    const config = fakeConfig();
    await applyModelSettingsChange(config.run, { type: "save-preset", name: "mine" });
    const presets = config.store.modelPresets as Record<string, unknown>;
    expect(Object.keys(presets)).toEqual(["gpt", "deepseek", "mine"]);
    expect(presets.mine).toEqual({ modelRoles: USER_CONFIG.modelRoles, defaultThinkingLevel: "high" });
    await applyModelSettingsChange(config.run, { type: "role", role: "default", model: ASTRA_63 });
    await applyModelSettingsChange(config.run, { type: "save-preset", name: "mine" });
    expect((config.store.modelPresets as Record<string, { modelRoles: Record<string, string> }>).mine!.modelRoles.default).toBe(ASTRA_63);
  });

  it("refuses a name omp would refuse", async () => {
    const config = fakeConfig();
    for (const name of ["", "1st", "has space", "a/b", "-x"])
      await expect(applyModelSettingsChange(config.run, { type: "save-preset", name })).rejects.toThrow("Invalid preset name");
    expect(config.writes()).toEqual([]);
  });

  it("puts a preset's roles over modelRoles, keeping the roles it does not name, and its default thinking level with them", async () => {
    const config = fakeConfig();
    const before = { ...(config.store.modelRoles as Record<string, string>) };
    const result = await applyModelSettingsChange(config.run, { type: "apply-preset", name: "deepseek" });
    expect(config.store.modelRoles).toEqual({ ...before, default: "opencodex/opencode-go/deepseek-v4.1-flash:high" });
    expect(config.store.defaultThinkingLevel).toBe("medium");
    expect(result?.removed).toEqual([]);
    expect(config.writes().map((call) => call.slice(0, 2))).toEqual([["set", "modelRoles"], ["set", "defaultThinkingLevel"]]);
  });

  it("leaves the default level alone when the preset has none or one omp does not take", async () => {
    const config = fakeConfig({ modelPresets: { a: { modelRoles: { default: ERGO } }, b: { modelRoles: { default: ERGO }, defaultThinkingLevel: "off" } } });
    await applyModelSettingsChange(config.run, { type: "apply-preset", name: "a" });
    await applyModelSettingsChange(config.run, { type: "apply-preset", name: "b" });
    expect(config.store.defaultThinkingLevel).toBe("high");
    expect(config.writes().some((call) => call[1] === "defaultThinkingLevel")).toBe(false);
  });

  it("refuses a preset that is not saved, writing nothing", async () => {
    const config = fakeConfig();
    await expect(applyModelSettingsChange(config.run, { type: "apply-preset", name: "nope" })).rejects.toThrow("Model preset not found: nope");
    expect(config.writes()).toEqual([]);
  });
});

describe("a preset omp 19.6 runs on (modelPreset)", () => {
  const withPreset = () =>
    fakeConfig({
      modelRoles: { default: ERGO, smol: ERGO, web: "web/parallel", plan: ERGO },
      modelPresets: { deep: { modelRoles: { default: ASTRA_63, smol: ASTRA_62, plan: null }, defaultThinkingLevel: "max" } },
      modelPreset: "deep",
    });

  it("shows its roles over modelRoles, a null unsetting one", async () => {
    const settings = await readOmpSettings(withPreset().run);
    expect(settings.modelPreset).toBe("deep");
    expect(effectiveRoles(settings)).toEqual({ default: ASTRA_63, smol: ASTRA_62, web: "web/parallel" });
    expect(activePresetOf(settings)).toBe("deep");
  });

  it("starts an edit from the roles omp runs on and leaves the preset, so the edit shows", async () => {
    const config = withPreset();
    await applyModelSettingsChange(config.run, { type: "role", role: "smol", model: ECO });
    expect(config.store.modelRoles).toEqual({ default: ASTRA_63, smol: ECO, web: "web/parallel" });
    expect(config.store.defaultThinkingLevel).toBe("max");
    expect(config.store.modelPreset).toBeUndefined();
    expect(config.calls).toContainEqual(["reset", "modelPreset"]);
  });

  it("is left when another preset is applied", async () => {
    const config = withPreset();
    config.store.modelPresets = { ...(config.store.modelPresets as object), plain: { modelRoles: { default: ECO } } };
    await applyModelSettingsChange(config.run, { type: "apply-preset", name: "plain" });
    expect(config.store.modelRoles).toEqual({ default: ECO, smol: ASTRA_62, web: "web/parallel" });
    expect(config.store.modelPreset).toBeUndefined();
  });

  it("is not touched by an edit that leaves the roles, nor when it names no saved preset", async () => {
    const config = withPreset();
    await applyModelSettingsChange(config.run, { type: "cycle", order: ["default"] });
    expect(config.store.modelPreset).toBe("deep");
    const dangling = fakeConfig({ modelRoles: { default: ERGO }, modelPreset: "gone" });
    await applyModelSettingsChange(dangling.run, { type: "role", role: "smol", model: ECO });
    expect(dangling.calls).not.toContainEqual(["reset", "modelPreset"]);
  });
});

describe("the snapshot", () => {
  async function snapshot(initial: Record<string, unknown> = USER_CONFIG) {
    return buildModelSettingsSnapshot(await readOmpSettings(fakeConfig(initial).run), catalog);
  }

  it("lists omp's 16 roles in omp's order, with their tag, name and section", async () => {
    const { roles } = await snapshot();
    expect(roles.map((role) => role.id)).toEqual(OMP_MODEL_ROLES.map((role) => role.id));
    expect(roles).toHaveLength(16);
    expect(roles.find((role) => role.id === "smol")).toMatchObject({ tag: "SMOL", description: "Fast", section: "chat" });
    expect(roles.find((role) => role.id === "default")).toMatchObject({ tag: "DEFAULT", description: "Default", section: "chat" });
    expect(roles.filter((role) => role.section === "kind").map((role) => role.id)).toEqual(["image", "web", "speech", "dictation", "judge"]);
    expect(roles.find((role) => role.id === "image")).toMatchObject({ tag: "IMAGE", description: "Image generation" });
  });

  it("gives a configured role its model and thinking level, a special value as it is", async () => {
    const { roles } = await snapshot();
    expect(roles.find((role) => role.id === "slow")).toMatchObject({ model: ASTRA_63, thinking: "high" });
    expect(roles.find((role) => role.id === "plan")).toMatchObject({ model: ERGO, thinking: "max" });
    expect(roles.find((role) => role.id === "commit")).toEqual(expect.objectContaining({ model: ECO }));
    expect(roles.find((role) => role.id === "commit")).not.toHaveProperty("thinking");
    expect(roles.find((role) => role.id === "web")).toMatchObject({ model: "web/parallel" });
  });

  it("gives a role left unset the model omp picks for it", async () => {
    const { roles } = await snapshot();
    expect(roles.find((role) => role.id === "widget")).toMatchObject({ autoModel: ERGO });
    expect(roles.find((role) => role.id === "memory")).toMatchObject({ autoModel: ECO });
    expect(roles.find((role) => role.id === "judge")).toMatchObject({ autoModel: ECO });
    expect(roles.find((role) => role.id === "widget")).not.toHaveProperty("model");
    expect(roles.find((role) => role.id === "vision")).not.toHaveProperty("autoModel");
    expect(roles.find((role) => role.id === "slow")).not.toHaveProperty("autoModel");
  });

  it("numbers the cycle from 1 and carries each role's fallbacks", async () => {
    const { roles } = await snapshot();
    expect(roles.filter((role) => role.cycle).map((role) => [role.id, role.cycle])).toEqual([["default", 2], ["smol", 1], ["slow", 3]]);
    expect(roles.find((role) => role.id === "default")?.fallbacks).toEqual([ECO, "opencodex/xai/grok-4.7"]);
    expect(roles.find((role) => role.id === "slow")?.fallbacks).toEqual([]);
  });

  it("adds a role omp's list lacks, from the settings, as a custom one", async () => {
    const { roles } = await snapshot({
      modelRoles: { default: ERGO, reviewer: ECO },
      cycleOrder: ["default", "auditor"],
      "retry.fallbackChains": { reviewer: [ERGO], "google/*": ["google-vertex/*"], "openrouter/google/*": [] },
    });
    const custom = roles.filter((role) => role.custom);
    expect(custom.map((role) => role.id)).toEqual(["reviewer", "auditor"]);
    expect(custom[0]).toMatchObject({ tag: "REVIEWER", description: "reviewer", section: "chat", model: ECO, fallbacks: [ERGO] });
    expect(custom[1]).toMatchObject({ cycle: 2 });
  });

  it("lists the catalog in the picker's order, with each model's facts", async () => {
    const { models, currentModel } = await snapshot();
    expect(models.map((model) => model.value)).toEqual([
      ERGO,
      ASTRA_63,
      ECO,
      ASTRA_62,
      "amazon-bedrock/anthropic.claude-3-5-haiku-20241022-v1:0",
      "amazon-bedrock/global.xai.grok-4.6",
      "openai-codex/gpt-5.6-luna",
      "opencodex/opencode-go/gemini-embedding-2",
    ]);
    expect(currentModel).toBe(ERGO);
    const astra = models.find((model) => model.value === ASTRA_63)!;
    expect(astra).toMatchObject({ provider: "opencodex", id: "gpt-6.3-astra", name: "GPT-6.3 Astra", kind: "chat", intelligence: 64, tokensPerSecond: 58.4 });
    expect(astra.contextWindow).toBeGreaterThan(0);
    expect(astra.thinkingLevels?.[0]).toBe("auto");
    const haiku = models.find((model) => model.id.startsWith("anthropic.claude-3-5-haiku"))!;
    expect(haiku).toMatchObject({ family: "haiku", cost: { input: 0.8, output: 4 }, maxOutput: 8192, input: ["text", "image"], reasoning: false });
    expect(haiku).not.toHaveProperty("intelligence");
    expect(haiku).not.toHaveProperty("thinkingLevels");
  });

  it("marks the current model, the recent block and the roles a model fills, auto or not", async () => {
    const { models } = await snapshot();
    const ergo = models.find((model) => model.value === ERGO)!;
    expect(ergo.current).toBe(true);
    expect(ergo.recent).toBe(true);
    expect(ergo.roles).toEqual([{ role: "default" }, { role: "smol" }, { role: "plan" }, { role: "widget", auto: true }]);
    expect(models.find((model) => model.value === ASTRA_62)).not.toHaveProperty("recent");
    expect(models.find((model) => model.value === ASTRA_62)).not.toHaveProperty("current");
  });

  it("keeps a chat model that can also draw or search a chat model, and sets only a model that cannot chat apart", async () => {
    const { models } = await snapshot();
    const grok = models.find((model) => model.id === "global.xai.grok-4.6")!;
    expect(grok).toMatchObject({ kind: "chat", family: "grok", imageGeneration: true, webSearch: true });
    const luna = models.find((model) => model.value === "openai-codex/gpt-5.6-luna")!;
    expect(luna).toMatchObject({ kind: "chat", imageGeneration: true, webSearch: true });
    expect(models.find((model) => model.value === ERGO)).not.toHaveProperty("imageGeneration");
    expect(models.find((model) => model.id.includes("embedding"))).toMatchObject({ kind: "embedding" });
  });

  it("adds a model the picker's limit left out", async () => {
    const trimmed = { ...catalog, picker: { ...catalog.picker, rows: catalog.picker.rows.slice(0, 2) } };
    const { models } = buildModelSettingsSnapshot(await readOmpSettings(fakeConfig().run), trimmed);
    expect(models).toHaveLength(8);
    expect(models.at(-1)).not.toHaveProperty("recent");
  });

  it("counts a provider's models and tells the sign-in omp reports, leaving the rest unknown", async () => {
    const { providers } = await snapshot();
    expect(providers).toEqual([
      { id: "opencodex", models: 5 },
      { id: "amazon-bedrock", models: 2 },
      { id: "openai-codex", models: 1, signedIn: true },
    ]);
    const unknown = buildModelSettingsSnapshot(await readOmpSettings(fakeConfig().run), { picker: catalog.picker, available: catalog.available });
    expect(unknown.providers.every((provider) => provider.signedIn === undefined)).toBe(true);
  });

  it("reads the levels thinking may take from what the models offer, and the default one", async () => {
    const snap = await snapshot();
    expect(snap.thinkingLevels).toEqual(["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(snap.defaultThinkingLevel).toBe("high");
    const bare = buildModelSettingsSnapshot(await readOmpSettings(fakeConfig().run), { picker: { rows: [] } });
    expect(bare.thinkingLevels).toEqual(["auto", "off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(bare.models).toEqual([]);
  });

  it("carries the presets, and the compaction limits without an unset one", async () => {
    const snap = await snapshot({ ...USER_CONFIG, "compaction.modelThresholds": { [ECO]: 90000 } });
    expect(snap.presets).toEqual(["gpt", "deepseek"]);
    expect(snap.compaction).toEqual({ thresholdTokens: 200000, modelThresholds: { [ECO]: 90000 } });
  });

  it("names the preset whose roles all hold now, roles it does not name aside, else none", async () => {
    expect((await snapshot()).activePreset).toBeNull();
    const same = await snapshot({ ...USER_CONFIG, modelRoles: { default: "opencodex/gpt-6.1-sol", smol: ECO } });
    expect(same.activePreset).toBe("gpt");
    expect((await snapshot({ ...USER_CONFIG, modelRoles: { default: "opencodex/gpt-6.1-sol", smol: ECO, web: "web/parallel" } })).activePreset).toBe("gpt");
    expect((await snapshot({ ...USER_CONFIG, modelRoles: { default: "opencodex/gpt-6.1-sol", smol: `${ECO}:low` } })).activePreset).toBeNull();
  });

  it("is built from nothing but a picker answer", () => {
    const settings = { modelRoles: {}, fallbackChains: {}, cycleOrder: [], presets: {}, compaction: { modelThresholds: {} } };
    const snap = buildModelSettingsSnapshot(settings, { picker: { rows: [{ provider: "p", id: "m" }] } });
    expect(snap.models).toEqual([{ value: "p/m", provider: "p", id: "m", name: "m", kind: "chat", family: "p" }]);
    expect(snap.roles.every((role) => role.fallbacks.length === 0 && !role.model)).toBe(true);
    expect(snap.activePreset).toBeNull();
  });
});

describe("waiting for the picker to show a role", () => {
  const picker = (rows: { provider: string; id: string; roles?: { role: string; auto?: boolean }[] }[]) => ({ rows });

  it("is satisfied when the configured model carries the role as set", () => {
    const expectation = { roles: { smol: `${ECO}:low` }, removed: [] };
    expect(pickerShowsRoles(expectation, picker([{ provider: "opencodex", id: "opengateway/deepseek/deepseek-v4.1-flash-eco", roles: [{ role: "smol" }] }]))).toBe(true);
    expect(pickerShowsRoles(expectation, picker([{ provider: "opencodex", id: "opengateway/deepseek/deepseek-v4.1-flash-eco", roles: [{ role: "smol", auto: true }] }]))).toBe(false);
    expect(pickerShowsRoles(expectation, picker([{ provider: "opencodex", id: "opengateway/deepseek/deepseek-v4.1-flash-eco" }]))).toBe(false);
  });

  it("waits for a cleared role to leave its row, and treats a role the picker cannot show as shown", () => {
    const rows = picker([{ provider: "a", id: "b", roles: [{ role: "advisor" }] }]);
    expect(pickerShowsRoles({ roles: {}, removed: ["advisor"] }, rows)).toBe(false);
    expect(pickerShowsRoles({ roles: {}, removed: ["advisor"] }, picker([{ provider: "a", id: "b", roles: [{ role: "advisor", auto: true }] }]))).toBe(true);
    expect(pickerShowsRoles({ roles: { web: "web/parallel", plan: "x/not-listed" }, removed: [] }, rows)).toBe(true);
  });
});

describe("ompConfigRunner", () => {
  function fakeOmp(script: string) {
    const directory = mkdtempSync(path.join(tmpdir(), "gajae-omp-config-"));
    const binary = path.join(directory, "omp");
    writeFileSync(binary, `#!/bin/sh\n${script}\n`);
    chmodSync(binary, 0o755);
    return { binary, directory };
  }

  it("runs omp config with the arguments as they are, in the folder, and answers what it printed", async () => {
    const { binary, directory } = fakeOmp('printf "%s|" "$@"; echo; pwd');
    const run = ompConfigRunner({ binary, cwd: directory, env: { PATH: "/usr/bin:/bin" } });
    const out = await run(["set", "modelRoles", '{"default":"a/b:high"}']);
    expect(out.split("\n")[0]).toBe('config|set|modelRoles|{"default":"a/b:high"}|');
    expect(out).toContain(path.basename(directory));
  });

  it("rejects with what omp said when it fails", async () => {
    const { binary, directory } = fakeOmp('echo "Error: Invalid value: bogus" >&2; exit 1');
    const run = ompConfigRunner({ binary, cwd: directory, env: { PATH: "/usr/bin:/bin" } });
    await expect(run(["set", "defaultThinkingLevel", "bogus"])).rejects.toThrow("omp config set defaultThinkingLevel failed: Error: Invalid value: bogus");
  });

  it("stops an omp that does not answer", async () => {
    const { binary, directory } = fakeOmp("sleep 5");
    const run = ompConfigRunner({ binary, cwd: directory, env: { PATH: "/usr/bin:/bin" }, timeoutMs: 100 });
    await expect(run(["get", "modelRoles", "--json"])).rejects.toThrow("timed out");
  });
});
