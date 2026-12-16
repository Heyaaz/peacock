/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { initializeTheme } from "../theme";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_NOTIFICATION_PREFERENCES } from "../../shared/agent-contract";
import { DEFAULT_DESKTOP_INTEGRATION } from "../../shared/desktop-integration";
import type { QuickInputShortcutStatus } from "../../shared/quick-input";
import { buildUsageReport } from "../../shared/usage-report-model";
import type { AgentControlPreferences } from "../backend/types";
import { setLanguageMode } from "../i18n";
import { forgetNudgeState } from "./nudge-store";
import {
  canSavePreferences,
  mergeInitialPreferences,
  resolvePreferenceSave,
  SettingsDialog,
  settingsErrorMessage,
} from "./settings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

afterEach(() => {
  setLanguageMode("ko");
  vi.unstubAllGlobals();
});

const fallback: AgentControlPreferences = {
  workspace: "/fallback",
  workspaceLabel: "개인 Workspace",
  modelPreset: "codex-medium",
  permissionHandling: "prompt",
  agents: {},
  thoughtsExpanded: false,
  toolViewMode: "reasoning",
  notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES,
  desktopIntegration: DEFAULT_DESKTOP_INTEGRATION,
  language: "ko",
  runningSubmission: "queue",
};

const loaded: AgentControlPreferences = {
  ...fallback,
  workspace: "/loaded",
  modelPreset: "codex-pro",
  agents: { gjc: { executable: "/opt/gjc" } },
  permissionHandling: "always-allow",
};

describe("settings preference loading", () => {
  it("keeps only the fields edited while the initial read was pending", () => {
    const edited = { ...fallback, modelPreset: "custom-profile" };

    expect(mergeInitialPreferences(edited, loaded, ["modelPreset"])).toEqual({
      preferences: { ...loaded, modelPreset: "custom-profile" },
      original: loaded,
    });
  });

  it("merges several edited fields over the loaded preferences", () => {
    const edited = {
      ...fallback,
      workspace: "/picked",
      thoughtsExpanded: true,
    };
    expect(
      mergeInitialPreferences(edited, loaded, ["workspace", "thoughtsExpanded"]),
    ).toEqual({
      preferences: {
        ...loaded,
        workspace: "/picked",
        thoughtsExpanded: true,
      },
      original: loaded,
    });
  });

  it("uses the loaded preferences when no edit preceded the response", () => {
    expect(mergeInitialPreferences(fallback, loaded, [])).toEqual({
      preferences: loaded,
      original: loaded,
    });
  });
});

describe("settings save gate", () => {
  it("does not save before the initial read succeeds", () => {
    expect(canSavePreferences(true, false, true, false)).toBe(false);
    expect(canSavePreferences(true, false, true, true)).toBe(true);
  });

  it("still requires a change, an idle save, and a bridge", () => {
    expect(canSavePreferences(false, false, true, true)).toBe(false);
    expect(canSavePreferences(true, true, true, true)).toBe(false);
    expect(canSavePreferences(true, false, false, true)).toBe(false);
  });
});

describe("settings save completion", () => {
  const saved: AgentControlPreferences = {
    ...loaded,
    modelPreset: "saved-profile",
    agents: {},
  };
  const newer: AgentControlPreferences = {
    ...loaded,
    modelPreset: "edited-while-saving",
  };

  it("adopts the saved values and closes only for the same draft", () => {
    expect(
      resolvePreferenceSave({
        mounted: true,
        revisionAtSave: 3,
        revisionNow: 3,
        current: loaded,
        saved,
      }),
    ).toEqual({
      notify: true,
      close: true,
      preferences: saved,
      original: saved,
    });
  });

  it("keeps an edit made while the save was pending and stays open", () => {
    expect(
      resolvePreferenceSave({
        mounted: true,
        revisionAtSave: 3,
        revisionNow: 4,
        current: newer,
        saved,
      }),
    ).toEqual({
      notify: true,
      close: false,
      preferences: newer,
      original: saved,
    });
  });

  it("lets no response from an unmounted dialog touch the active one", () => {
    expect(
      resolvePreferenceSave({
        mounted: false,
        revisionAtSave: 7,
        revisionNow: 7,
        current: newer,
        saved,
      }),
    ).toEqual({
      notify: false,
      close: false,
      preferences: newer,
      original: newer,
    });
  });
});

