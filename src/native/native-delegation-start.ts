import { invoke } from "@tauri-apps/api/core";
import type { AgentKindId, DelegationBoard } from "../../shared/agent-contract";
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
  findAgent(kind: AgentKindId): Promise<AgentAvailability>;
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
        const found = await options.findAgent("omp");
        return found.installed ? { available: true } : { available: false, ...(found.reason ? { reason: found.reason } : {}) };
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
    const repositories = [...new Set(active.list().flatMap((record) => record.repository ?? []))];
    if (repositories.length > 0)
      void (options.channel?.invokeNative ?? invoke)("delegate_worktree_trash_empty", { repositories }).catch((error: unknown) =>
        console.error("Leftover worktree folders could not be removed", error),
      );
    options.bridge.delegations = {
      list: () => active.list(),
      onChanged: (listener) => active.onChanged(listener),
      autoWake: (conductorSessionId) => active.autoWake(conductorSessionId),
      setAutoWake: (conductorSessionId, enabled) => active.setAutoWake(conductorSessionId, enabled),
      cancelWorker: (delegationId) => active.cancelWorker(delegationId),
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
