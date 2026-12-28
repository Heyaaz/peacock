/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DelegationBoard, GjcDesktopBridge } from "../../shared/agent-contract";
import type { DelegationRecord } from "../../shared/delegation";
import { GjcAgentBackend } from "../backend/gjc-agent-backend";
import { routeTerminalAgents } from "../native/terminal-agent-router";
import { AutoWakeMenuItem } from "./auto-wake-switch";
import { delegationBoardOf, useDelegations, type SidebarDelegations } from "./use-delegations";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

function record(overrides: Partial<DelegationRecord> & { id: string }): DelegationRecord {
  return {
    requestId: overrides.id,
    conductorSessionId: "conductor",
    agent: "claude",
    access: "read",
    title: "task",
    state: "running",
    createdAt: 1,
    updatedAt: 1,
    activityAt: 1,
    seq: 1,
    reportedSeq: 0,
    ...overrides,
  };
}

function fakeBoard(initial: DelegationRecord[]) {
  let records = initial;
  const wakeOff = new Set<string>();
  const listeners = new Set<(next: DelegationRecord[]) => void>();
  const push = (next: DelegationRecord[]) => {
    records = next;
    for (const listener of listeners) listener(next);
  };
  const wake = (id: string, enabled: boolean) => {
    if (enabled) wakeOff.delete(id);
    else wakeOff.add(id);
    push(records);
  };
  const setAutoWake = vi.fn(async (id: string, enabled: boolean) => wake(id, enabled));
  const board: DelegationBoard = {
    list: () => records,
    onChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    autoWake: (id) => !wakeOff.has(id),
    setAutoWake,
  };
  return { board, push, wake, setAutoWake, listeners };
}

async function openSwitch(board: DelegationBoard) {
  function Probe() {
    const delegations = useDelegations(board, () => undefined);
    return delegations ? createElement(AutoWakeMenuItem, { sessionId: "conductor", delegations }) : null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(Probe)));
  return () => container.querySelector<HTMLInputElement>('input[role="switch"]')!;
}

function heldSave(fake: ReturnType<typeof fakeBoard>) {
  let release: () => void = () => undefined;
  fake.setAutoWake.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  return () => release();
}

async function mount(board: DelegationBoard | undefined, onError = vi.fn()) {
  const seen: (SidebarDelegations | undefined)[] = [];
  function Probe() {
    const current = useDelegations(board, onError);
    useEffect(() => {
      seen.push(current);
    });
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(Probe)));
  return { seen, latest: () => seen.at(-1), onError };
}

describe("delegationBoardOf", () => {
  it("reads the desktop host bridge's board through the backend, and nothing when it did not start", () => {
    const bridge = { onEvent: () => () => undefined } as { onEvent: () => () => void; delegations?: DelegationBoard };
    const agents = { onEvent: () => () => undefined };
    const gjc = routeTerminalAgents(bridge as never, agents as never) as unknown as GjcDesktopBridge;
    const backend = new GjcAgentBackend(gjc);
    expect(delegationBoardOf(backend)).toBeUndefined();
    const { board } = fakeBoard([]);
    bridge.delegations = board;
    expect(delegationBoardOf(backend)).toBe(gjc.delegations);
    expect(delegationBoardOf(backend)).toBe(board);
  });
});

