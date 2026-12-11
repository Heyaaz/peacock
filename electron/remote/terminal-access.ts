import { toRemoteSession, type RemotePermission } from "../../shared/remote-protocol.js";
import type { AgentSession } from "../../shared/agent-contract.js";
import { TERMINAL_SESSION_PREFIX, type TerminalSessionRecord } from "../../shared/terminal-ipc.js";
import { terminalAgentSession } from "../terminal-session-row.js";

/**
 * The one gate every terminal route goes through (mobile design M3).
 *
 * A shell is a command line: reading it can show a secret and typing into it runs anything. The shared
 * session state and event stream still keep every shell off remote devices (`hiddenFromRemote`); this gate is
 * what lets one kind of shell through, and only when all of these hold:
 *
 * - the caller is a paired device, not the owner's Tailscale identity: that admits every browser on the
 *   owner's tailnet at once, with no record to revoke one by or audit;
 * - the owner turned terminal access on for that device, on the Mac, and it is a control device;
 * - the session is a stored terminal session running a shell (an agent's terminal reaches a phone as its chat);
 * - it runs on another computer, and the owner allowed that computer. This Mac's own shells never open:
 *   from one, a phone could edit the device and settings files that grant it access.
 */
export interface TerminalGateInput {
  /** Admitted by Tailscale identity rather than a device token. */
  identity: boolean;
  /** The device's stored record, as the device store has it now. */
  device?: { permission: RemotePermission; terminal?: boolean };
  /** The terminal session asked for; absent for a listing. */
  record?: Pick<TerminalSessionRecord, "agentKind" | "machineId">;
  /** The other computers the owner allowed. */
  allowedMachines: readonly string[];
}

/** Whether the device may use terminals at all; a session must also pass {@link terminalAccessAllowed}. */
export function terminalDeviceAllowed(input: Omit<TerminalGateInput, "record">): boolean {
  if (input.identity) return false;
  if (!input.device || input.device.permission !== "control") return false;
  return input.device.terminal === true;
}

export function terminalAccessAllowed(input: TerminalGateInput): boolean {
  if (!terminalDeviceAllowed(input)) return false;
  const record = input.record;
  if (!record) return false;
  if ((record.agentKind ?? "shell") !== "shell") return false;
  if (!record.machineId) return false;
  return input.allowedMachines.includes(record.machineId);
}

const TERMINAL_SESSION_ID = new RegExp(`^${TERMINAL_SESSION_PREFIX}[A-Za-z0-9-]{1,128}$`, "u");

/** A terminal session ID as the store mints them, and nothing else: no dots, no slashes, no encodings. */
export function isTerminalRouteId(value: string): boolean {
  return TERMINAL_SESSION_ID.test(value);
}

/**
 * A terminal session as a phone lists it: the same row the desktop sidebar has, under the wire name, without
 * hc's terminal address (a phone has nothing to do with it).
 */
export function remoteTerminalRow(record: TerminalSessionRecord): AgentSession {
  const row = toRemoteSession(terminalAgentSession(record));
  const { terminalAddress: _address, ...rest } = row;
  return rest;
}
