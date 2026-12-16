import { describe, expect, it, vi } from "vitest";
import type { BrowserPaneDesktopBridge, BrowserPaneState, MeshState } from "../../shared/mesh-ipc";
import type { OmpAccountsDesktopBridge, OmpLoginEvent } from "../../shared/omp-accounts";
import type { ParallelDesktopBridge } from "../../shared/parallel-ipc";
import type { ParallelGroup } from "../../shared/parallel-run";
import type { WatchDesktopBridge, WatchState } from "../../shared/watch-ipc";
import type { TauriMeshBridge } from "./tauri-mesh-bridge";
import type { TauriRemoteDesktopBridge } from "./tauri-remote-bridge";
import {
  createLazyAsyncBridge,
  createLazyBrowserBridge,
  createLazyMeshBridge,
  createLazyOmpAccountsBridge,
  createLazyParallelBridge,
  createLazyRemoteBridge,
  createLazyWatchBridge,
} from "./lazy-desktop-bridges";

describe("lazy-desktop-bridges", () => {
  it("loads async bridge once across concurrent calls and recovers after a load failure", async () => {
    let attempts = 0;
    const bridge = createLazyAsyncBridge<{ ping(value: string): Promise<string> }>(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("transient failure");
      return {
        async ping(value: string) {
          return `pong:${value}`;
        },
      };
    });

    await expect(bridge.ping("a")).rejects.toThrow("transient failure");
    const [first, second] = await Promise.all([bridge.ping("b"), bridge.ping("c")]);
    expect(first).toBe("pong:b");
    expect(second).toBe("pong:c");
    expect(attempts).toBe(2);
  });

  it("keeps mesh bridge unloaded when doriterm-mesh.json has no machines or uplink", async () => {
    const load = vi.fn(async () => ({}) as TauriMeshBridge);
    const readStore = vi.fn(async () => JSON.stringify({ machines: [], hostUplink: { enabled: false } }));
    const handle = createLazyMeshBridge(load, readStore);

    expect(await handle.bridge.listMachines?.()).toEqual([]);
    await handle.warmupIfConfigured();
    expect(load).not.toHaveBeenCalled();
    expect(readStore).toHaveBeenCalledTimes(1);
    handle.bridge.dispose();
  });

  it("loads mesh bridge on warmup when machines or hostUplink are configured, or on explicit getState", async () => {
    const state = { machines: [{ id: "m1" }] } as unknown as MeshState;
    const dispose = vi.fn();
    const load = vi.fn(async () => ({
      getState: vi.fn(async () => state),
      dispose,
    }) as unknown as TauriMeshBridge);
    const handle = createLazyMeshBridge(
      load,
      async () => JSON.stringify({ machines: [], hostUplink: { enabled: true } }),
    );

    await handle.warmupIfConfigured();
    expect(load).toHaveBeenCalledTimes(1);
    expect(await handle.bridge.listMachines?.()).toEqual(state.machines);
    handle.bridge.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("defers remote bridge until enabled or called and skips events while unloaded", async () => {
    const publishEvent = vi.fn(async () => undefined);
    const notifyActivity = vi.fn();
    const getState = vi.fn(async () => ({ enabled: false }));
    const dispose = vi.fn();
    const load = vi.fn(async () => ({
      bridge: { getState, dispose } as unknown as TauriRemoteDesktopBridge,
      publishEvent,
      notifyActivity,
    }));
    const handle = createLazyRemoteBridge(load);

    await handle.publishEvent({ type: "session.created" } as never);
    handle.notifyActivity("s1", "turn-done");
    await handle.warmupIfEnabled(async () => false);
    expect(load).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();

    await handle.bridge.getState();
    expect(load).toHaveBeenCalledTimes(1);
    await handle.publishEvent({ type: "session.created" } as never);
    handle.notifyActivity("s1", "approval");
    expect(publishEvent).toHaveBeenCalledTimes(1);
    expect(notifyActivity).toHaveBeenCalledWith("s1", "approval");
    handle.bridge.dispose();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("defers browser bridge for agentControls and attaches queued onState listeners after load", async () => {
    let emitState: ((state: BrowserPaneState) => void) | undefined;
    const show = vi.fn(async () => undefined);
    const load = vi.fn(async () => ({
      show,
      agentControls: vi.fn(async () => [{ id: "pane-1" }]),
      onState(listener: (state: BrowserPaneState) => void) {
        emitState = listener;
        return () => {
          emitState = undefined;
        };
      },
    }) as unknown as BrowserPaneDesktopBridge);

    const bridge = createLazyBrowserBridge(load);
    const seen: BrowserPaneState[] = [];
    const stop = bridge.onState((state) => seen.push(state));

    expect(await bridge.agentControls()).toEqual([]);
    expect(load).not.toHaveBeenCalled();

    await bridge.show("pane-1", "https://example.com", { x: 0, y: 0, width: 100, height: 100 });
    expect(load).toHaveBeenCalledTimes(1);
    expect(show).toHaveBeenCalledTimes(1);
    emitState?.({ id: "pane-1", url: "https://example.com", title: "", loading: false, canGoBack: false, canGoForward: false });
    expect(seen).toHaveLength(1);
    stop();
  });

  it("defers watch and parallel bridges when their stores are empty", async () => {
    const watchListeners = new Set<(state: WatchState) => void>();
    const watchLoad = vi.fn(async () => ({
      onChanged: vi.fn(() => () => undefined),
      getState: vi.fn(async () => ({ watches: [] })),
    }) as unknown as WatchDesktopBridge);
    const watchHandle = createLazyWatchBridge(
      watchLoad,
      async () => JSON.stringify({ records: [] }),
      watchListeners,
    );
    const stopWatch = watchHandle.bridge.onChanged(() => undefined);
    await watchHandle.warmupIfConfigured();
    expect(watchLoad).not.toHaveBeenCalled();
    stopWatch();

    const parallelListeners = new Set<(groups: ParallelGroup[]) => void>();
    const parallelLoad = vi.fn(async () => ({
      list: vi.fn(async () => []),
      onChanged: vi.fn(() => () => undefined),
    }) as unknown as ParallelDesktopBridge);
    const parallelBridge = createLazyParallelBridge(
      parallelLoad,
      async () => JSON.stringify({ groups: [] }),
      parallelListeners,
    );
    const stopParallel = parallelBridge.onChanged(() => undefined);
    expect(await parallelBridge.list()).toEqual([]);
    expect(parallelLoad).not.toHaveBeenCalled();
    stopParallel();
  });

  it("returns a synchronous unsubscribe function from lazy ompAccounts.onLoginEvent and delivers events once loaded", async () => {
    let emitEvent: ((event: OmpLoginEvent) => void) | undefined;
    const listProviders = vi.fn(async () => []);
    const load = vi.fn(async () => ({
      listProviders,
      onLoginEvent(listener: (event: OmpLoginEvent) => void) {
        emitEvent = listener;
        return () => {
          emitEvent = undefined;
        };
      },
    }) as unknown as OmpAccountsDesktopBridge);

    const bridge = createLazyOmpAccountsBridge(load);
    const seen: OmpLoginEvent[] = [];
    const unsubscribe = bridge.onLoginEvent((event) => seen.push(event));

    expect(typeof unsubscribe).toBe("function");
    expect(load).not.toHaveBeenCalled();

    await bridge.listProviders();
    expect(load).toHaveBeenCalledTimes(1);
    emitEvent?.({ kind: "confirm", requestId: "r1", title: "Confirm" });
    expect(seen).toHaveLength(1);

    unsubscribe();
    emitEvent?.({ kind: "confirm", requestId: "r2", title: "After" });
    expect(seen).toHaveLength(1);
  });
});
