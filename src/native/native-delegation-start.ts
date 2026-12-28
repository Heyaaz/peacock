import type { DelegationBoard } from "../../shared/agent-contract";
import type { AgentAvailability } from "../../shared/terminal-ipc";
import {
  attachDelegationChannel,
  createDelegationCoordinator,
  type DelegationChannelOptions,
  type DelegationCoordinator,
  type DelegationCoordinatorOptions,
} from "./native-delegation";
import {
  composerInputState,
  createNativeDelegationHost,
  type DelegationAdapter,
  type DelegationBridge,
  type NativeDelegationHost,
  type NativeDelegationHostOptions,
} from "./native-delegation-host";
import { createOmpDelegationAdapter, type OmpDelegationBridge } from "./omp-delegation";

export interface NativeDelegationStartOptions {
  bridge: OmpDelegationBridge & { delegations?: DelegationBoard };
  routed: DelegationBridge;
  listAgents(): Promise<AgentAvailability[]>;
  terminal?: (shared: Pick<Required<NativeDelegationHostOptions>, "composerInput">) => DelegationAdapter | Promise<DelegationAdapter>;
  host?: Omit<NativeDelegationHostOptions, "bridge" | "terminal" | "omp">;
  coordinator?: Omit<DelegationCoordinatorOptions, "host">;
  channel?: DelegationChannelOptions;
}

export async function startNativeDelegation(
  options: NativeDelegationStartOptions,
): Promise<(() => void) | undefined> {
  let host: NativeDelegationHost | undefined;
  let coordinator: DelegationCoordinator | undefined;
  try {
    const composerInput = options.host?.composerInput ?? composerInputState;
    const terminal = await (async () => options.terminal?.({ composerInput }))().catch((error: unknown) => {
      console.error("Terminal agents cannot be delegated to", error);
      return undefined;
    });
    const omp = createOmpDelegationAdapter({
      bridge: options.bridge,
      available: async () => {
        const found = (await options.listAgents()).find((agent) => agent.id === "omp");
        return found?.installed ? { available: true } : { available: false, ...(found?.reason ? { reason: found.reason } : {}) };
      },
    });
    const made = createNativeDelegationHost({
      ...options.host,
      bridge: options.routed,
      omp,
      ...(terminal ? { terminal } : {}),
    });
    host = made;
    const active = createDelegationCoordinator({
      reclaim: { readGraceMs: 45_000, writeGraceMs: 150_000 },
      ...options.coordinator,
      host: made,
    });
    coordinator = active;
    const detach = await attachDelegationChannel(active, options.channel);
    options.bridge.delegations = {
      list: () => active.list(),
      onChanged: (listener) => active.onChanged(listener),
      autoWake: (conductorSessionId) => active.autoWake(conductorSessionId),
      setAutoWake: (conductorSessionId, enabled) => active.setAutoWake(conductorSessionId, enabled),
      reclaimWorkers: (conductorSessionId, onProgress) => active.reclaimWorkers(conductorSessionId, onProgress),
    };
    return () => {
      detach();
      active.dispose();
      made.dispose();
      delete options.bridge.delegations;
    };
  } catch (error) {
    console.error("Delegation could not be started", error);
    coordinator?.dispose();
    host?.dispose();
    return undefined;
  }
}
