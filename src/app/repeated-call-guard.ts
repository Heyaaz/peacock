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
  /** The run this guard belongs to; a new run gets a fresh nudge. */
  runId: number;
  phase: "nudged" | "stopping" | "stopped";
  /** The nudge reached the transcript, so the detector had to start over. */
  sawClear: boolean;
}

export interface RepeatedCallGuardInput {
  runId: number;
  /** The detector currently sees the same call and result at the end of the turn. */
  repeated: boolean;
  /** The turn is running: an idle transcript's old repeats are not a live loop. */
  live: boolean;
  /** The session's runtime status, for the summary after the stop. */
  status: "starting" | "idle" | "running" | "waiting" | "failed" | "unknown";
  /** A chat runtime with send and cancel, not a terminal or a read-only device. */
  canIntervene: boolean;
  /** Work is already waiting; the guard must not jump ahead of it. */
  hasQueue: boolean;
}

export type RepeatedCallGuardAction = "nudge" | "stop" | "summary" | null;

export interface RepeatedCallGuardResult {
  state: RepeatedCallGuardState | undefined;
  action: RepeatedCallGuardAction;
}

const IDLE: RepeatedCallGuardResult = { state: undefined, action: null };

/**
 * The next action for one session. `state` is what the previous call returned;
 * `undefined` means this run has not been nudged yet.
 */
export function nextRepeatedCallGuard(
  state: RepeatedCallGuardState | undefined,
  input: RepeatedCallGuardInput,
): RepeatedCallGuardResult {
  if (!input.canIntervene) return IDLE;
  // A stop already asked for must finish even when the cancel moves the session
  // to a new run revision.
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
  // The turn ended before the nudge could be recorded: nothing to stop.
  if (!input.live) return IDLE;
  if (!input.repeated) {
    return state.sawClear ? { state, action: null } : { state: { ...state, sawClear: true }, action: null };
  }
  if (!state.sawClear || input.hasQueue) return { state, action: null };
  return { state: { ...state, phase: "stopping" }, action: "stop" };
}
