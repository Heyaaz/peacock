import { useCallback, useEffect, useMemo, useState } from "react";
import type { MeshDesktopBridge, RemoteMachineSummary } from "../../shared/mesh-ipc";
import {
  isMachineLost,
  machineConnectionNotice,
  type MachineConnectionNotice,
} from "./machine-connection";

export const MACHINE_STATUS_POLL_MS = 5_000;
export const MACHINE_STATUS_RETRY_POLL_MS = 1_500;
export const MACHINE_NOTICE_DELAY_MS = 2_000;

const NO_MACHINES: readonly RemoteMachineSummary[] = [];

export interface MachineConnection {
  notice: MachineConnectionNotice | null;
  isLost(machineId: string | undefined): boolean;
  reconnect(machineId: string): Promise<void>;
}

export function useMachineConnection(
  bridge: Pick<MeshDesktopBridge, "getState" | "connectMachine"> | undefined,
  watchedIds: readonly (string | undefined)[],
): MachineConnection {
  const [machines, setMachines] = useState<readonly RemoteMachineSummary[]>([]);
  const [settledId, setSettledId] = useState<string | null>(null);
  const watchedKey = watchedIds.filter((id): id is string => Boolean(id)).join(",");
  const watching = watchedKey !== "";

  const refresh = useCallback(async (): Promise<void> => {
    if (!bridge) return;
    try {
      setMachines((await bridge.getState()).machines);
    } catch {
    }
  }, [bridge]);

  useEffect(() => {
    if (bridge && watching) void refresh();
  }, [bridge, watching, refresh]);

  const known = watching ? machines : NO_MACHINES;
  const ids = useMemo(() => (watchedKey ? watchedKey.split(",") : []), [watchedKey]);
  const raw = useMemo(() => machineConnectionNotice(known, ids), [known, ids]);

  const pollMs = raw ? MACHINE_STATUS_RETRY_POLL_MS : MACHINE_STATUS_POLL_MS;
  useEffect(() => {
    if (!bridge || !watching) return;
    const refreshVisibleState = (): void => {
      if (!document.hidden) void refresh();
    };
    const timer = setInterval(() => {
      if (!document.hidden) void refresh();
    }, pollMs);
    document.addEventListener("visibilitychange", refreshVisibleState);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshVisibleState);
    };
  }, [bridge, watching, refresh, pollMs]);

  const rawId = raw?.machineId ?? null;
  useEffect(() => {
    if (rawId === null) return;
    const timer = setTimeout(() => setSettledId(rawId), MACHINE_NOTICE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      setSettledId(null);
    };
  }, [rawId]);

  const reconnect = useCallback(
    async (machineId: string): Promise<void> => {
      if (!bridge) return;
      setMachines((current) =>
        current.map((machine) =>
          machine.id === machineId ? { ...machine, status: "connecting" } : machine,
        ),
      );
      try {
        setMachines((await bridge.connectMachine(machineId)).machines);
      } catch {
        await refresh();
      }
    },
    [bridge, refresh],
  );

  const isLost = useCallback(
    (machineId: string | undefined): boolean => isMachineLost(known, machineId),
    [known],
  );

  return {
    notice: raw && settledId === raw.machineId ? raw : null,
    isLost,
    reconnect,
  };
}
