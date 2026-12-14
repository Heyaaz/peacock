import type { AgentKindId } from "./agent-contract.js";
import type { AgentLaunchOptions } from "./agent-launch.js";
import type { ParallelAgentOption, ParallelGroup } from "./parallel-run.js";

export interface ParallelStartInput {
  title: string;
  workspace: string;
  prompt: string;
  branch?: string;
  presets: string[];
  agentKind?: AgentKindId;
  launch?: Omit<AgentLaunchOptions, "model">;
}

export const PARALLEL_IPC = {
  list: "agent-control:parallel:list",
  agents: "agent-control:parallel:agents",
  start: "agent-control:parallel:start",
  adopt: "agent-control:parallel:adopt",
  discard: "agent-control:parallel:discard",
  cleanup: "agent-control:parallel:cleanup",
  changed: "agent-control:parallel:changed",
} as const;

export interface ParallelDesktopBridge {
  list(): Promise<ParallelGroup[]>;
  agents(): Promise<ParallelAgentOption[]>;
  start(input: ParallelStartInput): Promise<ParallelGroup>;
  adopt(groupId: string, attemptId: string): Promise<ParallelGroup>;
  discard(groupId: string): Promise<ParallelGroup>;
  cleanup(groupId: string): Promise<ParallelGroup>;
  onChanged(listener: (groups: ParallelGroup[]) => void): () => void;
}
