import type { OmpConfigRunner } from "./model-settings.js";

export const OMP_CONFIG_DEFAULTS: Record<string, unknown> = {
  modelRoles: {},
  "retry.fallbackChains": {},
  cycleOrder: ["smol", "default", "slow"],
  modelPresets: {},
  defaultThinkingLevel: "high",
  "compaction.thresholdTokens": -1,
  "compaction.thresholdPercent": -1,
  "compaction.modelThresholds": {},
};

export function fakeOmpConfig(initial: Record<string, unknown> = {}, options: { delayMs?: number; failSet?: string } = {}) {
  const store: Record<string, unknown> = { ...OMP_CONFIG_DEFAULTS, ...structuredClone(initial) };
  const calls: string[][] = [];
  const run: OmpConfigRunner = async (args) => {
    calls.push([...args]);
    if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
    const [action, key, value] = args as [string, string, string | undefined];
    if (action === "list") return JSON.stringify(Object.fromEntries(Object.entries(store).map(([name, entry]) => [name, { value: entry, type: "record", description: "" }])), null, 2);
    if (action === "get") return JSON.stringify({ key, value: store[key], type: "record", description: "" }, null, 2);
    if (action === "set") {
      if (options.failSet === key) throw new Error(`omp config set ${key} failed: Error: Invalid value`);
      try {
        store[key] = JSON.parse(value!);
      } catch {
        store[key] = value;
      }
      return `Set ${key}`;
    }
    if (action === "reset") {
      if (key in OMP_CONFIG_DEFAULTS) store[key] = OMP_CONFIG_DEFAULTS[key];
      else delete store[key];
      return `Reset ${key}`;
    }
    throw new Error(`unexpected omp config ${action}`);
  };
  const writes = () => calls.filter((call) => call[0] === "set" || call[0] === "reset");
  return { store, calls, run, writes };
}
