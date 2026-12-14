/**
 * What Peacock does when a chat agent repeats one call with one result.
 *
 * OpenBot tells the agent once, then stops the turn and asks for a summary if the
 * same call continues (docs/using-openbot.md, "When a Bot goes round in circles").
 * This is the small state machine behind that: a nudge for each run, then one
 * stop, then one summary request. It is pure so the order can be tested without
 * a transcript or a runtime.
 */

export interface RepeatedCallGuardState {
  runId: number;
  phase: "nudged" | "stopping" | "stopped";
  sawClear: boolean;
}

export interface RepeatedCallGuardInput {
  runId: number;
  repeated: boolean;
  live: boolean;
  status: "starting" | "idle" | "running" | "waiting" | "failed" | "unknown";
  canIntervene: boolean;
  hasQueue: boolean;
}

export type RepeatedCallGuardAction = "nudge" | "stop" | "summary" | null;

export interface RepeatedCallGuardResult {
  state: RepeatedCallGuardState | undefined;
  action: RepeatedCallGuardAction;
}

const IDLE: RepeatedCallGuardResult = { state: undefined, action: null };

export function nextRepeatedCallGuard(
  state: RepeatedCallGuardState | undefined,
  input: RepeatedCallGuardInput,
): RepeatedCallGuardResult {
  if (!input.canIntervene) return IDLE;
  if (state?.phase === "stopping") {
    if (input.status !== "idle") return { state, action: null };
    return { state: { ...state, phase: "stopped" }, action: "summary" };
  }
  if (!state || state.runId !== input.runId) {
    if (!input.live || !input.repeated || input.hasQueue) return IDLE;
    return {
      state: { runId: input.runId, phase: "nudged", sawClear: false },
      action: "nudge",
    };
  }
  if (state.phase === "stopped") return { state, action: null };
  if (!input.live) return IDLE;
  if (!input.repeated) {
    return state.sawClear ? { state, action: null } : { state: { ...state, sawClear: true }, action: null };
  }
  if (!state.sawClear || input.hasQueue) return { state, action: null };
  return { state: { ...state, phase: "stopping" }, action: "stop" };
}
