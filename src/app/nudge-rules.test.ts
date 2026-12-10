import { describe, expect, it } from "vitest";
import {
  createTurnClock,
  dueNudge,
  isLongTask,
  isNudgeDue,
  LONG_TASK_MS,
  MAX_DISMISSED_NOTICES,
  parseActiveDays,
  parseDismissed,
  STAR_NUDGE_RULE,
  STAR_ON_GITHUB,
  utcDay,
  withActiveDay,
  withDismissed,
} from "./nudge-rules";

const DAYS = ["2026-12-01", "2026-12-02", "2026-12-03"];

function due(overrides: Partial<Parameters<typeof isNudgeDue>[0]> = {}) {
  return isNudgeDue({
    id: STAR_ON_GITHUB,
    moment: "result_copied",
    enabled: true,
    dismissed: [],
    activeDays: DAYS,
    ...overrides,
  });
}

describe("isNudgeDue", () => {
  it("is due for a person who used the app on enough days and has not answered", () => {
    expect(STAR_NUDGE_RULE.daysActive).toBe(3);
    expect(due()).toBe(true);
  });

  it("waits for enough separate days", () => {
    expect(due({ activeDays: DAYS.slice(0, 2) })).toBe(false);
    expect(due({ activeDays: [] })).toBe(false);
  });

  it("never comes back once answered, whichever way", () => {
    expect(due({ dismissed: [STAR_ON_GITHUB] })).toBe(false);
    expect(due({ dismissed: ["something-else"] })).toBe(true);
  });

  it("stays away when the person turned nudges off", () => {
    expect(due({ enabled: false })).toBe(false);
  });

  it("knows no nudge it was not given a rule for", () => {
    expect(due({ id: "feedback-request" })).toBe(false);
  });

  it("follows every kind of win", () => {
    for (const moment of ["result_copied", "automation_succeeded", "task_finished"] as const)
      expect(due({ moment })).toBe(true);
  });
});

describe("dueNudge", () => {
  it("names the first nudge that is due, or none", () => {
    const base = { moment: "task_finished", enabled: true, activeDays: DAYS } as const;
    expect(dueNudge({ ...base, dismissed: [] })).toBe(STAR_ON_GITHUB);
    expect(dueNudge({ ...base, dismissed: [STAR_ON_GITHUB] })).toBeNull();
  });
});

describe("active days", () => {
  const NOON = Date.parse("2026-12-10T12:00:00Z");

  it("counts UTC calendar days", () => {
    expect(utcDay(Date.parse("2026-12-10T23:59:59Z"))).toBe("2026-12-10");
    expect(utcDay(Date.parse("2026-12-11T00:00:00Z"))).toBe("2026-12-11");
  });

  it("adds today once and keeps the list ordered", () => {
    const once = withActiveDay(["2026-12-12", "2026-12-01"], NOON);
    expect(once).toEqual(["2026-12-01", "2026-12-10", "2026-12-12"]);
    expect(withActiveDay(once, NOON)).toBe(once);
  });

  it("keeps only the newest days", () => {
    const many = Array.from({ length: 40 }, (_, index) =>
      utcDay(Date.parse("2026-01-01T00:00:00Z") + index * 86_400_000),
    );
    const next = withActiveDay(many, NOON);
    expect(next).toHaveLength(30);
    expect(next.at(-1)).toBe("2026-12-10");
  });

  it("reads a stored list and drops anything that is not a day", () => {
    expect(
      parseActiveDays(JSON.stringify(["2026-12-01", "yesterday", 3, "2026-12-02"])),
    ).toEqual(["2026-12-01", "2026-12-02"]);
    expect(parseActiveDays("not json")).toEqual([]);
    expect(parseActiveDays(null)).toEqual([]);
    expect(parseActiveDays('{"a":1}')).toEqual([]);
  });
});