describe("settings dialog language", () => {
  it("renders its navigation and appearance controls in English", () => {
    setLanguageMode("en");
    vi.stubGlobal("window", { agentControlDesktop: undefined });
    const markup = renderToStaticMarkup(
      createElement(SettingsDialog, {
        connection: {
          state: "connected",
          backend: "gjc",
          label: "GJC",
          detail: "",
          workspace: "/tmp",
        },
        thoughtsExpanded: false,
        onToggleThoughtsExpanded: () => undefined,
        onClose: () => undefined,
        onSaved: () => undefined,
        updateStatus: null,
        updateBusy: null,
        updateError: "",
        onCheckUpdate: () => undefined,
        onInstallUpdate: () => undefined,
      }),
    );
    expect(markup).toContain("General");
    expect(markup).toContain("Agents");
    expect(markup).toContain("Appearance");
    expect(markup).toContain("Notifications");
    expect(markup).not.toContain("모양");
    expect(markup).toContain("Keyboard shortcuts");
    expect(markup).toContain("⌘/ opens this list from anywhere.");
    expect(markup).toContain("Search all conversations");
  });

  it("lists the keyboard shortcuts on the general page", () => {
    vi.stubGlobal("window", { agentControlDesktop: undefined });
    const markup = renderToStaticMarkup(
      createElement(SettingsDialog, {
        connection: {
          state: "connected",
          backend: "gjc",
          label: "GJC",
          detail: "",
          workspace: "/tmp",
        },
        thoughtsExpanded: false,
        onToggleThoughtsExpanded: () => undefined,
        onClose: () => undefined,
        onSaved: () => undefined,
        updateStatus: null,
        updateBusy: null,
        updateError: "",
        onCheckUpdate: () => undefined,
        onInstallUpdate: () => undefined,
      }),
    );
    expect(markup).toContain("키보드 단축키");
    expect(markup).toContain("⌘/로 어디서든 이 목록을 엽니다.");
    expect(markup).toContain("<kbd>⌘</kbd><kbd>K</kbd>");
    expect(markup).toContain('aria-label="⌘1–⌘9"');
  });
});

describe("settings AI sign-in entry", () => {
  const dialog = (onLogin?: () => void) => {
    vi.stubGlobal("window", { agentControlDesktop: undefined });
    return renderToStaticMarkup(
      createElement(SettingsDialog, {
        initialTab: "agents",
        connection: { state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: "/tmp" },
        thoughtsExpanded: false,
        onToggleThoughtsExpanded: () => undefined,
        onClose: () => undefined,
        onSaved: () => undefined,
        updateStatus: null,
        updateBusy: null,
        updateError: "",
        onCheckUpdate: () => undefined,
        onInstallUpdate: () => undefined,
        onLogin,
      }),
    );
  };

  it("offers the sign-in on GJC's card when the host can run it", () => {
    const markup = dialog(() => undefined);
    const card = /<section id="agent-card-gjc"[\s\S]*?<\/section>/u.exec(markup)?.[0] ?? "";
    expect(card).toContain(">AI 로그인<");
    expect(card).toContain("API 키로 로그인합니다");
  });

  it("leaves the button out where the host cannot", () => {
    expect(dialog()).not.toContain(">AI 로그인<");
  });

  it("gives every agent the same card, with the agent's own mark", () => {
    const markup = dialog(() => undefined);
    for (const name of ["Claude Code", "Oh My Pi", "Codex", "Antigravity", "GJC"]) expect(markup).toContain(`aria-label="${name}"`);
    for (const kind of ["claude", "omp", "codex", "antigravity", "gjc"] as const)
      expect(markup).toContain(`data-agent="${kind}"`);
    expect(markup.match(/class="agent-card"/gu)).toHaveLength(5);
    expect(markup).toContain('list="gjc-model-profiles"');
    expect(markup).toContain("세부 설정");
    expect(markup).toContain("자동화");
  });
});

