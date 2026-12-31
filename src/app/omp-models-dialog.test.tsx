/**
 * @vitest-environment happy-dom
 */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelSettingsChange, ModelSettingsSnapshot } from "../../shared/model-settings";
import { OmpModelsDialog } from "./omp-models-dialog";

const ERGO = "opencodex/opengateway/amazon/ergo-1.0-ultrafast";
const ASTRA = "opencodex/gpt-6.3-astra";
const GROK = "opencodex/xai/grok-4.7";

function snapshot(): ModelSettingsSnapshot {
  return {
    models: [
      { value: ERGO, provider: "opencodex", id: "opengateway/amazon/ergo-1.0-ultrafast", name: "ergo", kind: "chat", current: true, recent: true, contextWindow: 950_000, maxOutput: 65_536, cost: { input: 0, output: 0 }, reasoning: true, thinkingLevels: ["auto", "low", "high", "max"], roles: [{ role: "default" }, { role: "smol" }] },
      { value: ASTRA, provider: "opencodex", id: "gpt-6.3-astra", name: "GPT-6.3 Astra", kind: "chat", intelligence: 64, tokensPerSecond: 30, cost: { input: 1, output: 4 }, roles: [{ role: "slow" }] },
      { value: GROK, provider: "opencodex", id: "xai/grok-4.7", name: "Grok 4.7", kind: "chat", intelligence: 35, tokensPerSecond: 94 },
    ],
    roles: [
      { id: "default", tag: "DEFAULT", description: "Default", section: "chat", model: ERGO, thinking: "high", fallbacks: [GROK], cycle: 2 },
      { id: "smol", tag: "SMOL", description: "Fast", section: "chat", model: ERGO, thinking: "high", fallbacks: [], cycle: 1 },
      { id: "slow", tag: "SLOW", description: "Thinking", section: "chat", model: ASTRA, thinking: "high", fallbacks: [], cycle: 3 },
      { id: "vision", tag: "VISION", description: "Vision", section: "chat", fallbacks: [] },
      { id: "web", tag: "WEB", description: "Web search", section: "kind", fallbacks: [] },
    ],
    providers: [{ id: "opencodex", models: 3, signedIn: true }],
    presets: ["gpt", "grok"],
    activePreset: null,
    compaction: { thresholdTokens: 200_000, modelThresholds: {} },
    thinkingLevels: ["off", "low", "medium", "high", "xhigh", "max"],
    currentModel: ERGO,
  };
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
});

async function open(update = vi.fn(async (_change: ModelSettingsChange) => snapshot()), onSwitchModel = vi.fn(async () => undefined)) {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const onClose = vi.fn();
  await act(async () => {
    root!.render(createElement(OmpModelsDialog, { load: async () => snapshot(), update, onSwitchModel, onClose }) as ReactNode);
  });
  await act(async () => undefined);
  return { update, onSwitchModel, onClose };
}

function button(label: string): HTMLButtonElement {
  const found = [...(host?.querySelectorAll("button") ?? [])].find((element) => element.textContent?.trim() === label);
  if (!(found instanceof HTMLButtonElement)) throw new Error("no button " + label);
  return found;
}

