import type { AgentSession, GoalSnapshot } from "../../shared/agent-contract.js";

export const GOAL_POLL_RUNNING_MS = 4_000;
export const GOAL_POLL_IDLE_MS = 10_000;
export const GOAL_POLL_DISABLED_MS = 30_000;

export function goalPollDelay(
  goal: GoalSnapshot,
  status: AgentSession["status"] | undefined,
): number {
  if (!goal.enabled && !goal.progress?.workflows.length) return GOAL_POLL_DISABLED_MS;
  return status === "running" ? GOAL_POLL_RUNNING_MS : GOAL_POLL_IDLE_MS;
}
