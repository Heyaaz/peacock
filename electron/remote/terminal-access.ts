import { toRemoteSession, type RemotePermission } from "../../shared/remote-protocol.js";
import type { AgentSession } from "../../shared/agent-contract.js";
import { TERMINAL_SESSION_PREFIX, type TerminalSessionRecord } from "../../shared/terminal-ipc.js";
import { terminalAgentSession } from "../terminal-session-row.js";

export interface TerminalGateInput {
  identity: boolean;
  device?: { permission: RemotePermission; terminal?: boolean };
  record?: Pick<TerminalSessionRecord, "agentKind" | "machineId">;
  allowedMachines: readonly string[];
}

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

export function isTerminalRouteId(value: string): boolean {
  return TERMINAL_SESSION_ID.test(value);
}

export function remoteTerminalRow(record: TerminalSessionRecord): AgentSession {
  const row = toRemoteSession(terminalAgentSession(record));
  const { terminalAddress: _address, ...rest } = row;
  return rest;
}
