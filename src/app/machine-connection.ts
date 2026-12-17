import type { AgentSession } from "../backend/types";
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

export type MachineConnectionEntry = Pick<RemoteMachineSummary, "id" | "name" | "status"> & {
  lastError?: string;
};

export interface MachineConnectionNotice {
  machineId: string;
  machineName: string;
  reconnecting: boolean;
  detail?: string;
}

export function isMachineLost(
  machines: readonly MachineConnectionEntry[],
  machineId: string | undefined,
): boolean {
  if (!machineId) return false;
  const machine = machines.find((entry) => entry.id === machineId);
  return machine !== undefined && machine.status !== "connected";
}

export function sessionsOnConnectedMachines(
  sessions: readonly AgentSession[],
  machines: readonly MachineConnectionEntry[],
): AgentSession[] {
  const connected = new Set(
    machines
      .filter((machine) => machine.status === "connected")
      .map((machine) => machine.id),
  );
  return sessions.filter(
    (session) => !session.machineId || connected.has(session.machineId),
  );
}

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
