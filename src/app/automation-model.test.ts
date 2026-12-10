import { afterEach, describe, expect, it } from "vitest";
import type { Automation, AutomationRun } from "../../shared/automation-ipc";
import { setLanguageMode } from "../i18n";
import {
  AUTOMATION_RUN_STALE_MS,
  band,
  disabledReasonText,
  rowFact,
  sortedAutomations,
  stepLimitText,
} from "./automation-model";

afterEach(() => setLanguageMode("ko"));

describe("disabledReasonText", () => {
  it("says the automation was switched off after ten failures in a row", () => {
    expect(disabledReasonText("consecutive-failures")).toBe("10번 연속 실패해 껐습니다");
    setLanguageMode("en");
    expect(disabledReasonText("consecutive-failures")).toBe("Switched off after 10 failures in a row");
  });
});

describe("stepLimitText", () => {
  it("says the limit is not supported while the CLI cannot enforce it", () => {
    expect(stepLimitText({ max: 100, enforced: false })).toBe("스텝 상한 100 · 상한 미지원");
    expect(stepLimitText({ max: 100, enforced: true })).toBe("스텝 상한 100");
    setLanguageMode("en");
    expect(stepLimitText({ max: 30, enforced: false })).toBe("Step limit 30 · limit not supported");
    expect(stepLimitText({ max: 30, enforced: true })).toBe("Step limit 30");
  });
});

const NOW = Date.parse("2026-10-29T12:00:00Z");
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const label = (iso: string) => `@${iso}`;

function automation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: "auto-1",
    name: "Nightly triage",
    prompt: "triage",
    workspace: "/work/beta",
    schedule: { kind: "daily", time: "09:00" },
    enabled: true,
    worktree: true,
    createdAt: "2026-10-01T00:00:00Z",
    updatedAt: "2026-10-01T00:00:00Z",
    nextRunAt: "2026-10-30T09:00:00Z",
    ...overrides,
  };
}

function run(overrides: Partial<AutomationRun> = {}): AutomationRun {
  return {
    id: "run-1",
    automationId: "auto-1",
    status: "completed",
    startedAt: at(60),
    finishedAt: at(55),
    exitCode: 0,
    output: "",
    error: "",
    ...overrides,
  };
}

