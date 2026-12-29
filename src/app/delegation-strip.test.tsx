/**
 * @vitest-environment happy-dom
 */
import { act, createElement, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DelegationBoard } from "../../shared/agent-contract";
import type { DelegationRecord } from "../../shared/delegation";
import type { AgentSession } from "../backend/types";
import { setLanguageMode } from "../i18n";
import { DelegationStrip } from "./delegation-strip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
  vi.useRealTimers();
});

const NOW = 10_000_000;

const record = (overrides: Partial<DelegationRecord> & { id: string }): DelegationRecord => ({
  requestId: overrides.id,
  conductorSessionId: "conductor",
  agent: "codex",
  access: "read",
  title: overrides.id,
  state: "running",
  createdAt: NOW - 65_000,
  updatedAt: NOW - 65_000,
  activityAt: NOW - 65_000,
  seq: 1,
  reportedSeq: 0,
  ...overrides,
});

const session = (overrides: Partial<AgentSession> & { id: string }): AgentSession => ({
  title: overrides.id,
  subtitle: "alpha",
  workspace: "/work/alpha",
  runtime: "herdr",
  agentKind: "codex",
  status: "running",
  updatedAt: "now",
  pinned: false,
  unread: false,
  accent: "#ff8a34",
  ownership: "gajae",
  attachment: "attached",
  ...overrides,
});

function fakeBoard(initial: DelegationRecord[], extra: Partial<DelegationBoard> = {}) {
  let records = initial;
  const listeners = new Set<(next: DelegationRecord[]) => void>();
  const board: DelegationBoard = {
    list: () => records,
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    autoWake: () => true,
    setAutoWake: async () => undefined,
    ...extra,
  };
  const push = (next: DelegationRecord[]) =>
    act(async () => {
      records = next;
      for (const listener of listeners) listener(records);
    });
  return { board, push, listeners };
}

type Props = Parameters<typeof DelegationStrip>[0];

async function mount(
  records: DelegationRecord[],
  overrides: Partial<Props> = {},
  extra: Partial<DelegationBoard> = {},
) {
  const fake = fakeBoard(records, extra);
  const onOpenSession = vi.fn();
  const onError = vi.fn();
  const commits = { count: 0 };
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root!.render(
      createElement(
        Profiler,
        { id: "strip", onRender: () => void (commits.count += 1) },
        createElement(DelegationStrip, {
          board: fake.board,
          conductorSessionId: "conductor",
          sessions: [session({ id: "worker" })],
          onOpenSession,
          onError,
          ...overrides,
        }),
      ),
    ),
  );
  return { ...fake, container, onOpenSession, onError, commits };
}

const head = (node: HTMLElement) => node.querySelector<HTMLButtonElement>(".delegation-strip-head")!;
const click = (element: Element) => act(async () => (element as HTMLElement).click());
const expand = (node: HTMLElement) => click(head(node));
const titles = (node: HTMLElement) =>
  [...node.querySelectorAll(".delegation-strip-title")].map((title) => title.textContent);
const states = (node: HTMLElement) =>
  [...node.querySelectorAll(".delegation-strip-state")].map((state) => state.textContent);
const detail = (node: HTMLElement) => node.querySelector(".delegation-strip-detail")?.textContent ?? null;
const stopButton = (node: HTMLElement) => node.querySelector<HTMLButtonElement>(".delegation-strip-stop");

describe("DelegationStrip visibility", () => {
  it.each([
    ["no records", []],
    ["another conductor's worker", [record({ id: "a", conductorSessionId: "other" })]],
    ["a received result", [record({ id: "a", state: "completed", seq: 2, reportedSeq: 2 })]],
    ["only a result that is not received yet", [record({ id: "a", state: "completed", seq: 2 })]],
    ["a received failure", [record({ id: "a", state: "failed", seq: 2, reportedSeq: 2 })]],
    ["a cancelled worker", [record({ id: "a", state: "cancelled", seq: 2 })]],
  ])("shows nothing for %s", async (_name, records) => {
    const view = await mount(records as DelegationRecord[]);
    expect(view.container.innerHTML).toBe("");
  });

  it.each(["starting", "submitted", "running", "needs_user", "cancelling"] as const)(
    "shows an unfinished worker that is %s",
    async (state) => {
      const view = await mount([record({ id: "a", state })]);
      expect(head(view.container)).not.toBeNull();
    },
  );

  it.each(["failed", "unknown"] as const)("stays for a %s worker until the conductor receives it", async (state) => {
    const failed = record({ id: "a", state, seq: 2 });
    const view = await mount([failed]);
    expect(head(view.container)).not.toBeNull();
    await view.push([{ ...failed, reportedSeq: 2 }]);
    expect(view.container.innerHTML).toBe("");
  });

  it("unsubscribes from the board when it goes away", async () => {
    const view = await mount([record({ id: "a" })]);
    expect(view.listeners.size).toBe(1);
    act(() => root!.unmount());
    root = undefined;
    expect(view.listeners.size).toBe(0);
  });
});

