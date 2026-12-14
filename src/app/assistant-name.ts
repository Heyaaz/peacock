import { createContext } from "react";
import type { AgentKindId } from "../../shared/agent-contract";

export const AssistantNameContext = createContext("");

export const AssistantAgentKindContext = createContext<AgentKindId | null>(null);