describe("settings reasoning-card toggle", () => {
  it("applies the window's preference at once instead of waiting in the runtime save", async () => {
    const onToggleThoughtsExpanded = vi.fn();
    const bridge = window as unknown as { agentControlDesktop?: unknown };
    bridge.agentControlDesktop = {
      settings: { getPreferences: async () => loaded, listCommandRules: async () => [], removeCommandRule: async () => [] },
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const render = (thoughtsExpanded: boolean) =>
      act(async () => {
        root.render(
          createElement(SettingsDialog, {
            connection: { state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: "/tmp" },
            thoughtsExpanded,
            onToggleThoughtsExpanded,
            onClose: () => undefined,
            onSaved: () => undefined,
            updateStatus: null,
            updateBusy: null,
            updateError: "",
            onCheckUpdate: () => undefined,
            onInstallUpdate: () => undefined,
          }),
        );
      });
    const checkbox = () =>
      [...host.querySelectorAll("label")]
        .find((label) => label.textContent?.includes("추론 카드 펼쳐 두기"))
        ?.querySelector<HTMLInputElement>("input[type=checkbox]");
    try {
      await render(false);
      await act(async () => checkbox()?.click());
      expect(onToggleThoughtsExpanded).toHaveBeenCalledOnce();
      await render(true);
      expect(checkbox()?.checked).toBe(true);
    } finally {
      act(() => root.unmount());
      host.remove();
      delete bridge.agentControlDesktop;
    }
  });
});

describe("settings one-time tips toggle", () => {
  it("switches the one-time nudges off and on, and keeps the choice", async () => {
    window.localStorage.removeItem("peacock.nudges.enabled");
    forgetNudgeState();
    const bridge = window as unknown as { agentControlDesktop?: unknown };
    bridge.agentControlDesktop = {
      settings: { getPreferences: async () => loaded, listCommandRules: async () => [], removeCommandRule: async () => [] },
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const checkbox = () =>
      [...host.querySelectorAll("label")]
        .find((label) => label.textContent?.includes("한 번만 보여 주는 안내"))
        ?.querySelector<HTMLInputElement>("input[type=checkbox]");
    try {
      await act(async () =>
        root.render(
          createElement(SettingsDialog, {
            connection: { state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: "/tmp" },
            thoughtsExpanded: false,
            onToggleThoughtsExpanded: () => undefined,
            onClose: () => undefined,
            onSaved: () => undefined,
            updateStatus: null,
            updateBusy: null,
            updateError: "",
            onCheckUpdate: () => undefined,
            onInstallUpdate: () => undefined,
          }),
        ),
      );
      expect(checkbox()?.checked).toBe(true);
      await act(async () => checkbox()?.click());
      expect(checkbox()?.checked).toBe(false);
      expect(window.localStorage.getItem("peacock.nudges.enabled")).toBe("0");
      await act(async () => checkbox()?.click());
      expect(checkbox()?.checked).toBe(true);
    } finally {
      act(() => root.unmount());
      host.remove();
      delete bridge.agentControlDesktop;
      window.localStorage.removeItem("peacock.nudges.enabled");
      forgetNudgeState();
    }
  });
});

describe("settings command rules", () => {
  const dialog = () =>
    createElement(SettingsDialog, {
      initialTab: "approvals",
      connection: { state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: "/tmp" },
      thoughtsExpanded: false,
      onToggleThoughtsExpanded: () => undefined,
      onClose: () => undefined,
      onSaved: () => undefined,
      updateStatus: null,
      updateBusy: null,
      updateError: "",
      onCheckUpdate: () => undefined,
      onInstallUpdate: () => undefined,
    });

  it("lists the saved rules under 승인 규칙 and deletes one", async () => {
    const rule = { tool: "bash", prefix: "git status", decision: "allow", createdAt: "2026-11-04T00:00:00.000Z" };
    const removeCommandRule = vi.fn(async () => []);
    const bridge = window as unknown as { agentControlDesktop?: unknown };
    bridge.agentControlDesktop = {
      settings: {
        getPreferences: async () => loaded,
        listCommandRules: async () => [{ root: "/work/alpha", rules: [rule] }],
        removeCommandRule,
      },
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(dialog()));
      expect(host.querySelector(".command-rules-project h4")?.textContent).toBe("alpha/work/alpha");
      await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="git status 규칙 삭제"]')!.click());
      expect(removeCommandRule).toHaveBeenCalledWith("/work/alpha", "git status");
      expect(host.querySelector(".command-rule-row")).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
      delete bridge.agentControlDesktop;
    }
  });

  it("hides the section where there is no desktop bridge", async () => {
    const bridge = window as unknown as { agentControlDesktop?: unknown };
    delete bridge.agentControlDesktop;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(dialog()));
      expect(host.querySelector(".command-rules")).toBeNull();
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});

describe("settings errors", () => {
  it("preserves useful Error messages and renders non-Error rejections", () => {
    expect(settingsErrorMessage(new Error("disk unavailable"))).toBe(
      "disk unavailable",
    );
    expect(settingsErrorMessage("IPC rejected")).toBe("IPC rejected");
  });
});

describe("settings desktop preferences (일반)", () => {
  it("saves each desktop toggle on its own without touching the others", async () => {
    const setDesktopIntegration = vi.fn(
      async (value: AgentControlPreferences["desktopIntegration"]) => value,
    );
    const bridge = window as unknown as { agentControlDesktop?: unknown };
    bridge.agentControlDesktop = {
      settings: {
        getPreferences: async () => loaded,
        listCommandRules: async () => [],
        removeCommandRule: async () => [],
        setDesktopIntegration,
        getAppUpdateStatus: async () => ({ state: "unchecked", currentVersion: "0.1.0" }),
        checkAppUpdate: async () => ({ state: "unchecked", currentVersion: "0.1.0" }),
        quickInputShortcutStatus: async () => ({ state: "registered", accelerator: "Control+Alt+Space" }),
      },
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(SettingsDialog, {
            connection: {
              state: "connected",
              backend: "gjc",
              label: "GJC",
              detail: "",
              workspace: "/tmp",
            },
            thoughtsExpanded: false,
            onToggleThoughtsExpanded: () => undefined,
            onClose: () => undefined,
            onSaved: () => undefined,
            updateStatus: null,
            updateBusy: null,
            updateError: "",
            onCheckUpdate: () => undefined,
            onInstallUpdate: () => undefined,
          }),
        );
      });
      const toggle = (label: string) =>
        host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
      expect(toggle("메뉴바에 상태 표시")?.checked).toBe(true);
      expect(toggle("Dock 배지")?.checked).toBe(true);

      await act(async () => toggle("메뉴바에 상태 표시")?.click());
      expect(setDesktopIntegration).toHaveBeenLastCalledWith({
        ...DEFAULT_DESKTOP_INTEGRATION,
        menuBarStatus: false,
      });
      await act(async () => toggle("Dock 배지")?.click());
      expect(setDesktopIntegration).toHaveBeenLastCalledWith({
        ...DEFAULT_DESKTOP_INTEGRATION,
        menuBarStatus: false,
        dockBadge: false,
      });
      expect(toggle("메뉴바에 상태 표시")?.checked).toBe(false);
      await act(async () => toggle("새 버전 알림")?.click());
      expect(setDesktopIntegration).toHaveBeenLastCalledWith({
        ...DEFAULT_DESKTOP_INTEGRATION,
        menuBarStatus: false,
        dockBadge: false,
        checkAppUpdates: false,
      });
    } finally {
      act(() => root.unmount());
      host.remove();
      delete bridge.agentControlDesktop;
    }
  });

  it("keeps every desktop toggle available in the native runtime", async () => {
    const setDesktopIntegration = vi.fn(
      async (value: AgentControlPreferences["desktopIntegration"]) => value,
    );
    const bridge = window as unknown as { agentControlDesktop?: unknown };
    bridge.agentControlDesktop = {
      nativeRuntime: true,
      settings: {
        getPreferences: async () => loaded,
        listCommandRules: async () => [],
        removeCommandRule: async () => [],
        setDesktopIntegration,
        getAppUpdateStatus: async () => ({ state: "unchecked", currentVersion: "0.1.0" }),
        checkAppUpdate: async () => ({ state: "unchecked", currentVersion: "0.1.0" }),
        quickInputShortcutStatus: async () => ({ state: "off" }),
      },
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(SettingsDialog, {
            connection: {
              state: "connected",
              backend: "gjc",
              label: "GJC",
              detail: "",
              workspace: "/tmp",
            },
            thoughtsExpanded: false,
            onToggleThoughtsExpanded: () => undefined,
            onClose: () => undefined,
            onSaved: () => undefined,
            updateStatus: null,
            updateBusy: null,
            updateError: "",
            onCheckUpdate: () => undefined,
            onInstallUpdate: () => undefined,
          }),
        );
      });
      const toggle = (label: string) =>
        host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
      for (const label of ["작업 중 잠자기 막기", "메뉴바에 상태 표시", "Dock 배지", "새 버전 알림"])
        expect(toggle(label), label).not.toBeNull();
      await act(async () => toggle("작업 중 잠자기 막기")?.click());
      expect(setDesktopIntegration).toHaveBeenLastCalledWith({
        ...DEFAULT_DESKTOP_INTEGRATION,
        preventSleep: false,
      });
    } finally {
      act(() => root.unmount());
      host.remove();
      delete bridge.agentControlDesktop;
    }
  });

  it("turns the quick input shortcut off and on, and shows a registration failure", async () => {
    let status: QuickInputShortcutStatus = {
      state: "registered",
      accelerator: "Control+Alt+Space",
    };
    const setDesktopIntegration = vi.fn(
      async (value: AgentControlPreferences["desktopIntegration"]) => {
        status = !value.quickInputShortcut
          ? { state: "off" }
          : value.quickInputShortcut === "Command+Space"
            ? { state: "failed", accelerator: "Command+Space", reason: "unavailable" }
            : { state: "registered", accelerator: value.quickInputShortcut };
        return value;
      },
    );
    const bridge = window as unknown as { agentControlDesktop?: unknown };
    bridge.agentControlDesktop = {
      settings: {
        getPreferences: async () => loaded,
        listCommandRules: async () => [],
        removeCommandRule: async () => [],
        setDesktopIntegration,
        getAppUpdateStatus: async () => ({ state: "unchecked", currentVersion: "0.1.0" }),
        checkAppUpdate: async () => ({ state: "unchecked", currentVersion: "0.1.0" }),
        quickInputShortcutStatus: async () => status,
      },
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          createElement(SettingsDialog, {
            connection: {
              state: "connected",
              backend: "gjc",
              label: "GJC",
              detail: "",
              workspace: "/tmp",
            },
            thoughtsExpanded: false,
            onToggleThoughtsExpanded: () => undefined,
            onClose: () => undefined,
            onSaved: () => undefined,
            updateStatus: null,
            updateBusy: null,
            updateError: "",
            onCheckUpdate: () => undefined,
            onInstallUpdate: () => undefined,
          }),
        );
      });
      const row = () => host.querySelector(".quick-input-shortcut-row");
      const toggle = () =>
        host.querySelector<HTMLInputElement>('input[aria-label="빠른 입력 단축키"]');
      const field = () =>
        host.querySelector<HTMLInputElement>('input[aria-label="단축키"]');
      expect(toggle()?.checked).toBe(true);
      expect(field()?.value).toBe("Control+Alt+Space");
      expect(row()?.textContent).toContain("Control+Alt+Space 등록됨");

      await act(async () => toggle()?.click());
      expect(setDesktopIntegration).toHaveBeenLastCalledWith({
        ...DEFAULT_DESKTOP_INTEGRATION,
        quickInputShortcut: "",
      });
      expect(field()).toBeNull();
      expect(row()?.textContent).toContain("꺼져 있습니다.");

      await act(async () => toggle()?.click());
      const input = field();
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      await act(async () => {
        input?.focus();
        setValue?.call(input, "Command+Space");
        input?.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => input?.blur());
      expect(setDesktopIntegration).toHaveBeenLastCalledWith({
        ...DEFAULT_DESKTOP_INTEGRATION,
        quickInputShortcut: "Command+Space",
      });
      expect(host.querySelector('.quick-input-shortcut-row [role="alert"]')?.textContent).toContain(
        "Command+Space을(를) 등록하지 못했습니다",
      );
    } finally {
      act(() => root.unmount());
      host.remove();
      delete bridge.agentControlDesktop;
    }
  });
});

