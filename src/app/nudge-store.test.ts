/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STAR_ON_GITHUB } from "./nudge-rules";
import {
  dismissNudge,
  forgetNudgeState,
  getNudgeSnapshot,
  noteNudgeActiveDay,
  noteNudgeError,
  noteNudgeWin,
  setNudgesEnabled,
  subscribeNudges,
} from "./nudge-store";

const DAY = 86_400_000;
const START = Date.parse("2026-12-01T12:00:00Z");

/** Three separate days of use, the star nudge's bar. */
function useAppOnThreeDays(): void {
  for (let day = 0; day < 3; day += 1) noteNudgeActiveDay(START + day * DAY);
}

beforeEach(() => {
  window.localStorage.clear();
  forgetNudgeState();
});

afterEach(() => {
  window.localStorage.clear();
  forgetNudgeState();
});

describe("noteNudgeWin", () => {
  it("brings the star nudge up on a win once the app was used on three days", () => {
    useAppOnThreeDays();
    expect(getNudgeSnapshot().armed).toBeNull();

    noteNudgeWin("result_copied", START + 3 * DAY);

    expect(getNudgeSnapshot().armed).toBe(STAR_ON_GITHUB);
  });

  it("does not ask a new person who has used the app on fewer days", () => {
    noteNudgeActiveDay(START);
    noteNudgeWin("task_finished", START + DAY);
    // The win itself is a day of use: two days so far.
    expect(getNudgeSnapshot().activeDays).toHaveLength(2);
    expect(getNudgeSnapshot().armed).toBeNull();

    noteNudgeWin("automation_succeeded", START + 2 * DAY);
    expect(getNudgeSnapshot().armed).toBe(STAR_ON_GITHUB);
  });

  it("stays up until it is answered", () => {
    useAppOnThreeDays();
    noteNudgeWin("result_copied", START + 3 * DAY);
    noteNudgeWin("task_finished", START + 3 * DAY + 60 * 60_000);
    expect(getNudgeSnapshot().armed).toBe(STAR_ON_GITHUB);
  });

  it("is off when the person turned nudges off", () => {
    useAppOnThreeDays();
    setNudgesEnabled(false);
    noteNudgeWin("result_copied", START + 3 * DAY);
    expect(getNudgeSnapshot().armed).toBeNull();
  });
});

describe("noteNudgeError", () => {
  it("takes the nudge back, and a later win brings it up again", () => {
    useAppOnThreeDays();
    noteNudgeWin("result_copied", START + 3 * DAY);
    noteNudgeError();
    expect(getNudgeSnapshot().armed).toBeNull();
    expect(getNudgeSnapshot().dismissed).toEqual([]);

    noteNudgeWin("task_finished", START + 3 * DAY + 1);
    expect(getNudgeSnapshot().armed).toBe(STAR_ON_GITHUB);
  });

  it("does nothing when no nudge is up", () => {
    const before = getNudgeSnapshot();
    noteNudgeError();
    expect(getNudgeSnapshot()).toBe(before);
  });
});

describe("dismissNudge", () => {
  it("saves the answer, takes the card down and never brings it back", () => {
    useAppOnThreeDays();
    noteNudgeWin("result_copied", START + 3 * DAY);

    dismissNudge(STAR_ON_GITHUB);

    expect(getNudgeSnapshot().armed).toBeNull();
    expect(getNudgeSnapshot().dismissed).toEqual([STAR_ON_GITHUB]);
    noteNudgeWin("result_copied", START + 4 * DAY);
    expect(getNudgeSnapshot().armed).toBeNull();
  });

  it("is still answered after a reload", () => {
    useAppOnThreeDays();
    noteNudgeWin("result_copied", START + 3 * DAY);
    dismissNudge(STAR_ON_GITHUB);

    forgetNudgeState();

    expect(getNudgeSnapshot().dismissed).toEqual([STAR_ON_GITHUB]);
    // Three days of use, and the day of the win.
    expect(getNudgeSnapshot().activeDays).toHaveLength(4);
    noteNudgeWin("result_copied", START + 5 * DAY);
    expect(getNudgeSnapshot().armed).toBeNull();
  });
});

describe("setNudgesEnabled", () => {
  it("takes an armed card down when switched off and keeps the choice", () => {
    useAppOnThreeDays();
    noteNudgeWin("result_copied", START + 3 * DAY);

    setNudgesEnabled(false);
    expect(getNudgeSnapshot()).toMatchObject({ enabled: false, armed: null });

    forgetNudgeState();
    expect(getNudgeSnapshot().enabled).toBe(false);

    setNudgesEnabled(true);
    forgetNudgeState();
    expect(getNudgeSnapshot().enabled).toBe(true);
  });
});

describe("storage that cannot be used", () => {
  it("falls back to what this page remembers", () => {
    const original = window.localStorage;
    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new Error("denied");
      },
    });
    try {
      forgetNudgeState();
      expect(getNudgeSnapshot()).toMatchObject({ enabled: true, dismissed: [], armed: null });
      dismissNudge(STAR_ON_GITHUB);
      expect(getNudgeSnapshot().dismissed).toEqual([STAR_ON_GITHUB]);
    } finally {
      Object.defineProperty(window, "localStorage", { configurable: true, value: original });
    }
  });
});

describe("subscribeNudges", () => {
  it("tells listeners about each change and stops after unsubscribing", () => {
    let calls = 0;
    const stop = subscribeNudges(() => {
      calls += 1;
    });
    noteNudgeActiveDay(START);
    expect(calls).toBe(1);
    stop();
    noteNudgeActiveDay(START + DAY);
    expect(calls).toBe(1);
  });

  it("follows an answer given in another window", () => {
    useAppOnThreeDays();
    noteNudgeWin("result_copied", START + 3 * DAY);
    let calls = 0;
    const stop = subscribeNudges(() => {
      calls += 1;
    });
    try {
      window.localStorage.setItem("peacock.nudges.dismissed", JSON.stringify([STAR_ON_GITHUB]));
      window.dispatchEvent(new StorageEvent("storage", { key: "peacock.nudges.dismissed" }));
      expect(calls).toBe(1);
      expect(getNudgeSnapshot().dismissed).toEqual([STAR_ON_GITHUB]);
      expect(getNudgeSnapshot().armed).toBeNull();
    } finally {
      stop();
    }
  });
});
