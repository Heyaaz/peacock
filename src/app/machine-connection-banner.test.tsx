/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineConnectionStatus, MeshState, RemoteMachineSummary } from "../../shared/mesh-ipc";
import { setLanguageMode } from "../i18n";
import { MachineConnectionBanner } from "./machine-connection-banner";
import {
  MACHINE_NOTICE_DELAY_MS,
  MACHINE_STATUS_POLL_MS,
  MACHINE_STATUS_RETRY_POLL_MS,
  useMachineConnection,
  type MachineConnection,
} from "./use-machine-connection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  setLanguageMode("ko");
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function machine(status: MachineConnectionStatus, patch: Partial<RemoteMachineSummary> = {}): RemoteMachineSummary {
  return {
    id: "m-home",
    hostId: "host-home",
    name: "집 PC",
    fingerprint: "AAAA BBBB",
    relayUrl: "wss://relay.example",
    status,
    addedAt: "2026-12-01T00:00:00.000Z",
    ...patch,
  };
}

function meshState(machines: RemoteMachineSummary[]): MeshState {
  return { machines } as MeshState;
}

/** A mesh bridge whose machines the test changes; `connect` is what `connectMachine` answers. */
function fakeBridge(initial: RemoteMachineSummary[]) {
  const bridge = {
    machines: initial,
    getState: vi.fn(async () => meshState(bridge.machines)),
    connectMachine: vi.fn(async (_id: string) => meshState(bridge.machines)),
  };
  return bridge;
}

function Harness({
  bridge,
  watched,
  report,
}: {
  bridge: ReturnType<typeof fakeBridge> | undefined;
  watched: (string | undefined)[];
  report: (connection: MachineConnection) => void;
}) {
  const connection = useMachineConnection(bridge, watched);
  useEffect(() => {
    report(connection);
  });
  return connection.notice
    ? createElement(MachineConnectionBanner, {
        notice: connection.notice,
        onReconnect: () => void connection.reconnect(connection.notice!.machineId),
      })
    : null;
}

async function mount(
  bridge: ReturnType<typeof fakeBridge> | undefined,
  watched: (string | undefined)[],
): Promise<{ container: HTMLElement; out: { current?: MachineConnection }; rerender(next: (string | undefined)[]): Promise<void> }> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const out: { current?: MachineConnection } = {};
  const report = (connection: MachineConnection): void => {
    out.current = connection;
  };
  await act(async () => {
    root!.render(createElement(Harness, { bridge, watched, report }));
  });
  return {
    container,
    out,
    rerender: async (next) => {
      await act(async () => {
        root!.render(createElement(Harness, { bridge, watched: next, report }));
      });
    },
  };
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("MachineConnectionBanner", () => {
  it("says which machine cannot be reached and offers to connect again", () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const onReconnect = vi.fn();
    act(() => {
      root!.render(
        createElement(MachineConnectionBanner, {
          notice: { machineId: "m-home", machineName: "집 PC", reconnecting: false },
          onReconnect,
        }),
      );
    });
    expect(container.querySelector(".connection-banner__text")?.textContent).toBe("집 PC에 연결할 수 없습니다");
    const retry = container.querySelector<HTMLButtonElement>("button");
    expect(retry?.textContent).toBe("다시 연결");
    act(() => retry!.click());
    expect(onReconnect).toHaveBeenCalledTimes(1);
  });

  it("says it is reconnecting, without a button, while a connection attempt is under way", () => {
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        createElement(MachineConnectionBanner, {
          notice: { machineId: "m-home", machineName: "집 PC", reconnecting: true },
          onReconnect: () => undefined,
        }),
      );
    });
    expect(container.textContent).toBe("집 PC에 연결할 수 없습니다 · 다시 연결 중");
    expect(container.querySelector("button")).toBeNull();
  });

  it("is translated when English is selected", () => {
    setLanguageMode("en");
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        createElement(MachineConnectionBanner, {
          notice: { machineId: "m-home", machineName: "Home PC", reconnecting: true },
        }),
      );
    });
    expect(container.textContent).toBe("Can't connect to Home PC · reconnecting");
  });
});

