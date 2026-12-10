/**
 * @vitest-environment happy-dom
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type {
  Automation,
  AutomationDesktopBridge,
  AutomationRun,
} from "../../shared/automation-ipc";
import { setLanguageMode } from "../i18n";
import { AutomationPanel } from "./panels";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

afterEach(() => {
  setLanguageMode("ko");
  delete (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop;
  document.body.innerHTML = "";
});

function automation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: "auto-1",
    name: "Nightly triage",
    prompt: "triage the inbox",
    workspace: "/work/beta",
    schedule: { kind: "daily", time: "09:00" },
    enabled: true,
    worktree: true,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    nextRunAt: "2026-10-30T09:00:00Z",
    ...overrides,
  };
}

function bridgeOf(
  automations: Automation[],
  runs: AutomationRun[] = [],
): AutomationDesktopBridge {
  return {
    list: vi.fn(async () => automations),
    create: vi.fn(async () => automations[0]!),
    updateEnabled: vi.fn(async () => automations[0]!),
    delete: vi.fn(async () => undefined),
    listRuns: vi.fn(async () => runs),
    runNow: vi.fn(async () => runs[0]!),
  };
}

async function mount(bridge: AutomationDesktopBridge) {
  (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop = {
    automations: bridge,
  };
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(AutomationPanel, {
        defaultWorkspace: "/work",
        defaultModel: "codex-medium",
      }),
    );
  });
  // The panel loads its lists in a microtask after the first render.
  await act(async () => undefined);
  return { host, unmount: () => act(() => root.unmount()) };
}

function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype =
    input instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("AutomationPanel step limit", () => {
  it("offers a step limit that defaults to 100 and says it is not supported", async () => {
    const { host, unmount } = await mount(bridgeOf([automation({ maxSteps: 30 })]));
    try {
      const field = host.querySelector<HTMLInputElement>('input[type="number"]');
      expect(field?.value).toBe("100");
      expect(host.querySelector(".automation-note")?.textContent).toContain("지원하지 않아");
      expect(host.querySelector(".automation-list")?.textContent).toContain("스텝 상한 30 · 상한 미지원");
    } finally {
      await unmount();
    }
  });

  it("shows the default for an automation saved before the limit existed", async () => {
    const { host, unmount } = await mount(bridgeOf([automation()]));
    try {
      expect(host.querySelector(".automation-list")?.textContent).toContain("스텝 상한 100 · 상한 미지원");
    } finally {
      await unmount();
    }
  });

  it("sends the chosen limit with the new automation", async () => {
    const bridge = bridgeOf([]);
    const { host, unmount } = await mount(bridge);
    try {
      await act(async () => {
        type(host.querySelector<HTMLInputElement>('input[placeholder="자동화 이름"]')!, "Daily");
        type(host.querySelector<HTMLTextAreaElement>("textarea")!, "do it");
        type(host.querySelector<HTMLInputElement>('input[type="number"]')!, "42");
      });
      await act(async () => {
        host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      });
      expect(bridge.create).toHaveBeenCalledWith(expect.objectContaining({ name: "Daily", maxSteps: 42 }));
    } finally {
      await unmount();
    }
  });
});

describe("AutomationPanel rows", () => {
  const rows = (host: HTMLElement) =>
    [...host.querySelectorAll(".automation-list article")].map((row) => ({
      name: row.querySelector("strong")?.textContent,
      fact: row.querySelector(".automation-fact")?.textContent,
      kind: [...row.classList].find((name) => name.startsWith("is-")),
    }));

  it("lists one fact per automation in running, warning, soonest, no start, off order", async () => {
    const list = [
      automation({ id: "off", name: "Off", enabled: false, nextRunAt: null }),
      automation({ id: "later", name: "Later", nextRunAt: "2030-01-02T09:00:00Z" }),
      automation({ id: "bad", name: "Bad" }),
      automation({ id: "soon", name: "Soon", nextRunAt: "2030-01-01T09:00:00Z" }),
      automation({ id: "live", name: "Live" }),
      automation({ id: "none", name: "None", nextRunAt: null }),
    ];
    const runs: AutomationRun[] = [
      { id: "r1", automationId: "live", status: "running", startedAt: new Date().toISOString(), finishedAt: null, exitCode: null, output: "", error: "" },
      { id: "r2", automationId: "bad", status: "failed", startedAt: "2026-10-29T10:00:00Z", finishedAt: "2026-10-29T10:01:00Z", exitCode: 1, output: "", error: "boom" },
    ];
    const { host, unmount } = await mount(bridgeOf(list, runs));
    try {
      const shown = rows(host);
      expect(shown.map((row) => row.name)).toEqual(["Live", "Bad", "Soon", "Later", "None", "Off"]);
      expect(shown.map((row) => row.kind)).toEqual(["is-running", "is-failed", "is-next", "is-next", "is-no-start", "is-off"]);
      expect(shown[0]!.fact).toBe("실행 중");
      expect(shown[1]!.fact).toBe("지난번 실행 실패");
      expect(shown[2]!.fact).toMatch(/^다음 실행 /u);
      expect(shown[4]!.fact).toBe("예약 없음");
      expect(shown[5]!.fact).toBe("꺼짐");
    } finally {
      await unmount();
    }
  });

  it("says why the app switched an automation off, and how to resume it", async () => {
    const tired = automation({ enabled: false, nextRunAt: null, disabledReason: "consecutive-failures", consecutiveFailures: 10 });
    const { host, unmount } = await mount(bridgeOf([tired]));
    try {
      expect(rows(host)[0]).toMatchObject({ fact: "10번 연속 실패해 껐습니다", kind: "is-disabled" });
      expect(host.querySelector(".automation-hint")?.textContent).toContain("다시 켜면 실패 횟수를 처음부터 셉니다");
    } finally {
      await unmount();
    }
  });
});
