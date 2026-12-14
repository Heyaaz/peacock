import { capabilitiesOf } from "./agent-contract.js";
import type { AgentSession } from "./agent-contract.js";


export type DiffScope = "all" | "turn";

export function parseDiffScope(value: unknown): DiffScope {
  if (value === "all" || value === "turn") return value;
  throw new Error("Diff scope must be all or turn");
}

export type TurnDiffReason =
  | "no-turn"
  | "unsupported"
  | "not-git"
  | "too-large"
  | "failed"
  | "lost";

export type TurnDiffState =
  | { state: "ready";  startedAt: string }
  | { state: "unavailable"; reason: TurnDiffReason; detail?: string };

export const TURN_DIFF_INDEX_LIMIT_BYTES = 16 * 1024 * 1024;
export const TURN_DIFF_UNTRACKED_LIMIT = 5000;

export function supportsTurnDiff(
  session: Pick<AgentSession, "agentKind" | "runtime" | "capabilities" | "workspace">,
): boolean {
  if (session.agentKind === "codex" || session.agentKind === "antigravity" || session.agentKind === "shell") return false;
  return capabilitiesOf(session).git && session.workspace.trim() !== "";
}