describe("dismissed notices", () => {
  it("saves an id once and refuses what is not an id", () => {
    const saved = withDismissed([], STAR_ON_GITHUB);
    expect(saved).toEqual([STAR_ON_GITHUB]);
    expect(withDismissed(saved, STAR_ON_GITHUB)).toBe(saved);
    expect(withDismissed(saved, "Not An Id")).toBe(saved);
  });

  it("keeps the newest ids when the list is full", () => {
    let list: readonly string[] = [];
    for (let index = 0; index < MAX_DISMISSED_NOTICES + 3; index += 1)
      list = withDismissed(list, `notice-${index}`);
    expect(list).toHaveLength(MAX_DISMISSED_NOTICES);
    expect(list.at(-1)).toBe(`notice-${MAX_DISMISSED_NOTICES + 2}`);
  });

  it("reads a stored list defensively", () => {
    expect(parseDismissed(JSON.stringify([STAR_ON_GITHUB, 5, "Bad Id"]))).toEqual([
      STAR_ON_GITHUB,
    ]);
    expect(parseDismissed("{")).toEqual([]);
    expect(parseDismissed(undefined)).toEqual([]);
  });
});

describe("isLongTask", () => {
  it("is a turn of at least LONG_TASK_MS", () => {
    expect(isLongTask(LONG_TASK_MS - 1)).toBe(false);
    expect(isLongTask(LONG_TASK_MS)).toBe(true);
    expect(isLongTask(undefined)).toBe(false);
  });
});

describe("createTurnClock", () => {
  type Status = "idle" | "running" | "waiting" | "failed" | "starting";
  const row = (status: Status, turnStartedAtMs?: number) => ({
    id: "s",
    status,
    liveStatus: turnStartedAtMs === undefined ? undefined : { turnStartedAtMs },
  });

  it("measures a turn from when it was first seen running to its completion", () => {
    const clock = createTurnClock();
    expect(clock.observe(row("running"), 1_000)).toBe("started");
    expect(clock.observe(row("running"), 2_000)).toBeUndefined();
    expect(clock.observe(row("idle"), 601_000)).toBeUndefined();
    expect(clock.elapsed("s", 601_500)).toBe(600_000);
  });

  it("measures a completion heard before the idle row is seen", () => {
    const clock = createTurnClock();
    clock.observe(row("running"), 1_000);
    expect(clock.elapsed("s", 301_000)).toBe(300_000);
  });

  it("reads each turn once", () => {
    const clock = createTurnClock();
    clock.observe(row("running"), 0);
    clock.observe(row("idle"), 400_000);
    expect(clock.elapsed("s", 400_100)).toBe(400_000);
    expect(clock.elapsed("s", 400_200)).toBeUndefined();
  });

  it("prefers the runtime's own start of the turn", () => {
    const clock = createTurnClock();
    clock.observe(row("running", 5_000), 50_000);
    clock.observe(row("idle"), 65_000);
    expect(clock.elapsed("s", 65_000)).toBe(60_000);
  });

  it("keeps a wait for approval inside the turn", () => {
    const clock = createTurnClock();
    clock.observe(row("running"), 0);
    expect(clock.observe(row("waiting"), 10_000)).toBeUndefined();
    expect(clock.observe(row("running"), 20_000)).toBeUndefined();
    clock.observe(row("idle"), 30_000);
    expect(clock.elapsed("s", 30_000)).toBe(30_000);
  });

  it("reports a turn that ended failed, not a session first seen failed", () => {
    const clock = createTurnClock();
    expect(clock.observe(row("failed"), 0)).toBeUndefined();
    clock.observe(row("running"), 1_000);
    expect(clock.observe(row("failed"), 2_000)).toBe("failed");
  });

  it("knows nothing of a turn it never saw start, or one that ended long ago", () => {
    const clock = createTurnClock();
    expect(clock.elapsed("s", 0)).toBeUndefined();
    clock.observe(row("running"), 0);
    clock.observe(row("idle"), 400_000);
    expect(clock.elapsed("s", 400_000 + 31_000)).toBeUndefined();
  });

  it("starts a new measure for each turn", () => {
    const clock = createTurnClock();
    clock.observe(row("running"), 0);
    clock.observe(row("idle"), 400_000);
    clock.elapsed("s", 400_000);
    clock.observe(row("running"), 500_000);
    clock.observe(row("idle"), 560_000);
    expect(clock.elapsed("s", 560_000)).toBe(60_000);
  });
});
