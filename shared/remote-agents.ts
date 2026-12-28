import { isAgentKindId, type AgentKindId, type RuntimeKind, type SessionSurface } from "./agent-contract.js";
import { sessionRuntimeFor } from "./agent-catalog.js";

export interface RemoteStartableAgent {
  id: AgentKindId;
  name: string;
  version?: string;
  installed: boolean;
  runtime: RuntimeKind;
  surface: SessionSurface;
}

function startableAgent(value: unknown): RemoteStartableAgent | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { id, name, version, installed, runtime, surface } = value as Record<string, unknown>;
  if (!isAgentKindId(id) || id === "shell" || typeof name !== "string" || typeof installed !== "boolean") return undefined;
  if (surface !== "chat" && surface !== "terminal") return undefined;
  const expected = sessionRuntimeFor(id, surface);
  if (runtime !== expected) return undefined;
  return {
    id,
    name,
    ...(typeof version === "string" ? { version } : {}),
    installed,
    runtime: expected,
    surface,
  };
}

export function parseRemoteStartableAgents(value: unknown): RemoteStartableAgent[] | null {
  if (!Array.isArray(value)) return null;
  return value.flatMap((row) => startableAgent(row) ?? []);
}