describe("useMachineConnection", () => {
  it("shows the line only after the machine has stayed away for a moment", async () => {
    const bridge = fakeBridge([machine("disconnected")]);
    const { container, out } = await mount(bridge, ["m-home"]);
    // Lost, but a restored session dials it a moment after launch: no flash yet.
    expect(out.current?.isLost("m-home")).toBe(true);
    expect(container.querySelector(".connection-banner")).toBeNull();

    await advance(MACHINE_NOTICE_DELAY_MS - 1);
    expect(container.querySelector(".connection-banner")).toBeNull();
    await advance(1);
    expect(container.querySelector(".connection-banner__text")?.textContent).toBe("집 PC에 연결할 수 없습니다");
  });

  it("never shows the line for a machine that connects within the grace period", async () => {
    // A session restored at launch dials its machine a moment after the first read.
    const bridge = fakeBridge([machine("connecting")]);
    const { container } = await mount(bridge, ["m-home"]);
    await advance(1_000);
    bridge.machines = [machine("connected")];
    await advance(MACHINE_STATUS_RETRY_POLL_MS);
    expect(container.querySelector(".connection-banner")).toBeNull();
    await advance(MACHINE_NOTICE_DELAY_MS * 2);
    expect(container.querySelector(".connection-banner")).toBeNull();
  });

  it("reads faster while the machine is away than while it answers", async () => {
    const bridge = fakeBridge([machine("connected")]);
    await mount(bridge, ["m-home"]);
    await advance(MACHINE_STATUS_POLL_MS);
    expect(bridge.getState).toHaveBeenCalledTimes(2);

    bridge.machines = [machine("disconnected")];
    await advance(MACHINE_STATUS_POLL_MS);
    const away = bridge.getState.mock.calls.length;
    await advance(MACHINE_STATUS_RETRY_POLL_MS * 4);
    expect(bridge.getState.mock.calls.length - away).toBe(4);
  });

  it("picks up a connection that drops, and clears the line when it comes back", async () => {
    const bridge = fakeBridge([machine("connected")]);
    const { container, out } = await mount(bridge, ["m-home"]);
    expect(container.querySelector(".connection-banner")).toBeNull();
    expect(out.current?.isLost("m-home")).toBe(false);

    bridge.machines = [machine("error", { lastError: "relay timed out" })];
    await advance(MACHINE_STATUS_POLL_MS);
    await advance(MACHINE_NOTICE_DELAY_MS);
    expect(container.querySelector(".connection-banner")?.getAttribute("title")).toBe("relay timed out");
    expect(out.current?.isLost("m-home")).toBe(true);

    bridge.machines = [machine("connected")];
    await advance(MACHINE_STATUS_RETRY_POLL_MS);
    expect(container.querySelector(".connection-banner")).toBeNull();
    expect(out.current?.isLost("m-home")).toBe(false);
  });

  it("connects again on request and shows the attempt until the machine answers", async () => {
    const bridge = fakeBridge([machine("disconnected")]);
    let finish: (state: MeshState) => void = () => undefined;
    bridge.connectMachine.mockImplementation(
      () => new Promise<MeshState>((resolve) => (finish = resolve)),
    );
    const { container } = await mount(bridge, ["m-home"]);
    await advance(MACHINE_NOTICE_DELAY_MS);

    await act(async () => {
      container.querySelector<HTMLButtonElement>(".connection-banner__retry")!.click();
    });
    expect(bridge.connectMachine).toHaveBeenCalledWith("m-home");
    expect(container.querySelector(".connection-banner__text")?.textContent).toBe(
      "집 PC에 연결할 수 없습니다 · 다시 연결 중",
    );
    expect(container.querySelector("button")).toBeNull();

    await act(async () => finish(meshState([machine("connected")])));
    expect(container.querySelector(".connection-banner")).toBeNull();
  });

  it("goes back to the machine's own status when the attempt fails", async () => {
    const bridge = fakeBridge([machine("disconnected")]);
    bridge.connectMachine.mockImplementation(async () => {
      bridge.machines = [machine("error", { lastError: "no route" })];
      throw new Error("no route");
    });
    const { container } = await mount(bridge, ["m-home"]);
    await advance(MACHINE_NOTICE_DELAY_MS);
    await act(async () => {
      container.querySelector<HTMLButtonElement>(".connection-banner__retry")!.click();
    });
    expect(container.querySelector(".connection-banner__text")?.textContent).toBe("집 PC에 연결할 수 없습니다");
    expect(container.querySelector(".connection-banner")?.getAttribute("title")).toBe("no route");
    expect(container.querySelector("button")?.textContent).toBe("다시 연결");
  });

  it("reads nothing while no remote machine is on screen, and starts when one is", async () => {
    const bridge = fakeBridge([machine("disconnected")]);
    const { container, rerender } = await mount(bridge, [undefined, undefined]);
    await advance(MACHINE_STATUS_POLL_MS * 3);
    expect(bridge.getState).not.toHaveBeenCalled();
    expect(container.querySelector(".connection-banner")).toBeNull();

    await rerender(["m-home"]);
    expect(bridge.getState).toHaveBeenCalledTimes(1);
    await advance(MACHINE_NOTICE_DELAY_MS);
    expect(container.querySelector(".connection-banner")).not.toBeNull();

    // Back to a local session: the line goes and the reads stop.
    await rerender([undefined]);
    expect(container.querySelector(".connection-banner")).toBeNull();
    const reads = bridge.getState.mock.calls.length;
    await advance(MACHINE_STATUS_POLL_MS * 3);
    expect(bridge.getState).toHaveBeenCalledTimes(reads);
  });

  it("does not read while the window is hidden, and catches up when it is shown", async () => {
    const bridge = fakeBridge([machine("connected")]);
    await mount(bridge, ["m-home"]);
    expect(bridge.getState).toHaveBeenCalledTimes(1);

    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await advance(MACHINE_STATUS_POLL_MS * 2);
    expect(bridge.getState).toHaveBeenCalledTimes(1);

    hidden.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(bridge.getState).toHaveBeenCalledTimes(2);
  });

  it("keeps the last status when a read fails and does nothing without the desktop bridge", async () => {
    const bridge = fakeBridge([machine("disconnected")]);
    const { container, out } = await mount(bridge, ["m-home"]);
    bridge.getState.mockRejectedValue(new Error("ipc gone"));
    await advance(MACHINE_STATUS_POLL_MS + MACHINE_NOTICE_DELAY_MS);
    expect(out.current?.isLost("m-home")).toBe(true);
    expect(container.querySelector(".connection-banner")).not.toBeNull();

    act(() => root?.unmount());
    const none = await mount(undefined, ["m-home"]);
    await advance(MACHINE_NOTICE_DELAY_MS);
    expect(none.container.querySelector(".connection-banner")).toBeNull();
    expect(none.out.current?.isLost("m-home")).toBe(false);
  });
});
