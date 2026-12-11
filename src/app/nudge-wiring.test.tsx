/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Automation, AutomationRun } from "../../shared/automation-ipc";
import type { TranscriptItem } from "../backend/types";
import {
  forgetNudgeState,
  getNudgeSnapshot,
  noteNudgeActiveDay,
  noteNudgeWin,
} from "./nudge-store";
import { STAR_ON_GITHUB } from "./nudge-rules";
import { AutomationPanel } from "./panels";
import { TranscriptItemView } from "./transcript";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 86_400_000;
const START = Date.parse("2026-12-01T12:00:00Z");
const noop = () => undefined;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  window.localStorage.clear();
  forgetNudgeState();
  // Three days of use already: only the moment decides.
  for (let day = 0; day < 3; day += 1) noteNudgeActiveDay(START + day * DAY);
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  window.localStorage.clear();
  forgetNudgeState();
  vi.unstubAllGlobals();
  delete (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop;
});

async function mount(node: ReturnType<typeof createElement>): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(node);
  });
  return host;
}

function message(role: "assistant" | "user"): TranscriptItem {
  return {
    id: "m",
    sessionId: "s",
    kind: "message",
    role,
    content: "답변 본문",
    createdAt: "now",
  };
}

describe("copying a message", () => {
  beforeEach(() => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: async () => undefined } });
  });

  const view = (role: "assistant" | "user") =>
    createElement(TranscriptItemView, {
      item: message(role),
      onResolveTool: noop,
      onReadArtifact: noop,
    } as never);

  it("is a win when it is the assistant's answer", async () => {
    await mount(view("assistant"));
    await act(async () => host!.querySelector<HTMLButtonElement>(".message-copy")!.click());
    expect(getNudgeSnapshot().armed).toBe(STAR_ON_GITHUB);
  });

  it("is not when it is the person's own message", async () => {
    await mount(view("user"));
    await act(async () => host!.querySelector<HTMLButtonElement>(".message-copy")!.click());
    expect(getNudgeSnapshot().armed).toBeNull();
  });
});

describe("running an automation by hand", () => {
  const automation: Automation = {
    id: "auto-1",
    name: "야간 점검",
    prompt: "check",
    workspace: "/work/beta",
    schedule: { kind: "daily", time: "09:00" },
    enabled: true,
    worktree: true,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    nextRunAt: null,
  };

  function runResult(status: AutomationRun["status"]): AutomationRun {
    return {
      id: "run-1",
      automationId: "auto-1",
      status,
      startedAt: "2026-12-10T00:00:00Z",
      finishedAt: "2026-12-10T00:01:00Z",
      exitCode: status === "completed" ? 0 : 1,
      output: "",
      error: "",
    };
  }

  async function runNow(status: AutomationRun["status"]): Promise<void> {
    const bridge = {
      list: async () => [automation],
      listRuns: async () => [],
      create: vi.fn(),
      updateEnabled: vi.fn(),
      delete: vi.fn(),
      runNow: vi.fn(async () => runResult(status)),
    };
    (window as unknown as { agentControlDesktop?: unknown }).agentControlDesktop = {
      automations: bridge,
    };
    await mount(
      createElement(AutomationPanel, { defaultWorkspace: "/work/beta", defaultModel: "codex-medium" }),
    );
    const button = [...host!.querySelectorAll<HTMLButtonElement>("button")].find((node) =>
      node.textContent?.includes("지금 실행"),
    );
    await act(async () => button!.click());
    expect(bridge.runNow).toHaveBeenCalledWith("auto-1");
  }

  it("is a win when the run completes", async () => {
    await runNow("completed");
    expect(getNudgeSnapshot().armed).toBe(STAR_ON_GITHUB);
  });

  it("is an error, taking a nudge back, when the run fails", async () => {
    noteNudgeWin("result_copied", START + 3 * DAY);
    expect(getNudgeSnapshot().armed).toBe(STAR_ON_GITHUB);

    await runNow("failed");

    expect(getNudgeSnapshot().armed).toBeNull();
  });
});
