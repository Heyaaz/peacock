import { describe, expect, it } from "vitest";
import { MockAgentBackend } from "./mock-agent-backend";
import { MockModelSettings } from "./mock-model-settings";

describe("MockModelSettings", () => {
  it("looks like omp's: 16 roles, dozens of models, a fallback chain, a cycle and presets", () => {
    const snapshot = new MockModelSettings().snapshot();
    expect(snapshot.roles).toHaveLength(16);
    expect(snapshot.roles.map((role) => role.id).slice(0, 3)).toEqual(["default", "smol", "slow"]);
    expect(snapshot.models.length).toBeGreaterThanOrEqual(30);
    expect(snapshot.models.filter((model) => model.current)).toHaveLength(1);
    expect(snapshot.roles.find((role) => role.id === "default")?.fallbacks.length).toBeGreaterThan(0);
    expect(snapshot.roles.filter((role) => role.cycle).map((role) => role.id)).toEqual(["default", "smol", "slow"]);
    expect(snapshot.presets).toHaveLength(2);
    expect(snapshot.roles.find((role) => role.id === "web")?.model).toBe("web/parallel");
    expect(snapshot.providers.some((provider) => provider.signedIn === false)).toBe(true);
    const known = new Set(snapshot.models.map((model) => model.value));
    for (const role of snapshot.roles) if (role.model && !role.model.startsWith("web/")) expect(known.has(role.model), role.model).toBe(true);
  });

  it("applies every kind of change", () => {
    const mock = new MockModelSettings();
    let snapshot = mock.update({ type: "role", role: "vision", model: "google/gemini-3-pro", thinking: "low" });
    expect(snapshot.roles.find((role) => role.id === "vision")).toMatchObject({ model: "google/gemini-3-pro", thinking: "low" });
    expect(snapshot.models.find((model) => model.value === "google/gemini-3-pro")?.roles).toEqual([{ role: "vision" }]);
    snapshot = mock.update({ type: "role", role: "vision", model: null });
    expect(snapshot.roles.find((role) => role.id === "vision")).not.toHaveProperty("model");
    snapshot = mock.update({ type: "fallbacks", role: "slow", chain: ["xai/grok-4.7"] });
    expect(snapshot.roles.find((role) => role.id === "slow")?.fallbacks).toEqual(["xai/grok-4.7"]);
    snapshot = mock.update({ type: "fallbacks", role: "slow", chain: [] });
    expect(snapshot.roles.find((role) => role.id === "slow")?.fallbacks).toEqual([]);
    snapshot = mock.update({ type: "cycle", order: ["slow", "default"] });
    expect(snapshot.roles.filter((role) => role.cycle).map((role) => [role.id, role.cycle])).toEqual([["default", 2], ["slow", 1]]);
    snapshot = mock.update({ type: "compaction", model: "xai/grok-4.7", tokens: 90000 });
    expect(snapshot.compaction.modelThresholds["xai/grok-4.7"]).toBe(90000);
    snapshot = mock.update({ type: "compaction", model: "xai/grok-4.7", tokens: null });
    expect(snapshot.compaction.modelThresholds).not.toHaveProperty("xai/grok-4.7");
  });

  it("saves the roles as a preset, which is then the active one, and puts a preset back", () => {
    const mock = new MockModelSettings();
    expect(mock.snapshot().activePreset).toBeNull();
    const saved = mock.update({ type: "save-preset", name: "mine" });
    expect(saved.presets).toContain("mine");
    expect(saved.activePreset).toBe("mine");
    expect(mock.update({ type: "role", role: "default", model: "xai/grok-4.7" }).activePreset).toBeNull();
    const applied = mock.update({ type: "apply-preset", name: "mine" });
    expect(applied.activePreset).toBe("mine");
    expect(applied.roles.find((role) => role.id === "default")?.model).toBe("openai-codex/gpt-6.2-astra");
    expect(mock.update({ type: "apply-preset", name: "deep" }).roles.find((role) => role.id === "slow")).toMatchObject({ model: "anthropic/claude-opus-5-5", thinking: "max" });
    expect(() => mock.update({ type: "apply-preset", name: "nope" })).toThrow("Model preset not found");
  });

  it("keeps each backend's settings of its own", async () => {
    const first = new MockAgentBackend();
    const second = new MockAgentBackend();
    await first.getModelSettings("agent-control");
    await first.updateModelSettings("agent-control", { type: "cycle", order: ["plan"] });
    const changed = await first.getModelSettings("agent-control");
    const untouched = await second.getModelSettings("agent-control");
    expect(changed.roles.find((role) => role.id === "plan")?.cycle).toBe(1);
    expect(untouched.roles.find((role) => role.id === "plan")?.cycle).toBeUndefined();
    first.dispose();
    second.dispose();
  });
});