describe("DelegationStrip collapsed line", () => {
  it("counts the workers, leaves zero groups out, and adds the first waiting reason", async () => {
    const view = await mount([
      record({ id: "a" }),
      record({ id: "b", state: "needs_user", attention: "rm 승인", createdAt: NOW - 1_000 }),
      record({ id: "c", state: "submitted" }),
      record({ id: "d", state: "needs_user", attention: "다음 승인", createdAt: NOW - 500 }),
    ]);
    expect(view.container.querySelector(".subagent-strip-summary")!.textContent).toBe("워커 4 · 확인 필요 2 · 실행 중 2");
    expect(view.container.querySelector(".delegation-strip-attention")!.textContent).toContain("rm 승인");
    expect(head(view.container).getAttribute("aria-expanded")).toBe("false");
    expect(view.container.querySelector("li")).toBeNull();
  });

  it("writes failures, unconfirmed and finished workers in that order", async () => {
    const view = await mount([
      record({ id: "a", state: "completed", seq: 2 }),
      record({ id: "b", state: "unknown", seq: 2 }),
      record({ id: "c", state: "failed", seq: 2 }),
      record({ id: "d" }),
    ]);
    expect(view.container.querySelector(".subagent-strip-summary")!.textContent).toBe(
      "워커 4 · 실패 1 · 확정 불가 1 · 실행 중 1 · 완료 1",
    );
    expect(view.container.querySelector(".delegation-strip-attention")).toBeNull();
  });

  it("counts a worker the user stopped apart from the running ones and goes away with only those", async () => {
    const stopped = record({ id: "stopped", state: "cancelled", userCancelled: true });
    const { push } = await mount([stopped, record({ id: "busy" })]);
    expect(document.querySelector(".subagent-strip-summary")?.textContent).toBe("워커 2 · 실행 중 1 · 중단됨 1");
    await push([stopped]);
    expect(document.querySelector(".delegation-strip")).toBeNull();
  });

  it("keeps the expand button tied to the list it opens", async () => {
    const view = await mount([record({ id: "a" })]);
    await expand(view.container);
    expect(head(view.container).getAttribute("aria-expanded")).toBe("true");
    const list = view.container.querySelector("ul")!;
    expect(head(view.container).getAttribute("aria-controls")).toBe(list.id);
    await expand(view.container);
    expect(view.container.querySelector("ul")).toBeNull();
  });

  it("comes back closed after everything was received", async () => {
    const worker = record({ id: "a" });
    const view = await mount([worker]);
    await expand(view.container);
    await view.push([{ ...worker, state: "completed", seq: 2, reportedSeq: 2 }]);
    expect(view.container.innerHTML).toBe("");
    await view.push([record({ id: "b" })]);
    expect(head(view.container).getAttribute("aria-expanded")).toBe("false");
  });

  it("leaves Escape to the stop-run shortcut", async () => {
    const view = await mount([record({ id: "a" })]);
    await expand(view.container);
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => void head(view.container).dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    expect(head(view.container).getAttribute("aria-expanded")).toBe("true");
  });
});

