import { describe, expect, it } from "vitest";
import {
  nextRepeatedCallGuard,
  type RepeatedCallGuardInput,
  type RepeatedCallGuardState,
} from "./repeated-call-guard";

const running: RepeatedCallGuardInput = {
  runId: 1,
  repeated: true,
  live: true,
  status: "running",
  canIntervene: true,
  hasQueue: false,
};

const nudged: RepeatedCallGuardState = { runId: 1, phase: "nudged", sawClear: false };

describe("nextRepeatedCallGuard", () => {
  it("nudges once when a live chat turn starts repeating", () => {
    expect(nextRepeatedCallGuard(undefined, running)).toEqual({
      state: { runId: 1, phase: "nudged", sawClear: false },
      action: "nudge",
    });
  });

  it("does not nudge a terminal, a read-only view, an idle transcript or a queued turn", () => {
    for (const input of [
      { ...running, canIntervene: false },
      { ...running, live: false },
      { ...running, repeated: false },
      { ...running, hasQueue: true },
    ]) {
      expect(nextRepeatedCallGuard(undefined, input)).toEqual({ state: undefined, action: null });
    }
  });

  it("waits for the nudge to clear the repeated run before it can stop", () => {
    expect(nextRepeatedCallGuard(nudged, running)).toEqual({ state: nudged, action: null });
    const cleared = nextRepeatedCallGuard(nudged, { ...running, repeated: false });
    expect(cleared).toEqual({
      state: { runId: 1, phase: "nudged", sawClear: true },
      action: null,
    });
    expect(nextRepeatedCallGuard(cleared.state, running)).toEqual({
      state: { runId: 1, phase: "stopping", sawClear: true },
      action: "stop",
    });
  });

  it("does not stop for a queue that arrived after the nudge", () => {
    const cleared = { runId: 1, phase: "nudged", sawClear: true } as const;
    expect(nextRepeatedCallGuard(cleared, { ...running, hasQueue: true })).toEqual({
      state: cleared,
      action: null,
    });
  });

  it("asks for the summary once the stop reaches idle, even across a run revision", () => {
    const stopping: RepeatedCallGuardState = { runId: 1, phase: "stopping", sawClear: true };
    expect(nextRepeatedCallGuard(stopping, { ...running, status: "running" })).toEqual({
      state: stopping,
      action: null,
    });
    expect(
      nextRepeatedCallGuard(stopping, {
        ...running,
        runId: 2,
        repeated: false,
        live: false,
        status: "idle",
      }),
    ).toEqual({
      state: { runId: 1, phase: "stopped", sawClear: true },
      action: "summary",
    });
  });

  it("starts a fresh nudge for a later run, and does not repeat a stopped run", () => {
    const stopped: RepeatedCallGuardState = { runId: 1, phase: "stopped", sawClear: true };
    expect(nextRepeatedCallGuard(stopped, running)).toEqual({ state: stopped, action: null });
    expect(nextRepeatedCallGuard(stopped, { ...running, runId: 2 })).toEqual({
      state: { runId: 2, phase: "nudged", sawClear: false },
      action: "nudge",
    });
  });
});