describe("settings usage page", () => {
  it("opens the usage report for the settings folder without loading the management snapshot", async () => {
    const getUsageReport = vi.fn(async () => ({
      ...buildUsageReport([], { range: "30d", interval: "day", groupBy: "model" }, new Date(2026, 11, 11)),
      stale: false,
    }));
    const getSnapshot = vi.fn(async () => {
      throw new Error("the usage page must not wait for the snapshot");
    });
    const bridge = window as unknown as { agentControlDesktop?: unknown };
    bridge.agentControlDesktop = {
      settings: { getPreferences: async () => loaded, listCommandRules: async () => [], removeCommandRule: async () => [] },
      management: { getUsageReport, getSnapshot },
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          createElement(SettingsDialog, {
            initialTab: "usage",
            connection: { state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: "/tmp" },
            thoughtsExpanded: false,
            onToggleThoughtsExpanded: () => undefined,
            onClose: () => undefined,
            onSaved: () => undefined,
            updateStatus: null,
            updateBusy: null,
            updateError: "",
            onCheckUpdate: () => undefined,
            onInstallUpdate: () => undefined,
          }),
        ),
      );
      await act(async () => undefined);
      expect(host.textContent).toContain("GJC 기록의 기간별 토큰, 캐시, 비용");
      expect(host.textContent).toContain("이 기간에 GJC 사용 기록이 없습니다");
      expect(host.querySelector('button[aria-label="기간"]')).not.toBeNull();
      expect(getUsageReport).toHaveBeenLastCalledWith("/loaded", { range: "30d", interval: "day", groupBy: "model" });
      expect(getSnapshot).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      delete bridge.agentControlDesktop;
    }
  });
});