describe("useDelegations", () => {
  it("offers nothing where there is no board", async () => {
    const { latest } = await mount(undefined);
    expect(latest()).toBeUndefined();
  });

  it("names each worker's conductor and counts the results not yet received", async () => {
    const { board } = fakeBoard([
      record({ id: "dlg-1", sessionId: "worker-1", state: "completed" }),
      record({ id: "dlg-2", sessionId: "worker-2", state: "failed" }),
      record({ id: "dlg-3", sessionId: "worker-3", state: "completed", reportedSeq: 1 }),
      record({ id: "dlg-4", state: "starting" }),
      record({ id: "dlg-5", sessionId: "worker-5", state: "cancelled" }),
    ]);
    const { latest } = await mount(board);
    expect([...latest()!.conductorOf]).toEqual([
      ["worker-1", "conductor"],
      ["worker-2", "conductor"],
      ["worker-3", "conductor"],
      ["worker-5", "conductor"],
    ]);
    expect(latest()!.unreceived.get("conductor")).toBe(2);
    expect(latest()!.conductors.has("conductor")).toBe(true);
  });

  it("follows the board and keeps the same value while nothing it shows has changed", async () => {
    const fake = fakeBoard([record({ id: "dlg-1", sessionId: "worker-1" })]);
    const { latest } = await mount(fake.board);
    const first = latest()!;
    await act(async () => fake.push([record({ id: "dlg-1", sessionId: "worker-1", activityAt: 99 })]));
    expect(latest()).toBe(first);
    await act(async () => fake.push([record({ id: "dlg-1", sessionId: "worker-1", state: "completed", seq: 2 })]));
    expect(latest()!.unreceived.get("conductor")).toBe(1);
    act(() => root!.unmount());
    root = undefined;
    expect(fake.listeners.size).toBe(0);
  });

  it("reports a switch that could not be saved and lets the caller know", async () => {
    const fake = fakeBoard([]);
    fake.setAutoWake.mockRejectedValueOnce(new Error("disk full"));
    const onError = vi.fn();
    const { latest } = await mount(fake.board, onError);
    await expect(latest()!.setAutoWake!("conductor", false)).rejects.toThrow("disk full");
    expect(onError).toHaveBeenCalledWith("disk full");
  });
});

describe("finished workers", () => {
  const done = (id: string, overrides: Partial<DelegationRecord> = {}) =>
    record({ id, sessionId: id, state: "completed", reportedSeq: 1, ...overrides });

  it("tells which workers are at rest and how many each conductor can clean up", async () => {
    const { board } = fakeBoard([
      done("read"),
      done("unchanged", { access: "write", changedFiles: [] }),
      done("gone", { access: "write", changedFiles: ["a"], ...{ worktreeGone: true } }),
      done("unmerged", { access: "write", changedFiles: ["a"] }),
      done("unknown-changes", { access: "write" }),
      done("unread", { reportedSeq: 0 }),
      done("touched", { userIntervened: true }),
      done("unsure", { state: "cancelled", unconfirmed: true }),
      done("failed", { state: "failed" }),
      done("deleted", { ...{ sessionGone: true } }),
    ]);
    const { latest } = await mount(board);
    expect([...latest()!.restingWorkers!]).toEqual(["read", "unchanged", "gone", "deleted"]);
    expect(latest()!.cleanableByConductor!.get("conductor")).toBe(6);
  });

  it("replaces only what changed", async () => {
    const running = record({ id: "busy", sessionId: "busy" });
    const fake = fakeBoard([done("read"), running]);
    const { latest } = await mount(fake.board);
    const first = latest()!;
    await act(async () => fake.push([done("read"), { ...running, state: "unknown", seq: 2 }]));
    const next = latest()!;
    expect(next.unreceived).not.toBe(first.unreceived);
    expect(next.conductorOf).toBe(first.conductorOf);
    expect(next.conductors).toBe(first.conductors);
    expect(next.restingWorkers).toBe(first.restingWorkers);
    expect(next.cleanableByConductor).toBe(first.cleanableByConductor);
  });
});

describe("the automatic continuation switch", () => {
  it("follows a change made on another device while it is open", async () => {
    const fake = fakeBoard([]);
    const input = await openSwitch(fake.board);
    expect(input().checked).toBe(true);
    await act(async () => fake.wake("conductor", false));
    expect(input().checked).toBe(false);
    await act(async () => fake.wake("conductor", true));
    expect(input().checked).toBe(true);
  });

  it("keeps the new choice while it is being saved, whatever arrives in between", async () => {
    const fake = fakeBoard([]);
    const finish = heldSave(fake);
    const input = await openSwitch(fake.board);
    await act(async () => input().click());
    await act(async () => fake.push([]));
    expect(input().checked).toBe(false);
    expect(input().disabled).toBe(true);
    await act(async () => {
      fake.wake("conductor", false);
      finish();
    });
    expect(input().checked).toBe(false);
    expect(input().disabled).toBe(false);
  });

  it("shows what the board holds once the save is over", async () => {
    const fake = fakeBoard([]);
    const finish = heldSave(fake);
    const input = await openSwitch(fake.board);
    await act(async () => input().click());
    await act(async () => fake.wake("conductor", true));
    expect(input().checked).toBe(false);
    await act(async () => finish());
    expect(input().checked).toBe(true);
  });
});