async function click(element: Element): Promise<void> {
  await act(async () => {
    element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("OmpModelsDialog for GJC", () => {
  const gjc = (scope: "session" | "global"): ModelSettingsSnapshot => ({
    ...snapshot(),
    scope,
    activePreset: "astra",
    roles:
      scope === "session"
        ? [
            { id: "executor", tag: "EXECUTOR", description: "구현", section: "chat", autoModel: ASTRA, thinking: "low", fallbacks: [], source: "preset" },
            { id: "planner", tag: "PLANNER", description: "계획", section: "chat", model: GROK, fallbacks: [], source: "session" },
          ]
        : [{ id: "executor", tag: "EXECUTOR", description: "구현", section: "chat", model: ERGO, thinking: "high", fallbacks: [GROK], source: "preset" }],
  });

  async function openGjc() {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    const load = vi.fn(async (scope: "session" | "global") => gjc(scope));
    const update = vi.fn(async (_change: ModelSettingsChange, scope?: "session" | "global") => gjc(scope!));
    await act(async () => root!.render(createElement(OmpModelsDialog, { load, update, onClose: vi.fn(), agentLabel: "GJC" }) as ReactNode));
    return { load, update };
  }
  const labels = () => [...(host?.querySelectorAll(".omp-models-footer button") ?? [])].map((element) => element.textContent?.trim());
  const modelRows = () => [...(host?.querySelectorAll(".omp-models-row") ?? [])];
  const roleRows = () => [...(host?.querySelectorAll(".omp-models-role-row") ?? [])];

  it("opens on this chat, says where each model comes from, and offers only what a chat can change", async () => {
    const { load, update } = await openGjc();
    expect(load).toHaveBeenCalledWith("session");
    expect(roleRows().map((row) => row.getAttribute("aria-selected"))).toEqual(["true", "false"]);
    expect(roleRows()[0]!.textContent).toContain("프리셋");
    expect(roleRows()[0]!.textContent).toContain(ASTRA);
    expect(roleRows()[0]!.textContent).not.toContain("auto →");
    expect(roleRows()[1]!.textContent).toContain("이 채팅");
    expect(labels()).toEqual(["비우기", "닫기"]);
    expect(button("비우기").disabled).toBe(true);
    await click(roleRows()[1]!);
    expect(labels()).toEqual(["비우기", "취소"]);
    await click(button("비우기"));
    expect(update).toHaveBeenCalledWith({ type: "role", role: "planner", model: null }, "session");
  });

  it("switches to the global defaults and drops a thinking level the new model does not have", async () => {
    const { load, update } = await openGjc();
    await click(button("전역 기본값"));
    expect(load).toHaveBeenLastCalledWith("global");
    expect(labels()).toEqual(["fallback 추가", "비우기", "생각 수준", "닫기"]);
    await click(roleRows()[0]!);
    await click(modelRows()[0]!);
    await click(modelRows().find((row) => row.textContent?.includes(ASTRA))!);
    expect(update).toHaveBeenCalledWith({ type: "role", role: "executor", model: ASTRA, thinking: null }, "global");
  });

  it("goes from a role to its providers, then to that provider's models", async () => {
    const { update } = await openGjc();
    await click(roleRows()[0]!);
    expect(modelRows().map((row) => row.querySelector(".omp-models-value")?.textContent)).toEqual(["opencodex"]);
    await click(modelRows()[0]!);
    expect(modelRows()).toHaveLength(3);
    await click(modelRows().find((row) => row.textContent?.includes(GROK))!);
    expect(update).toHaveBeenCalledWith({ type: "role", role: "executor", model: GROK, thinking: null }, "session");
    expect(roleRows()).toHaveLength(2);
  });

  it("puts the cursor on the first match of a search, and Enter picks it", async () => {
    const { update } = await openGjc();
    await click(roleRows()[0]!);
    const search = host!.querySelector<HTMLInputElement>(".omp-models-search input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "grok");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(host!.querySelector(".omp-models-list .is-selected")?.textContent).toContain(GROK);
    await act(async () => void search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
    expect(update).toHaveBeenCalledWith({ type: "role", role: "executor", model: GROK, thinking: null }, "session");
  });

  it("opens on what it showed last while GJC answers, and keeps a change made meanwhile", async () => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    let answer = (_: ModelSettingsSnapshot): void => undefined;
    const load = () => new Promise<ModelSettingsSnapshot>((resolve) => (answer = resolve));
    const changed = gjc("session");
    changed.roles[0] = { ...changed.roles[0]!, model: GROK };
    const update = vi.fn(async () => changed);
    await act(async () => root!.render(createElement(OmpModelsDialog, { load, update, cached: gjc, onClose: vi.fn(), agentLabel: "GJC" }) as ReactNode));
    expect(host.textContent).not.toContain("묻는 중");
    await click(roleRows()[0]!);
    await click(modelRows()[0]!);
    await click(modelRows().find((row) => row.textContent?.includes(GROK))!);
    await act(async () => answer(gjc("session")));
    expect(roleRows()[0]!.textContent).toContain(GROK);
  });

  it("goes through the same steps with the arrow keys, Enter and Escape", async () => {
    const { update } = await openGjc();
    const press = (key: string) => act(async () => void document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
    const at = () => host!.querySelector(".omp-models-list .is-selected")?.textContent;
    await press("ArrowDown");
    expect(at()).toContain("Planner");
    await press("Enter");
    expect(at()).toContain("opencodex");
    await press("Enter");
    expect(at()).toContain(GROK);
    await press("Escape");
    expect(modelRows()).toHaveLength(1);
    await press("Enter");
    await press("ArrowUp");
    expect(at()).toContain(ASTRA);
    await press("Enter");
    expect(update).toHaveBeenCalledExactlyOnceWith({ type: "role", role: "planner", model: ASTRA, thinking: null }, "session");
    await press("ArrowUp");
    expect(at()).toContain("Executor");
  });
});

describe("OmpModelsDialog", () => {
  it("lists the roles with their models, cycle places and fallbacks", async () => {
    await open();
    const rows = [...(host?.querySelectorAll(".omp-models-role-row") ?? [])].map((row) => row.textContent?.replace(/\s+/gu, " ").trim());
    expect(rows[0]).toContain("Default");
    expect(rows[0]).toContain("cycle 2");
    expect(rows[0]).toContain(ERGO);
    expect(rows[1]).toBe(GROK);
    expect(rows.some((row) => row?.includes("Smol") && row.includes("Fast"))).toBe(true);
    expect(rows.some((row) => row?.startsWith("WEB") && row.includes("Web search"))).toBe(true);
  });

  it("picks a model for the selected role", async () => {
    const { update } = await open();
    const slow = [...(host?.querySelectorAll(".omp-models-role-row") ?? [])].find((row) => row.textContent?.startsWith("Slow"));
    await click(slow!);
    await click(button("모델 고르기"));
    const grok = [...(host?.querySelectorAll(".omp-models-row") ?? [])].find((row) => row.textContent?.includes(GROK));
    await click(grok!);
    await click(button("이 모델로 지정"));
    expect(update).toHaveBeenCalledWith({ type: "role", role: "slow", model: GROK, thinking: "high" });
  });

  it("adds a fallback to the end of the role's chain", async () => {
    const { update } = await open();
    await click(button("fallback 추가"));
    const astra = [...(host?.querySelectorAll(".omp-models-row") ?? [])].find((row) => row.textContent?.includes(ASTRA));
    await click(astra!);
    await click(button("fallback으로 추가"));
    expect(update).toHaveBeenCalledWith({ type: "fallbacks", role: "default", chain: [GROK, ASTRA] });
  });

  it("takes a role out of the model cycle and applies the next preset", async () => {
    const { update } = await open();
    await click(button("순환에서 빼기"));
    expect(update).toHaveBeenCalledWith({ type: "cycle", order: ["smol", "slow"] });
    await click(button("다음 프리셋"));
    expect(update).toHaveBeenCalledWith({ type: "apply-preset", name: "gpt" });
  });

  it("sets a role's thinking level from its model's levels", async () => {
    const { update } = await open();
    await click(button("생각 수준"));
    await click(button("max"));
    expect(update).toHaveBeenCalledWith({ type: "role", role: "default", model: ERGO, thinking: "max" });
  });

  it("switches this chat to a model from the catalog", async () => {
    const { onSwitchModel } = await open();
    const all = [...(host?.querySelectorAll(".omp-models-nav button") ?? [])].find((element) => element.textContent?.startsWith("모든 모델"));
    await click(all!);
    const grok = [...(host?.querySelectorAll(".omp-models-row") ?? [])].find((row) => row.textContent?.includes(GROK));
    await click(grok!);
    await click(button("이 대화에 쓰기"));
    expect(onSwitchModel).toHaveBeenCalledWith(GROK);
  });
});