describe("settings appearance and terminal renderer", () => {
  const props = {
    connection: { state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: "/tmp" },
    thoughtsExpanded: false,
    onToggleThoughtsExpanded: () => undefined,
    onClose: () => undefined,
    onSaved: () => undefined,
    updateStatus: null,
    updateBusy: null,
    updateError: "",
    onCheckUpdate: () => undefined,
    onInstallUpdate: () => undefined,
  } as const;

  it("keeps compact layout fixed across settings visits", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const choose = async (label: string, option: string) => {
      await act(async () => host.querySelector<HTMLButtonElement>(`.dropdown-trigger[aria-label="${label}"]`)?.click());
      const entry = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        .find((button) => button.textContent === option);
      expect(entry).toBeDefined();
      await act(async () => entry?.click());
    };
    try {
      window.localStorage.setItem("peacock:workspace-layout", "standard");
      initializeTheme();
      await act(async () => root.render(createElement(SettingsDialog, props)));
      await choose("테마", "Frost");
      expect(document.documentElement.dataset).toMatchObject({ palette: "frost", theme: "light", layout: "compact" });
      await act(async () => root.render(null));
      await act(async () => root.render(createElement(SettingsDialog, props)));
      expect(host.querySelector('button[aria-label="작업 공간 레이아웃"]')).toBeNull();
      expect(host.querySelector('button[aria-label="테마"]')?.textContent).toContain("Frost");
      await choose("테마", "Midnight");
      expect(document.documentElement.dataset).toMatchObject({ palette: "midnight", theme: "dark", layout: "compact" });
    } finally {
      act(() => root.unmount());
      host.remove();
      window.localStorage.removeItem("peacock:workspace-layout");
      window.localStorage.removeItem("gajae:theme");
      delete document.documentElement.dataset.layout;
      delete document.documentElement.dataset.palette;
      delete document.documentElement.dataset.theme;
      document.documentElement.style.colorScheme = "";
    }
  });

  it("changes the conversation display mode from appearance settings", async () => {
    const onToolViewModeChange = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(createElement(SettingsDialog, { ...props, onToolViewModeChange })),
      );
      expect(host.textContent).toContain("대화 표시 방식");
      const trigger = host.querySelector<HTMLButtonElement>(
        '.dropdown-trigger[aria-label="대화 표시 방식"]',
      )!;
      expect(trigger.textContent).toContain("리더");
      await act(async () => trigger.click());
      const option = [...host.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(
        (button) => button.textContent?.includes("상세"),
      )!;
      await act(async () => option.click());
      expect(onToolViewModeChange).toHaveBeenCalledWith("detailed");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });

  it("picks the terminal renderer on the general page", async () => {
    window.localStorage.setItem("peacock.terminalRenderer", "xterm");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(SettingsDialog, props)));
      const trigger = host.querySelector<HTMLButtonElement>('.dropdown-trigger[aria-label="터미널 렌더러 엔진"]');
      expect(trigger?.textContent).toContain("xterm.js");
      await act(async () => trigger!.click());
      const ghostty = [...host.querySelectorAll<HTMLButtonElement>('.dropdown-menu [role="option"]')].find((option) =>
        option.textContent?.includes("libghostty WASM"),
      );
      await act(async () => ghostty!.click());
      expect(window.localStorage.getItem("peacock.terminalRenderer")).toBe("ghostty-wasm");
      expect(host.querySelector('.dropdown-trigger[aria-label="터미널 렌더러 엔진"]')?.textContent).toContain("libghostty WASM");
      expect(host.querySelectorAll('.dropdown-trigger[aria-label="터미널 렌더러 엔진"]')).toHaveLength(1);
    } finally {
      act(() => root.unmount());
      host.remove();
      window.localStorage.removeItem("peacock.terminalRenderer");
    }
  });
});

