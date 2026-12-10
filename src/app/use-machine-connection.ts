import { useCallback, useEffect, useMemo, useState } from "react";
import type { MeshDesktopBridge, RemoteMachineSummary } from "../../shared/mesh-ipc";
import {
  isMachineLost,
  machineConnectionNotice,
  type MachineConnectionNotice,
} from "./machine-connection";

/** How often the machines' status is read while a screen depends on one and it answers. */
export const MACHINE_STATUS_POLL_MS = 5_000;
/**
 * The same read while a machine is not connected: a reconnect (the person's, or the one a screen
 * starts by dialing it) shows up, and the line goes, within moments rather than at the next slow read.
 */
export const MACHINE_STATUS_RETRY_POLL_MS = 1_500;
/**
 * How long a machine must stay not-connected before the line shows. A machine is "disconnected"
 * until something dials it, and a session restored at launch dials it a moment later, so the line
 * would flash on every start.
 */
export const MACHINE_NOTICE_DELAY_MS = 2_000;

const NO_MACHINES: readonly RemoteMachineSummary[] = [];

export interface MachineConnection {
  /** The line to show, or null. Held back for `MACHINE_NOTICE_DELAY_MS` after the machine is lost. */
  notice: MachineConnectionNotice | null;
  /** Whether a screen of this machine should wait instead of showing its own error. */
  isLost(machineId: string | undefined): boolean;
  /** Asks the machine to connect now; the status follows through the next reads. */
  reconnect(machineId: string): Promise<void>;
}

/**
 * Follows the connection of the remote machines the screen in front of the person belongs to.
 *
 * The main process reports a machine's status only when asked (there is no event), so while any
 * of `watchedIds` is set this reads it every few seconds, as the other shell polls do: not while
 * the window is hidden, and once on the way back. Nothing is read when no remote machine is on
 * screen, which is every local session.
 *
 * Connecting again is left to the person (`reconnect`) and to whatever screen dials the machine
 * itself; the main process keeps no retry loop of its own to follow.
 */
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
      // The last status stays; a failed read is not a lost machine.
    }
  }, [bridge]);

  useEffect(() => {
    if (bridge && watching) void refresh();
  }, [bridge, watching, refresh]);

  // What was read while a machine was on screen is stale by the time another is, so nothing is
  // known while nothing is watched; the read above replaces it as soon as something is.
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

  // The line waits out the grace period once per machine; a change of its wording (connecting,
  // failed again) while the same machine is lost does not start it over.
  const rawId = raw?.machineId ?? null;
  useEffect(() => {
    if (rawId === null) return;
    const timer = setTimeout(() => setSettledId(rawId), MACHINE_NOTICE_DELAY_MS);
    return () => {
      clearTimeout(timer);
      // Lost again later, it waits out the grace period again.
      setSettledId(null);
    };
  }, [rawId]);

  const reconnect = useCallback(
    async (machineId: string): Promise<void> => {
      if (!bridge) return;
      // Say so now: dialing takes seconds and the next read may be a few away.
      setMachines((current) =>
        current.map((machine) =>
          machine.id === machineId ? { ...machine, status: "connecting" } : machine,
        ),
      );
      try {
        setMachines((await bridge.connectMachine(machineId)).machines);
      } catch {
        // The attempt failed; what the machine says now (error, with its reason) replaces the guess.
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
