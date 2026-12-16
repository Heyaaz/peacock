import type { AgentEvent } from "../../shared/agent-contract";
import type {
  BrowserPaneAgentControlEntry,
  BrowserPaneDesktopBridge,
  BrowserPaneState,
  RemoteMachineSummary,
} from "../../shared/mesh-ipc";
import type { OmpAccountsDesktopBridge, OmpLoginEvent } from "../../shared/omp-accounts";
import type { ParallelDesktopBridge } from "../../shared/parallel-ipc";
import type { ParallelGroup } from "../../shared/parallel-run";
import type { RemoteDesktopBridge } from "../../shared/remote-protocol";
import type { WatchDesktopBridge, WatchState } from "../../shared/watch-ipc";
import type { TauriMeshBridge } from "./tauri-mesh-bridge";
import type { TauriRemoteDesktopBridge } from "./tauri-remote-bridge";

type StoreReader = (filename: string) => Promise<string | null>;

interface LazyHolder<T> {
  current(): T | undefined;
  ensure(): Promise<T>;
}

function createLazyHolder<T>(load: () => Promise<T>): LazyHolder<T> {
  let resolved: T | undefined;
  let pending: Promise<T> | undefined;
  return {
    current: () => resolved,
    ensure: () => {
      if (resolved !== undefined) return Promise.resolve(resolved);
      if (!pending) {
        pending = load().then(
          (instance) => {
            resolved = instance;
            return instance;
          },
          (error) => {
            pending = undefined;
            throw error;
          },
        );
      }
      return pending;
    },
  };
}

type SyncBridgeKeys<T extends object> = {
  [K in keyof T]-?: NonNullable<T[K]> extends (...args: never[]) => Promise<unknown> ? never : K;
}[keyof T];

type LazyBridgeOverrides<T extends object> = Pick<T, SyncBridgeKeys<T>> & Partial<T>;

export function createLazyAsyncBridge<T extends object>(
  load: () => Promise<T>,
  ...rest: SyncBridgeKeys<T> extends never ? [overrides?: Partial<T>] : [overrides: LazyBridgeOverrides<T>]
): T {
  const overrides = (rest[0] ?? {}) as Partial<Record<PropertyKey, unknown>>;
  const holder = createLazyHolder(load);
  const methodCache = new Map<PropertyKey, (...args: unknown[]) => Promise<unknown>>();
  return new Proxy({} as T, {
    get(_target, prop) {
      if (prop in overrides) return overrides[prop];
      if (prop === "then") return undefined;
      let fn = methodCache.get(prop);
      if (!fn) {
        fn = (...args: unknown[]) =>
          holder.ensure().then((real) => {
            const member = (real as Record<PropertyKey, unknown>)[prop];
            if (typeof member !== "function") {
              throw new TypeError(`Lazy bridge member ${String(prop)} is not callable`);
            }
            return (member as (...callArgs: unknown[]) => unknown).apply(real, args);
          });
        methodCache.set(prop, fn);
      }
      return fn;
    },
  });
}

function meshConfigNeedsStartup(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as {
      machines?: unknown;
      hostUplink?: { enabled?: unknown };
    };
    if (Array.isArray(parsed.machines) && parsed.machines.length > 0) return true;
    return parsed.hostUplink?.enabled === true;
  } catch {
    return false;
  }
}

export interface LazyMeshBridgeHandle {
  bridge: TauriMeshBridge;
  warmupIfConfigured(): Promise<void>;
}

export function createLazyMeshBridge(
  load: () => Promise<TauriMeshBridge>,
  readStore: StoreReader,
): LazyMeshBridgeHandle {
  const holder = createLazyHolder(load);
  let idleChecked: boolean | undefined;

  const ensureLoaded = (): Promise<TauriMeshBridge> => {
    idleChecked = true;
    return holder.ensure();
  };

  const hasConfiguredMesh = async (): Promise<boolean> => {
    if (holder.current()) return true;
    if (idleChecked === false) return false;
    const needed = meshConfigNeedsStartup(await readStore("doriterm-mesh.json").catch(() => null));
    if (needed) {
      idleChecked = true;
      return true;
    }
    idleChecked = false;
    return false;
  };

  const bridge = createLazyAsyncBridge<TauriMeshBridge>(ensureLoaded, {
    async listMachines(): Promise<RemoteMachineSummary[]> {
      const real = holder.current();
      if (real) return (await real.getState()).machines;
      if (!(await hasConfiguredMesh())) return [];
      return (await (await ensureLoaded()).getState()).machines;
    },
    dispose(): void {
      holder.current()?.dispose();
    },
  });

  return {
    bridge,
    async warmupIfConfigured(): Promise<void> {
      if (await hasConfiguredMesh()) {
        await ensureLoaded();
      }
    },
  };
}

export interface LoadedRemoteModule {
  bridge: TauriRemoteDesktopBridge;
  publishEvent(event: AgentEvent): Promise<void>;
  notifyActivity(sessionId: string, category: string): void;
}