describe("DelegationStrip rows", () => {
  it("lists each worker with its title, agent, state and time, waiting ones first", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const view = await mount([
      record({ id: "done", state: "completed", seq: 2, settledAt: NOW - 5_000 }),
      record({ id: "run" }),
      record({ id: "bad", state: "failed", seq: 2, settledAt: NOW - 60_000 }),
      record({ id: "wait", state: "needs_user", agent: "claude" }),
    ]);
    await expand(view.container);
    expect(titles(view.container)).toEqual(["wait", "bad", "run", "done"]);
    expect(states(view.container)).toEqual(["확인 필요", "실패", "실행 중", "완료"]);
    expect([...view.container.querySelectorAll(".delegation-strip-agent")].map((agent) => agent.textContent)).toEqual([
      "Claude Code",
      "Codex",
      "Codex",
      "Codex",
    ]);
    expect([...view.container.querySelectorAll(".delegation-strip-time")].map((time) => time.textContent)).toEqual([
      "1m 5s",
      "5s",
      "1m 5s",
      "1m 0s",
    ]);
  });

  it.each([
    ["starting", "전달 중"],
    ["submitted", "전달 중"],
    ["cancelling", "중단 중"],
  ] as const)("writes %s as %s", async (state, label) => {
    const view = await mount([record({ id: "a", state })]);
    await expand(view.container);
    expect(states(view.container)).toEqual([label]);
  });

  it("counts time only while the list is open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const view = await mount([record({ id: "a" })]);
    expect(vi.getTimerCount()).toBe(0);
    await expand(view.container);
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_000)));
    expect(view.container.querySelector(".delegation-strip-time")!.textContent).toBe("1m 7s");
    await expand(view.container);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows the reason a worker waits on the second line", async () => {
    const view = await mount([record({ id: "a", state: "needs_user", attention: "rm 승인" })]);
    await expand(view.container);
    expect(detail(view.container)).toBe("rm 승인");
  });

  it.each([
    ["limit_exceeded", "사용량 한도를 넘어 멈췄습니다"],
    ["turn_failed", "작업 중 오류가 났습니다"],
    ["turn_failed: boom", "작업 중 오류가 났습니다: boom"],
    ["process_exited(1)", "워커 프로세스가 종료됐습니다 (코드 1)"],
    ["process_exited(?)", "워커 프로세스가 종료됐습니다"],
    ["process_killed", "워커 프로세스가 강제로 종료됐습니다"],
    ["session_deleted", "워커 세션이 삭제됐습니다"],
    ["no_answer", "답 없이 끝났습니다"],
    ["delivery_failed: broken pipe", "작업을 전달하지 못했습니다: broken pipe"],
    ["start_failed: spawn", "워커를 시작하지 못했습니다: spawn"],
    ["limit_exceeded. 워커 세션의 중단을 확인하지 못했습니다", "사용량 한도를 넘어 멈췄습니다. 워커 세션의 중단을 확인하지 못했습니다"],
    ["앱이 다시 시작되어 이 위임의 결과를 확인하지 못했습니다", "앱이 다시 시작되어 이 위임의 결과를 확인하지 못했습니다"],
    ["some_new_code", "some_new_code"],
  ])("puts the reason %s into words", async (reason, words) => {
    const view = await mount([record({ id: "a", state: "failed", seq: 2, reason })]);
    await expand(view.container);
    expect(detail(view.container)).toBe(words);
  });

  it("shows only the state when a record from another device has no reason", async () => {
    const view = await mount([record({ id: "a", state: "unknown", seq: 2 })]);
    await expand(view.container);
    expect(states(view.container)).toEqual(["확정 불가"]);
    expect(detail(view.container)).toBeNull();
  });

  it("writes what a running worker's session says it is doing, and nothing when it says nothing", async () => {
    const view = await mount([record({ id: "a", sessionId: "worker" }), record({ id: "b", sessionId: "quiet" })], {
      sessions: [
        session({ id: "worker", liveStatus: { activity: "응답을 기다리는 중" } }),
        session({ id: "quiet" }),
      ],
    });
    await expand(view.container);
    expect([...view.container.querySelectorAll(".delegation-strip-detail")].map((line) => line.textContent)).toEqual([
      "응답을 기다리는 중",
    ]);
  });

  it("does not render again when only the activity time of a worker moves", async () => {
    const worker = record({ id: "a" });
    const view = await mount([worker]);
    const commits = view.commits.count;
    await view.push([{ ...worker, activityAt: NOW, updatedAt: NOW }]);
    await view.push([{ ...worker, activityAt: NOW + 1, updatedAt: NOW + 1 }, record({ id: "z", conductorSessionId: "other" })]);
    expect(view.commits.count).toBe(commits);
    await view.push([{ ...worker, state: "needs_user" }]);
    expect(view.commits.count).toBeGreaterThan(commits);
  });
});

