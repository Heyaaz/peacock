/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentControlPreferences, ToolViewMode } from "../../shared/agent-contract";
import { getLanguage, setLanguageMode } from "../i18n";
import { readStoredTheme, setThemeMode } from "../theme";
import { readPhoneToolViewMode, storePhoneToolViewMode } from "./phone-settings";
import { PhoneSettingsSheet } from "./phone-settings-sheet";
import { usePreferenceToggles } from "./use-preference-toggles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLElement;

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
  setThemeMode("dark");
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    values,
  };
}

describe("the density a phone keeps for itself", () => {
  it("reads back what it stored, keeps an older choice, and falls back to reader for anything else", () => {
    const storage = memoryStorage();
    expect(readPhoneToolViewMode(storage)).toBe("reader");
    storePhoneToolViewMode("detailed", storage);
    expect(readPhoneToolViewMode(storage)).toBe("detailed");
    expect(readPhoneToolViewMode(memoryStorage({ "gajae:remote.tool-view-mode": "basic" }))).toBe("basic");
    expect(readPhoneToolViewMode(memoryStorage({ "gajae:remote.tool-view-mode": "huge" }))).toBe("reader");
    const broken = { getItem: () => { throw new Error("denied"); } };
    expect(readPhoneToolViewMode(broken)).toBe("reader");
  });

  it("is stored by the header's density menu when there is no host settings bridge", async () => {
    const handle: { change?: (mode: ToolViewMode) => void } = {};
    function Host() {
      const [preferences, setPreferences] = useState({ toolViewMode: "reasoning" } as AgentControlPreferences);
      const ref = useRef(preferences);
      useEffect(() => {
        ref.current = preferences;
      }, [preferences]);
      const { changeToolViewMode } = usePreferenceToggles(undefined, ref, setPreferences, vi.fn(), vi.fn());
      useEffect(() => {
        handle.change = changeToolViewMode;
      });
      return null;
    }
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root!.render(createElement(Host)));
    await act(async () => handle.change!("basic"));
    expect(readPhoneToolViewMode()).toBe("basic");
  });
});

describe("the phone's settings sheet", () => {
  async function mount(toolViewMode: ToolViewMode = "reasoning") {
    const onToolViewModeChange = vi.fn();
    const onClose = vi.fn();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root!.render(createElement(PhoneSettingsSheet, { toolViewMode, onToolViewModeChange, onClose }));
    });
    return { onToolViewModeChange, onClose };
  }

  const group = (label: string) => host.querySelector<HTMLElement>(`[role="radiogroup"][aria-label="${label}"]`)!;
  const option = (label: string, name: string) =>
    [...group(label).querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === name)!;
  const click = async (button: HTMLElement) => {
    await act(async () => button.click());
  };

  it("is a modal dialog, so Escape closes it instead of stopping the run behind it", async () => {
    const { onClose } = await mount();
    expect(host.querySelector('[role="dialog"][aria-modal="true"]')).not.toBeNull();
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => document.dispatchEvent(event));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it("changes the theme and language in this browser only, without asking the host", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(window.agentControlDesktop).toBeUndefined();
    await mount();
    await click(option("테마", "라이트"));
    expect(readStoredTheme()).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(option("테마", "라이트").getAttribute("aria-checked")).toBe("true");
    await click(option("테마", "Midnight"));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.palette).toBe("midnight");
    await click(option("테마", "Frost"));
    expect(readStoredTheme()).toBe("frost");
    expect(document.documentElement.dataset.theme).toBe("light");
    await click(option("언어", "English"));
    expect(getLanguage()).toBe("en");
    expect(window.localStorage.getItem("gajae:language")).toBe("en");
    // the sheet follows the language it just chose
    expect(host.querySelector("h2")?.textContent).toBe("This device's settings");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("hands a density choice to the shell, which keeps it", async () => {
    const { onToolViewModeChange } = await mount("reasoning");
    expect(option("대화 표시 방식", "기본").getAttribute("aria-checked")).toBe("true");
    await click(option("대화 표시 방식", "상세"));
    expect(onToolViewModeChange).toHaveBeenCalledExactlyOnceWith("detailed");
  });

  it("offers the reader density and shows the choice it was given", async () => {
    const { onToolViewModeChange } = await mount("reader");
    expect(option("대화 표시 방식", "리더").getAttribute("aria-checked")).toBe("true");
    await click(option("대화 표시 방식", "리더"));
    expect(onToolViewModeChange).toHaveBeenCalledWith("reader");
  });
});