export interface LazyRemoteBridgeHandle {
  bridge: RemoteDesktopBridge & { dispose(): void };
  publishEvent(event: AgentEvent): Promise<void>;
  notifyActivity(sessionId: string, category: string): void;
  warmupIfEnabled(checkEnabled: () => Promise<boolean>): Promise<void>;
}

export function createLazyRemoteBridge(
  load: () => Promise<LoadedRemoteModule>,
): LazyRemoteBridgeHandle {
  const holder = createLazyHolder(load);
  const bridge = createLazyAsyncBridge<TauriRemoteDesktopBridge>(
    async () => (await holder.ensure()).bridge,
    {
      dispose(): void {
        holder.current()?.bridge.dispose();
      },
    },
  );
  return {
    bridge,
    async publishEvent(event: AgentEvent): Promise<void> {
      const loaded = holder.current();
      if (!loaded) return;
      await loaded.publishEvent(event);
    },
    notifyActivity(sessionId: string, category: string): void {
      holder.current()?.notifyActivity(sessionId, category);
    },
    async warmupIfEnabled(checkEnabled: () => Promise<boolean>): Promise<void> {
      if (holder.current()) return;
      const enabled = await checkEnabled().catch(() => false);
      if (enabled) await holder.ensure();
    },
  };
}

export function createLazyBrowserBridge(
  load: () => Promise<BrowserPaneDesktopBridge>,
): BrowserPaneDesktopBridge {
  const listeners = new Set<(state: BrowserPaneState) => void>();
  let upstreamStop: (() => void) | undefined;
  const holder = createLazyHolder(async () => {
    const real = await load();
    upstreamStop = real.onState((state) => {
      for (const listener of [...listeners]) listener(state);
    });
    return real;
  });

  return createLazyAsyncBridge<BrowserPaneDesktopBridge>(
    () => holder.ensure(),
    {
      async agentControls(): Promise<BrowserPaneAgentControlEntry[]> {
        const real = holder.current();
        if (!real) return [];
        return real.agentControls();
      },
      onState(listener: (state: BrowserPaneState) => void): () => void {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0 && upstreamStop && !holder.current()) {
            upstreamStop();
            upstreamStop = undefined;
          }
        };
      },
    },
  );
}

function watchStoreHasRecords(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { records?: unknown };
    return Array.isArray(parsed.records) && parsed.records.length > 0;
  } catch {
    return false;
  }
}

export interface LazyWatchBridgeHandle {
  bridge: WatchDesktopBridge;
  warmupIfConfigured(): Promise<void>;
}

export function createLazyWatchBridge(
  load: () => Promise<WatchDesktopBridge>,
  readStore: StoreReader,
  listeners: Set<(state: WatchState) => void>,
): LazyWatchBridgeHandle {
  const holder = createLazyHolder(async () => {
    const real = await load();
    real.onChanged((state) => {
      for (const listener of [...listeners]) listener(state);
    });
    return real;
  });
  const bridge = createLazyAsyncBridge<WatchDesktopBridge>(
    () => holder.ensure(),
    {
      onChanged(listener: (state: WatchState) => void): () => void {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  );
  return {
    bridge,
    async warmupIfConfigured(): Promise<void> {
      if (holder.current()) return;
      const raw = await readStore("watch-state.json").catch(() => null);
      if (watchStoreHasRecords(raw)) await holder.ensure();
    },
  };
}

function parallelStoreHasGroups(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { groups?: unknown };
    return Array.isArray(parsed.groups) && parsed.groups.length > 0;
  } catch {
    return false;
  }
}

export function createLazyParallelBridge(
  load: () => Promise<ParallelDesktopBridge>,
  readStore: StoreReader,
  listeners: Set<(groups: ParallelGroup[]) => void>,
): ParallelDesktopBridge {
  const holder = createLazyHolder(load);
  let emptyChecked: boolean | undefined;
  const ensureLoaded = (): Promise<ParallelDesktopBridge> => {
    emptyChecked = false;
    return holder.ensure();
  };
  return createLazyAsyncBridge<ParallelDesktopBridge>(ensureLoaded, {
    async list(): Promise<ParallelGroup[]> {
      const real = holder.current();
      if (real) return real.list();
      if (emptyChecked === true) return [];
      const raw = await readStore("parallel-groups.json").catch(() => null);
      if (!parallelStoreHasGroups(raw)) {
        emptyChecked = true;
        return [];
      }
      return (await ensureLoaded()).list();
    },
    onChanged(listener: (groups: ParallelGroup[]) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });
}

export function createLazyOmpAccountsBridge(
  load: () => Promise<OmpAccountsDesktopBridge>,
): OmpAccountsDesktopBridge {
  const listeners = new Set<(event: OmpLoginEvent) => void>();
  const holder = createLazyHolder(async () => {
    const real = await load();
    real.onLoginEvent((event) => {
      for (const listener of [...listeners]) listener(event);
    });
    return real;
  });

  return createLazyAsyncBridge<OmpAccountsDesktopBridge>(
    () => holder.ensure(),
    {
      onLoginEvent(listener: (event: OmpLoginEvent) => void): () => void {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    },
  );
}