describe("DelegationStrip actions", () => {
  it("opens a worker's session from its row", async () => {
    const view = await mount([record({ id: "a", sessionId: "worker" })]);
    await expand(view.container);
    await click(view.container.querySelector("button.delegation-strip-open")!);
    expect(view.onOpenSession).toHaveBeenCalledWith("worker");
  });

  it.each([
    ["has no session yet", {}],
    ["has a session that is gone", { sessionId: "gone" }],
  ])("is not a button when the worker %s", async (_name, overrides) => {
    const view = await mount([record({ id: "a", ...overrides })]);
    await expand(view.container);
    expect(view.container.querySelector("button.delegation-strip-open")).toBeNull();
    expect(view.container.querySelector(".delegation-strip-open")).not.toBeNull();
  });

  it.each(["starting", "submitted", "running", "needs_user"] as const)(
    "stops a %s worker at once and holds the button until it answers",
    async (state) => {
      let finish: () => void = () => undefined;
      const cancelWorker = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
      const view = await mount([record({ id: "dlg-1", title: "조사", state })], {}, { cancelWorker });
      await expand(view.container);
      const stop = stopButton(view.container)!;
      expect(stop.textContent).toBe("중단");
      expect(stop.getAttribute("aria-label")).toBe("조사 중단");
      await click(stop);
      expect(cancelWorker).toHaveBeenCalledWith("dlg-1");
      expect(stopButton(view.container)!.disabled).toBe(true);
      await click(stopButton(view.container)!);
      expect(cancelWorker).toHaveBeenCalledTimes(1);
      await act(async () => finish());
      expect(stopButton(view.container)!.disabled).toBe(false);
      expect(view.onError).not.toHaveBeenCalled();
    },
  );

  it("says why a worker could not be stopped and lets it be tried again", async () => {
    const cancelWorker = vi.fn(async () => {
      throw new Error("disk full");
    });
    const view = await mount([record({ id: "a" })], {}, { cancelWorker });
    await expand(view.container);
    await click(stopButton(view.container)!);
    expect(view.onError).toHaveBeenCalledWith("disk full");
    expect(stopButton(view.container)!.disabled).toBe(false);
  });

  it.each(["cancelling", "completed", "failed", "unknown"] as const)("has no stop button for a %s worker", async (state) => {
    const view = await mount(
      [record({ id: "a", state, seq: 2 }), record({ id: "b", state: "needs_user" })],
      {},
      { cancelWorker: async () => undefined },
    );
    await expand(view.container);
    expect(view.container.querySelectorAll(".delegation-strip-stop")).toHaveLength(1);
  });

  it("has no stop button when the board cannot stop workers", async () => {
    const view = await mount([record({ id: "a" })]);
    await expand(view.container);
    expect(stopButton(view.container)).toBeNull();
  });

  it("has no stop button on a view-only device", async () => {
    const view = await mount([record({ id: "a" })], { readOnly: true }, { cancelWorker: async () => undefined });
    await expand(view.container);
    expect(stopButton(view.container)).toBeNull();
  });
});

describe("DelegationStrip in English", () => {
  it("translates the line, the states and the reasons it knows", async () => {
    setLanguageMode("en");
    const { ensureEnglishDictionary } = await import("../i18n");
    await ensureEnglishDictionary();
    const view = await mount([
      record({ id: "a", state: "needs_user", attention: "워커가 승인이나 답을 기다립니다" }),
      record({ id: "b", state: "failed", seq: 2, reason: "limit_exceeded" }),
    ]);
    expect(view.container.querySelector(".subagent-strip-summary")!.textContent).toBe("Workers: 2 · 1 waiting for you · 1 failed");
    await expand(view.container);
    expect(states(view.container)).toEqual(["Needs review", "Failed"]);
    expect([...view.container.querySelectorAll(".delegation-strip-detail")].map((line) => line.textContent)).toEqual([
      "The worker is waiting for an approval or an answer",
      "Stopped after reaching the usage limit",
    ]);
  });
});
