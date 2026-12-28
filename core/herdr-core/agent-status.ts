import type { SessionStatus } from "../../shared/agent-contract.js";

export interface TerminalFacts {
  state: string;
  reported: boolean;
  status: { state: string; kind?: string | null; msg?: string; id?: string } | null;
  exitCode?: number | null;
  reason?: string | null;
  signal?: number | null;
}

export type ActivityCategory = "completed" | "permission" | "failed";

function endedCleanly(facts: TerminalFacts): boolean {
  if (facts.reason === "killed" || facts.reason === "server_stop" || facts.reason === "stopped_by_restart") return true;
  return facts.reason === "exited" ? facts.exitCode === 0 : facts.exitCode === 0 && !facts.signal;
}

export function sessionStatusOf(facts: TerminalFacts | undefined, previous: SessionStatus = "idle"): SessionStatus {
  if (!facts) return "idle";
  if (facts.state === "finished") return endedCleanly(facts) ? "idle" : "failed";
  if (!facts.reported) return "unknown";
  switch (facts.status?.state) {
    case undefined:
      return previous;
    case "working":
      return "running";
    case "blocked":
      return "waiting";
    case "idle":
    case "done":
      return "idle";
    case "error":
      return "failed";
    default:
      return "unknown";
  }
}

export function activityOf(previous: TerminalFacts | undefined, next: TerminalFacts): ActivityCategory | undefined {
  if (next.state === "finished") {
    if (previous?.state === "finished") return undefined;
    return endedCleanly(next) ? undefined : "failed";
  }
  const was = previous?.state === "live" ? previous.status?.state : undefined;
  const now = next.status?.state;
  if (now === was) return undefined;
  if (now === "done") return "completed";
  if (now === "blocked") return "permission";
  if (now === "error") return "failed";
  return undefined;
}

export function factsOfTerminal(terminal: {
  state?: string;
  reported?: boolean;
  status?: { state: string; kind?: string | null; msg?: string; id?: string } | null;
  exit_code?: number | null;
  reason?: string | null;
  signal?: number | null;
}): TerminalFacts {
  return {
    state: terminal.state ?? "live",
    reported: terminal.reported === true,
    status: terminal.status ?? null,
    exitCode: terminal.exit_code ?? null,
    reason: terminal.reason ?? null,
    signal: terminal.signal ?? null,
  };
}
