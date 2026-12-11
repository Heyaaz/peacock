/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentKindId } from "../../shared/agent-contract";
import type { ModelUsageReport, ModelUsageSource, ModelUsageWindow } from "../../shared/model-usage";
import { setLanguageMode } from "../i18n";
import { ComposerLimitNote } from "./composer-limit-note";
import { UsageFooter } from "./usage-footer";
import { limitNote, limitNoteText, usageProviderOf } from "./usage-limit-note";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
});

const now = Date.parse("2026-12-11T00:00:00.000Z");
const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();

const claude = (...windows: ModelUsageWindow[]): ModelUsageSource => ({
  id: "claude",
  label: "Claude",
  rowKind: "account",
  rows: [{ label: "someone@example.com", active: true, windows }],
});

describe("limitNote", () => {
  it("says nothing while every window has more than a fifth left", () => {
    expect(limitNote(claude({ kind: "five_hour", remainingPercent: 21 }, { kind: "weekly", remainingPercent: 60 }), now)).toBeUndefined();
  });

  it("speaks at a fifth left, as the ring turns red, naming the window and when it resets", () => {
    const source = claude({ kind: "five_hour", remainingPercent: 20, resetsAt: at(80) }, { kind: "weekly", remainingPercent: 70 });
    const note = limitNote(source, now)!;
    expect(note).toEqual({ window: "5시간", percent: 20, resetIn: "1시간 20분" });
    expect(limitNoteText(source, note)).toBe("Claude 5시간 한도 20% 남음 · 1시간 20분 뒤 초기화");
  });

  it("names the tightest window when both are low", () => {
    const note = limitNote(claude({ kind: "five_hour", remainingPercent: 18 }, { kind: "weekly", remainingPercent: 4, resetsAt: at(3 * 24 * 60) }), now)!;
    expect(note).toEqual({ window: "주간", percent: 4, resetIn: "3일" });
  });

  it("leaves the reset out when the provider names none, and rounds what is left", () => {
    const source = claude({ kind: "five_hour", remainingPercent: 13.6 });
    const note = limitNote(source, now)!;
    expect(note.percent).toBe(14);
    expect(note.resetIn).toBe("");
    expect(limitNoteText(source, note)).toBe("Claude 5시간 한도 14% 남음");
  });

  it("does not warn about a window whose reset has passed", () => {
    expect(limitNote(claude({ kind: "five_hour", remainingPercent: 3, resetsAt: at(-5) }, { kind: "weekly", remainingPercent: 60 }), now)).toBeUndefined();
  });

  it("does not let one model's limit speak for the session while the provider has general windows", () => {
    expect(limitNote(claude({ kind: "five_hour", remainingPercent: 54 }, { kind: "scoped", label: "Fable", remainingPercent: 5 }), now)).toBeUndefined();
    const only: ModelUsageSource = { id: "antigravity", label: "Antigravity", rows: [{ label: "Gemini", windows: [{ kind: "scoped", label: "Gemini", remainingPercent: 9 }] }] };
    expect(limitNoteText(only, limitNote(only, now)!)).toBe("Antigravity Gemini 한도 9% 남음");
  });

  it("follows the signed-in account, not another one closer to its limit", () => {
    const source: ModelUsageSource = {
      id: "claude",
      label: "Claude",
      rowKind: "account",
      rows: [
        { label: "in@example.com", active: true, windows: [{ kind: "five_hour", remainingPercent: 80 }] },
        { label: "other@example.com", windows: [{ kind: "five_hour", remainingPercent: 2 }] },
      ],
    };
    expect(limitNote(source, now)).toBeUndefined();
  });

  it("says it in English", () => {
    setLanguageMode("en");
    const source = claude({ kind: "five_hour", remainingPercent: 14, resetsAt: at(80) });
    expect(limitNoteText(source, limitNote(source, now)!)).toBe("Claude 5h limit 14% left · Resets in 1h 20m");
  });
});

describe("usageProviderOf", () => {
  it("maps the agents the rail meters and no other", () => {
    expect(usageProviderOf("claude")).toBe("claude");
    expect(usageProviderOf("codex")).toBe("codex");
    expect(usageProviderOf("antigravity")).toBe("antigravity");
    for (const kind of ["gjc", "omp", "shell", undefined] as const) expect(usageProviderOf(kind)).toBeUndefined();
  });
});

describe("ComposerLimitNote", () => {
  const report = (): ModelUsageReport => ({
    readAt: new Date().toISOString(),
    sources: [
      claude({ kind: "five_hour", remainingPercent: 14, resetsAt: new Date(Date.now() + 79 * 60_000 + 30_000).toISOString() }, { kind: "weekly", remainingPercent: 60 }),
      { id: "codex", label: "Codex", rows: [{ label: "Codex", windows: [{ kind: "five_hour", remainingPercent: 78 }, { kind: "weekly", remainingPercent: 32 }] }] },
    ],
  });

  async function render(agentKind: AgentKindId | undefined, read = vi.fn(async () => report())) {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(ComposerLimitNote, { agentKind, bridge: { read } }));
    });
    return { container, read };
  }

  it("shows the line under a Claude session whose five-hour window is nearly spent", async () => {
    const { container } = await render("claude");
    expect(container.querySelector(".composer-limit-note")?.textContent).toBe("Claude 5시간 한도 14% 남음 · 1시간 20분 뒤 초기화");
  });

  it("follows the session's own provider: Codex has room, so a Codex session shows nothing", async () => {
    const { container } = await render("codex");
    expect(container.querySelector(".composer-limit-note")).toBeNull();
  });

  it("does not even read the limits for an agent that has none", async () => {
    for (const kind of ["gjc", "omp", "shell", undefined] as const) {
      const { container, read } = await render(kind);
      expect(container.querySelector(".composer-limit-note")).toBeNull();
      expect(read).not.toHaveBeenCalled();
      act(() => root?.unmount());
      document.body.innerHTML = "";
    }
  });

  it("shares one reading with the rail's rings instead of reading twice", async () => {
    const read = vi.fn(async () => report());
    const shared = { read };
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement("div", null, createElement(UsageFooter, { bridge: shared }), createElement(ComposerLimitNote, { agentKind: "claude", bridge: shared })),
      );
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".usage-ring")).not.toBeNull();
    expect(container.querySelector(".composer-limit-note")?.textContent).toContain("Claude 5시간 한도 14% 남음");
  });

  it("stays out of the way when the host cannot read limits", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(createElement(ComposerLimitNote, { agentKind: "claude" }));
    });
    expect(container.querySelector(".composer-limit-note")).toBeNull();
  });
});
