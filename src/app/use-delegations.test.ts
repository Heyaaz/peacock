/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { DelegationBoard } from "../../shared/agent-contract";
import type { DelegationRecord } from "../../shared/delegation";
import { useDelegations, type SidebarDelegations } from "./use-delegations";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

const record = (overrides: Partial<DelegationRecord> & { id: string }): DelegationRecord => ({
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
});

async function mount(initial: DelegationRecord[]) {
  let listener: (records: DelegationRecord[]) => void = () => undefined;
  const board: DelegationBoard = {
    list: () => initial,
    onChanged: (next) => {
      listener = next;
      return () => undefined;
    },
    autoWake: () => true,
    setAutoWake: async () => undefined,
  };
  let latest: SidebarDelegations | undefined;
  function Probe() {
    const current = useDelegations(board, () => undefined);
    useEffect(() => {
      latest = current;
    });
    return null;
  }
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(Probe)));
  return {
    latest: () => latest!,
    push: (records: DelegationRecord[]) => act(async () => listener(records)),
  };
}

describe("useDelegations reference stability", () => {
  const worker = record({ id: "dlg-1", sessionId: "worker-1" });

  it("keeps the links and conductors when only the unreceived count changes", async () => {
    const view = await mount([worker]);
    const first = view.latest();
    await view.push([{ ...worker, state: "completed", seq: 2 }]);
    const next = view.latest();
    expect(next.unreceived.get("conductor")).toBe(1);
    expect(next.unreceived).not.toBe(first.unreceived);
    expect(next.conductorOf).toBe(first.conductorOf);
    expect(next.conductors).toBe(first.conductors);
    expect(next.needsUserByConductor).toBe(first.needsUserByConductor);
  });

  it("keeps the unreceived counts when only a link is added", async () => {
    const view = await mount([worker]);
    const first = view.latest();
    await view.push([worker, record({ id: "dlg-2", sessionId: "worker-2" })]);
    const next = view.latest();
    expect(next.conductorOf).not.toBe(first.conductorOf);
    expect(next.conductors).toBe(first.conductors);
    expect(next.unreceived).toBe(first.unreceived);
  });

  it("counts the workers waiting for the user per conductor without touching the links", async () => {
    const view = await mount([worker]);
    const first = view.latest();
    await view.push([{ ...worker, state: "needs_user" }]);
    expect(view.latest().needsUserByConductor?.get("conductor")).toBe(1);
    expect(view.latest().conductorOf).toBe(first.conductorOf);
  });
});
