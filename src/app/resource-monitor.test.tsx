/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../shared/agent-contract";
import {
  LONG_IDLE_MS,
  type ResourceSnapshot,
  type ResourcesDesktopBridge,
} from "../../shared/resource-usage";
import { setLanguageMode } from "../i18n";
import { ResourceMonitor } from "./resource-monitor";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = 100 * LONG_IDLE_MS;
const MB = 1024 * 1024;

function session(id: string, title: string, updatedAtMs: number, status: AgentSession["status"] = "idle"): AgentSession {
  return {
    id,
    title,
    subtitle: "",
    workspace: "/repo",
    runtime: "gjc",
    status,
    updatedAt: "",
    updatedAtMs,
    pinned: false,
    unread: false,
    accent: "#fff",
    ownership: "gajae",
    attachment: "attached",
  } as AgentSession;
}

function snapshot(overrides: Partial<ResourceSnapshot> = {}): ResourceSnapshot {
  return {
    takenAtMs: NOW,
    memoryMetric: "footprint",
    cpuSource: "ps",
    system: { totalBytes: 16 * 1024 * MB, pressure: "warning", availablePercent: 12 },
    app: {
      pid: 1,
      webkit: "attributed",
      memoryBytes: 600 * MB,
      cpuPercent: 3,
      processCount: 4,
      top: [{ pid: 1, name: "peacock-native", memoryBytes: 300 * MB, cpuPercent: 2, metric: "footprint" }],
    },
    terminalHost: {
      pid: 9,
      name: "peacock-native",
      memoryBytes: 20 * MB,
      cpuPercent: 0,
      processCount: 1,
      top: [],
    },
    terminalError: null,
    sessions: [
      {
        kind: "omp",
        id: "n-small",
        pid: 10,
        state: "running",
        memoryBytes: 200 * MB,
        cpuPercent: 1,
        processCount: 1,
        top: [{ pid: 10, name: "omp", memoryBytes: 200 * MB, cpuPercent: 1, metric: "footprint" }],
      },
      {
        kind: "terminal",
        id: "terminal-big",
        pid: 20,
        state: "running",
        memoryBytes: 2.5 * 1024 * MB,
        cpuPercent: 45,
        processCount: 3,
        top: [
          { pid: 22, name: "java", memoryBytes: 2 * 1024 * MB, cpuPercent: 40, metric: "footprint" },
          { pid: 20, name: "zsh", memoryBytes: 10 * MB, cpuPercent: 0, metric: "footprint" },
        ],
      },
      { kind: "terminal", id: "terminal-unknown", pid: null, state: "unknown-pid", memoryBytes: 0, cpuPercent: 0, processCount: 0, top: [] },
      { kind: "omp", id: "n-gone", pid: 30, state: "exited", memoryBytes: 0, cpuPercent: 0, processCount: 0, top: [] },
    ],
    others: [{ pid: 40, name: "agy", memoryBytes: 90 * MB, cpuPercent: 0, processCount: 1, top: [] }],
    ...overrides,
  };
}

const sessions = [
  session("n-small", "README 다듬기", NOW - 5 * 60_000, "running"),
  session("terminal-big", "빌드 터미널", NOW - 3 * LONG_IDLE_MS),
];

function fakeBridge(result: () => Promise<ResourceSnapshot> = async () => snapshot()) {
  return {
    snapshot: vi.fn(result),
    stopSession: vi.fn(async () => true),
  } satisfies ResourcesDesktopBridge;
}

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  setLanguageMode("ko");
});

async function mount(bridge: ResourcesDesktopBridge | undefined, inline = false): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(ResourceMonitor, { bridge, sessions, pollMs: 3_000, inline }));
  });
  return host;
}

async function settle(): Promise<void> {
  await act(async () => {
    for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
  });
}

async function click(element: Element | null | undefined): Promise<void> {
  if (!(element instanceof HTMLElement)) throw new Error("nothing to click");
  await act(async () => element.click());
  await settle();
}

const toggle = (node: HTMLElement) => node.querySelector(".resource-monitor__toggle");
const rows = (node: HTMLElement) =>
  [...node.querySelectorAll(".resource-monitor__session")].map((row) => row.textContent ?? "");
const stopButton = (node: HTMLElement, title: string) =>
  [...node.querySelectorAll(".resource-monitor__session")]
    .find((row) => row.textContent?.includes(title))
    ?.querySelector(".resource-monitor__stop");

