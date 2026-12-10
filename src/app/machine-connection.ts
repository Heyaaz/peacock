import type { RemoteMachineSummary } from "../../shared/mesh-ipc";

/**
 * Which remote machine the screen in front of the person is waiting on, and whether it is.
 *
 * A session or a side panel that belongs to a paired remote machine stops working when that
 * machine drops off the relay. Each screen failing in its own way (an error line here, an empty
 * list there) reads as several problems; this says it once. The screens under the line wait for
 * the machine and say nothing of their own failures (`isMachineLost`).
 *
 * Shape borrowed from OpenBot's connection banner (MIT, CopilotKit/openbot,
 * app/src/components/layout/connection-banner.tsx): one line naming what cannot be reached.
 */

/** The part of a machine summary these checks read. */
export type MachineConnectionEntry = Pick<RemoteMachineSummary, "id" | "name" | "status"> & {
  lastError?: string;
};

export interface MachineConnectionNotice {
  machineId: string;
  machineName: string;
  /** A connection attempt is under way; otherwise nothing is retrying and the person may ask for one. */
  reconnecting: boolean;
  /** Why the last attempt failed, for a tooltip; absent when the link simply closed. */
  detail?: string;
}

/**
 * Whether `machineId` is a known machine that is not connected.
 *
 * A machine this list does not know (removed, or the list not read yet) is not lost: there is
 * nothing to wait for, so the screen shows its own error instead of a wait that never ends.
 */
export function isMachineLost(
  machines: readonly MachineConnectionEntry[],
  machineId: string | undefined,
): boolean {
  if (!machineId) return false;
  const machine = machines.find((entry) => entry.id === machineId);
  return machine !== undefined && machine.status !== "connected";
}

/**
 * The first of `watchedIds` (most important first; `undefined` is a local screen) whose machine
 * is not connected, or null when every machine on screen answers.
 */
export function machineConnectionNotice(
  machines: readonly MachineConnectionEntry[],
  watchedIds: readonly (string | undefined)[],
): MachineConnectionNotice | null {
  for (const id of watchedIds) {
    if (!isMachineLost(machines, id)) continue;
    const machine = machines.find((entry) => entry.id === id);
    if (!machine) continue;
    return {
      machineId: machine.id,
      machineName: machine.name,
      reconnecting: machine.status === "connecting",
      ...(machine.status === "error" && machine.lastError ? { detail: machine.lastError } : {}),
    };
  }
  return null;
}