describe("settings devices page", () => {
  const props = {
    connection: { state: "connected", backend: "gjc", label: "GJC", detail: "", workspace: "/tmp" },
    thoughtsExpanded: false,
    onToggleThoughtsExpanded: () => undefined,
    onClose: () => undefined,
    onSaved: () => undefined,
    updateStatus: null,
    updateBusy: null,
    updateError: "",
    onCheckUpdate: () => undefined,
    onInstallUpdate: () => undefined,
  } as const;

  it("lists one 기기 연결 page where 원격·폰 and 원격 머신 · 메시 were", () => {
    vi.stubGlobal("window", { agentControlDesktop: undefined });
    const markup = renderToStaticMarkup(createElement(SettingsDialog, props));
    const nav = /<nav aria-label="설정">[\s\S]*?<\/nav>/u.exec(markup)?.[0] ?? "";
    expect(nav.match(/기기 연결/gu)).toHaveLength(1);
    expect(nav).not.toContain("원격·폰");
    expect(nav).not.toContain("원격 머신");
    expect(nav).not.toContain("메시");
  });

  it("opens 기기 연결 from the approval page's phone link", async () => {
    const bridge = window as unknown as { agentControlDesktop?: unknown };
    bridge.agentControlDesktop = {
      settings: { getPreferences: async () => loaded, listCommandRules: async () => [], removeCommandRule: async () => [] },
    };
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(SettingsDialog, { ...props, initialTab: "approvals" })));
      const link = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes("기기 연결 설정"));
      expect(link).toBeDefined();
      await act(async () => link!.click());
      expect(host.querySelector(".settings-content > header h2")?.textContent).toBe("기기 연결");
      expect(host.querySelector(".settings-content > header p")?.textContent).toBe("휴대폰과 다른 컴퓨터를 이 Mac에 연결합니다");
      expect(host.querySelector('.settings-dialog > nav button[aria-current="page"]')?.textContent).toContain("기기 연결");
    } finally {
      act(() => root.unmount());
      host.remove();
      delete bridge.agentControlDesktop;
    }
  });
});