describe("ResourceMonitor", () => {
  it("stays out of an app that has no resource bridge", async () => {
    const node = await mount(undefined);
    expect(node.innerHTML).toBe("");
  });

  it("reads nothing until the panel opens, then lists the heaviest sessions first", async () => {
    const bridge = fakeBridge();
    const node = await mount(bridge);
    expect(bridge.snapshot).not.toHaveBeenCalled();
    await click(toggle(node));
    expect(bridge.snapshot).toHaveBeenCalledTimes(1);
    const listed = rows(node);
    expect(listed[0]).toContain("Peacock 앱");
    expect(listed[0]).toContain("600 MB");
    expect(listed[0]).toContain("WebKit 도우미 프로세스 포함");
    expect(listed[1]).toContain("빌드 터미널");
    expect(listed[1]).toContain("2.5 GB");
    expect(listed[1]).toContain("가장 무거운 자식: java 2.0 GB");
    expect(listed[1]).toContain("오래 쉬는 중");
    expect(listed[1]).toContain("마지막 활동 6시간 전");
    expect(listed[2]).toContain("README 다듬기");
    expect(listed[2]).toContain("마지막 활동 방금");
    expect(listed[2]).not.toContain("오래 쉬는 중");
    expect(node.textContent).toContain("프로세스 번호를 받지 못해 사용량을 셀 수 없습니다");
    expect(node.textContent).toContain("프로세스가 이미 끝났습니다");
    expect(stopButton(node, "n-gone")).toBeNull();
    expect(node.textContent).toContain("터미널 호스트");
    expect(node.textContent).toContain("agy");
    expect(node.querySelector(".resource-monitor__warning")?.textContent).toContain("시스템 메모리가 부족합니다");
    expect(toggle(node)?.classList.contains("is-strained")).toBe(true);
    expect(node.textContent).toContain("physical footprint");
  });

  it("reads right away without a toggle when shown inline in settings", async () => {
    const bridge = fakeBridge();
    const node = await mount(bridge, true);
    await settle();
    expect(toggle(node)).toBeNull();
    expect(bridge.snapshot).toHaveBeenCalledTimes(1);
    expect(node.querySelector(".resource-monitor__panel.is-inline")?.getAttribute("role")).toBeNull();
    expect(rows(node)[0]).toContain("Peacock 앱");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(node.querySelector(".resource-monitor__panel")).not.toBeNull();
  });

  it("pauses reads while hidden and reads again when visible", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const bridge = fakeBridge();
    const node = await mount(bridge, true);
    await settle();
    expect(bridge.snapshot).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await settle();
    expect(bridge.snapshot).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(true);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => vi.advanceTimersByTime(30_000));
    await settle();
    expect(bridge.snapshot).toHaveBeenCalledTimes(1);
    hidden.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await settle();
    expect(bridge.snapshot).toHaveBeenCalledTimes(2);
    hidden.mockRestore();
    expect(node).toBeDefined();
  });

  it("refreshes while open and stops reading once closed", async () => {
    const bridge = fakeBridge();
    const node = await mount(bridge);
    await click(toggle(node));
    await act(async () => vi.advanceTimersByTime(3_000));
    await settle();
    expect(bridge.snapshot).toHaveBeenCalledTimes(2);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(node.querySelector(".resource-monitor__panel")).toBeNull();
    await act(async () => vi.advanceTimersByTime(30_000));
    await settle();
    expect(bridge.snapshot).toHaveBeenCalledTimes(2);
    await click(toggle(node));
    expect(bridge.snapshot).toHaveBeenCalledTimes(3);
    await click(node.querySelector(".resource-monitor__header button"));
    await act(async () => vi.advanceTimersByTime(30_000));
    await settle();
    expect(bridge.snapshot).toHaveBeenCalledTimes(3);
  });

  it("asks before ending the chosen session and reads again once it ends", async () => {
    const bridge = fakeBridge();
    const node = await mount(bridge);
    await click(toggle(node));
    await click(stopButton(node, "빌드 터미널"));
    expect(bridge.stopSession).toHaveBeenCalledTimes(1);
    expect(bridge.stopSession).toHaveBeenCalledWith(
      { kind: "terminal", id: "terminal-big" },
      {
        message: "‘빌드 터미널’ 세션의 프로세스를 끝낼까요?",
        detail: expect.stringContaining("터미널과 그 안에서 실행 중인 모든 프로그램이 끝납니다"),
      },
    );
    expect(bridge.snapshot).toHaveBeenCalledTimes(2);
  });

  it("leaves everything as it was when the person declines", async () => {
    const bridge = fakeBridge();
    bridge.stopSession.mockResolvedValueOnce(false);
    const node = await mount(bridge);
    await click(toggle(node));
    await click(stopButton(node, "README 다듬기"));
    expect(bridge.stopSession).toHaveBeenCalledWith(
      { kind: "omp", id: "n-small" },
      expect.objectContaining({ message: "‘README 다듬기’ 세션의 프로세스를 끝낼까요?" }),
    );
    expect(bridge.snapshot).toHaveBeenCalledTimes(1);
    expect(node.querySelector('[role="alert"].resource-monitor__error')).toBeNull();
  });

  it("says why a stop or a reading failed", async () => {
    const bridge = fakeBridge();
    bridge.stopSession.mockRejectedValueOnce(new Error("unknown session: n-small"));
    const node = await mount(bridge);
    await click(toggle(node));
    await click(stopButton(node, "README 다듬기"));
    expect(node.textContent).toContain("종료하지 못했습니다: unknown session: n-small");

    bridge.snapshot.mockRejectedValueOnce(new Error("ps failed: denied"));
    await act(async () => vi.advanceTimersByTime(3_000));
    await settle();
    expect(node.textContent).toContain("사용량을 읽지 못했습니다: ps failed: denied");
    await act(async () => vi.advanceTimersByTime(3_000));
    await settle();
    expect(node.textContent).not.toContain("사용량을 읽지 못했습니다");
  });

  it("shows a terminal listing failure and an unreadable pressure in English", async () => {
    setLanguageMode("en");
    const bridge = fakeBridge(async () =>
      snapshot({
        system: { totalBytes: null, pressure: null, availablePercent: null },
        terminalError: "terminal host unavailable",
        memoryMetric: "rss",
      }),
    );
    const node = await mount(bridge);
    await click(toggle(node));
    expect(node.textContent).toContain("Memory pressure is not available");
    expect(node.textContent).toContain("Could not read the terminal sessions: terminal host unavailable");
    expect(node.textContent).toContain("resident set size");
    expect(node.querySelector(".resource-monitor__warning")).toBeNull();
  });
});
