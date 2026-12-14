import type { AgentKindId, NewSessionChoice } from "../../shared/agent-contract";
import { agentCatalogEntry } from "../../shared/agent-catalog";
import type { AgentAvailability } from "../../shared/terminal-ipc";

export const DEFAULT_AGENT_ORDER: readonly AgentKindId[] = ["claude", "omp", "codex", "antigravity", "gjc"];

export function initialAgent(agents: readonly AgentAvailability[], choice: NewSessionChoice | undefined): AgentKindId {
  const installed = (id: AgentKindId) => agents.some((agent) => agent.id === id && agent.installed);
  if (choice && installed(choice.agentKind)) return choice.agentKind;
  return DEFAULT_AGENT_ORDER.find(installed) ?? (installed("shell") ? "shell" : "gjc");
}

export function initialChoice(agents: readonly AgentAvailability[], choice: NewSessionChoice | undefined): NewSessionChoice {
  const agentKind = initialAgent(agents, choice);
  const entry = agentCatalogEntry(agentKind);
  return {
    agentKind,
    surface:
      choice?.agentKind === agentKind && entry.surfaces.includes(choice.surface)
        ? choice.surface
        : entry.defaultSurface,
  };
}