describe("rowFact", () => {
  it("says when it runs next for an automation that is on and healthy", () => {
    const fact = rowFact(automation(), [run()], NOW, label);
    expect(fact).toEqual({ kind: "next", text: "다음 실행 @2026-10-30T09:00:00Z", tone: "normal" });
    setLanguageMode("en");
    expect(rowFact(automation(), [], NOW, label).text).toBe("Next run @2026-10-30T09:00:00Z");
  });

  it("puts a running run before everything else", () => {
    const failing = [run({ id: "old", status: "failed", startedAt: at(300) }), run({ id: "live", status: "running", startedAt: at(5), finishedAt: null })];
    expect(rowFact(automation({ enabled: false, disabledReason: "consecutive-failures" }), failing, NOW, label)).toMatchObject({ kind: "running", tone: "running", text: "실행 중" });
  });

  it("ignores a running record that outlived any timeout", () => {
    const stale = run({ status: "running", startedAt: new Date(NOW - AUTOMATION_RUN_STALE_MS - 1).toISOString(), finishedAt: null });
    expect(rowFact(automation(), [stale], NOW, label).kind).toBe("next");
    const unreadable = run({ status: "running", startedAt: "not a date", finishedAt: null });
    expect(rowFact(automation(), [unreadable], NOW, label).kind).toBe("next");
  });

  it("shows a failed last run in amber before off or the next run", () => {
    expect(rowFact(automation(), [run({ status: "failed" })], NOW, label)).toEqual({ kind: "failed", text: "지난번 실행 실패", tone: "warning" });
    // A failure outranks being switched off by the user.
    expect(rowFact(automation({ enabled: false, nextRunAt: null }), [run({ status: "failed" })], NOW, label).kind).toBe("failed");
  });

  it("judges by the newest finished run, not by array order or skipped runs", () => {
    const runs = [
      run({ id: "recovered", status: "completed", startedAt: at(10) }),
      run({ id: "broken", status: "failed", startedAt: at(120) }),
      run({ id: "skipped", status: "skipped", startedAt: at(1) }),
    ];
    expect(rowFact(automation(), runs, NOW, label).kind).toBe("next");
    expect(rowFact(automation(), runs.slice().reverse(), NOW, label).kind).toBe("next");
    const brokenAgain = [...runs, run({ id: "again", status: "failed", startedAt: at(2) })];
    expect(rowFact(automation(), brokenAgain, NOW, label).kind).toBe("failed");
    // Runs of another automation say nothing about this one.
    expect(rowFact(automation(), [run({ automationId: "other", status: "failed" })], NOW, label).kind).toBe("next");
  });

  it("names the failure streak that switched it off instead of the last failure", () => {
    const off = automation({ enabled: false, nextRunAt: null, disabledReason: "consecutive-failures", consecutiveFailures: 10 });
    expect(rowFact(off, [run({ status: "failed" })], NOW, label)).toEqual({ kind: "disabled", text: "10번 연속 실패해 껐습니다", tone: "warning" });
  });

  it("dims an automation that is off and has nothing wrong", () => {
    expect(rowFact(automation({ enabled: false, nextRunAt: null }), [run()], NOW, label)).toEqual({ kind: "off", text: "꺼짐", tone: "muted" });
  });

  it("says there is no start for one that is on but has no next run", () => {
    expect(rowFact(automation({ nextRunAt: null }), [], NOW, label)).toEqual({ kind: "no-start", text: "예약 없음", tone: "normal" });
    expect(rowFact(automation({ nextRunAt: "garbage" }), [], NOW, label).kind).toBe("no-start");
  });
});

describe("sortedAutomations", () => {
  const items = {
    running: automation({ id: "running", enabled: false, nextRunAt: null }),
    warning: automation({ id: "warning" }),
    soon: automation({ id: "soon", nextRunAt: "2026-10-30T08:00:00Z" }),
    later: automation({ id: "later", nextRunAt: "2026-10-31T08:00:00Z" }),
    noStart: automation({ id: "noStart", nextRunAt: null }),
    off: automation({ id: "off", enabled: false, nextRunAt: null }),
  };
  const runs = [
    run({ id: "r1", automationId: "running", status: "running", startedAt: at(2), finishedAt: null }),
    run({ id: "r2", automationId: "warning", status: "failed" }),
  ];

  it("orders running, warning, on by next run, on without a start, then off", () => {
    const shuffled = [items.off, items.later, items.noStart, items.warning, items.soon, items.running];
    expect(sortedAutomations(shuffled, runs, NOW).map((item) => item.id)).toEqual(["running", "warning", "soon", "later", "noStart", "off"]);
    expect(Object.values(items).map((item) => band(item, runs, NOW))).toEqual([0, 1, 2, 2, 3, 4]);
  });

  it("keeps the incoming order for ties and does not modify its input", () => {
    const first = automation({ id: "a", nextRunAt: "2026-10-30T09:00:00Z" });
    const second = automation({ id: "b", nextRunAt: "2026-10-30T09:00:00Z" });
    const offA = automation({ id: "c", enabled: false });
    const offB = automation({ id: "d", enabled: false });
    const input = [offA, second, offB, first];
    expect(sortedAutomations(input, [], NOW).map((item) => item.id)).toEqual(["b", "a", "c", "d"]);
    expect(input.map((item) => item.id)).toEqual(["c", "b", "d", "a"]);
  });

  it("counts a switched-off automation as a warning until it is turned back on", () => {
    const tired = automation({ id: "tired", enabled: false, nextRunAt: null, disabledReason: "consecutive-failures" });
    expect(sortedAutomations([items.soon, items.off, tired], [], NOW).map((item) => item.id)).toEqual(["tired", "soon", "off"]);
  });
});
