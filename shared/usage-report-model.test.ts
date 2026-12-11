import { afterEach, describe, expect, it } from "vitest";
import {
  addDays,
  axisTicks,
  bucketStart,
  buildUsageReport,
  csvCell,
  defaultUsageInterval,
  distinctGroupNames,
  emptyUsageTotals,
  groupDisplay,
  localDay,
  toCsv,
  usageChartModel,
  usagePeriodSpans,
  usageRangeBounds,
  usageRangeDays,
  usageReportCsvRows,
  usageReportFilename,
  type UsageDayRow,
} from "./usage-report-model.js";
import type { UsageReportQuery } from "./usage-report.js";

const originalZone = process.env.TZ;
afterEach(() => {
  if (originalZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalZone;
});

function inZone(zone: string): void {
  process.env.TZ = zone;
}

/** Friday 2026-12-11, midday where the machine is. */
const now = (): Date => new Date(2026, 11, 11, 12, 0, 0);

function row(day: string, key: string, tokens: number, extra: Partial<UsageDayRow> = {}): UsageDayRow {
  return {
    day,
    key,
    name: key,
    ...emptyUsageTotals(),
    requests: 1,
    inputTokens: tokens,
    totalTokens: tokens,
    ...extra,
  };
}

describe("default interval", () => {
  it("opens a week or a month on days, a quarter on weeks, a year on months", () => {
    expect(defaultUsageInterval("7d")).toBe("day");
    expect(defaultUsageInterval("30d")).toBe("day");
    expect(defaultUsageInterval("90d")).toBe("week");
    expect(defaultUsageInterval("12m")).toBe("month");
  });
});

describe("range", () => {
  it("ends on today and counts today among its days", () => {
    expect(usageRangeDays("7d", now())).toEqual({ from: "2026-12-05", to: "2026-12-11" });
    expect(usageRangeDays("30d", now())).toEqual({ from: "2026-11-12", to: "2026-12-11" });
    expect(usageRangeDays("90d", now())).toEqual({ from: "2026-09-13", to: "2026-12-11" });
  });

  it("is twelve calendar months, this one among them", () => {
    expect(usageRangeDays("12m", now())).toEqual({ from: "2026-01-01", to: "2026-12-11" });
    expect(usageRangeDays("12m", new Date(2026, 1, 15))).toEqual({ from: "2025-03-01", to: "2026-02-15" });
    expect(usageRangeDays("12m", new Date(2026, 0, 10))).toEqual({ from: "2025-02-01", to: "2026-01-10" });
  });

  it("counts a day in the machine's zone, not in UTC", () => {
    const instant = new Date("2026-12-11T16:30:00Z");
    inZone("Asia/Seoul");
    expect(localDay(instant)).toBe("2026-12-12");
    expect(usageRangeDays("7d", instant).to).toBe("2026-12-12");
    inZone("America/Los_Angeles");
    expect(localDay(instant)).toBe("2026-12-11");
    expect(usageRangeDays("7d", instant)).toEqual({ from: "2026-12-05", to: "2026-12-11" });
  });

  it("covers instants from the first day's local midnight to the next day's after the last", () => {
    inZone("Asia/Seoul");
    const bounds = usageRangeBounds({ from: "2026-12-05", to: "2026-12-11" });
    expect(new Date(bounds.fromMs).toISOString()).toBe("2026-12-04T15:00:00.000Z");
    expect(new Date(bounds.toMs).toISOString()).toBe("2026-12-11T15:00:00.000Z");
  });

  it("stays on calendar days across a daylight-saving change", () => {
    inZone("America/Los_Angeles");
    // 2026-11-01 has 25 hours in Los Angeles
    const bounds = usageRangeBounds({ from: "2026-10-28", to: "2026-11-03" });
    expect(bounds.toMs - bounds.fromMs).toBe((7 * 24 + 1) * 3_600_000);
    expect(new Date(bounds.fromMs).getHours()).toBe(0);
    expect(new Date(bounds.toMs).getHours()).toBe(0);
  });
});

describe("periods", () => {
  it("starts weeks on Monday", () => {
    expect(bucketStart("2026-12-07", "week")).toBe("2026-12-07"); // Monday
    expect(bucketStart("2026-12-13", "week")).toBe("2026-12-07"); // Sunday
    expect(bucketStart("2026-12-14", "week")).toBe("2026-12-14"); // next Monday
    expect(bucketStart("2026-12-11", "month")).toBe("2026-12-01");
    expect(bucketStart("2026-12-11", "day")).toBe("2026-12-11");
  });

  it("cuts the first and last week to the range", () => {
    expect(usagePeriodSpans("2026-12-05", "2026-12-11", "week")).toEqual([
      { bucket: "2026-11-30", start: "2026-12-05", end: "2026-12-06" },
      { bucket: "2026-12-07", start: "2026-12-07", end: "2026-12-11" },
    ]);
  });

  it("ends a month on its last day, leap years included", () => {
    const months = usagePeriodSpans("2028-01-15", "2028-03-10", "month");
    expect(months.map((span) => [span.start, span.end])).toEqual([
      ["2028-01-15", "2028-01-31"],
      ["2028-02-01", "2028-02-29"],
      ["2028-03-01", "2028-03-10"],
    ]);
    expect(usagePeriodSpans("2026-02-01", "2026-03-01", "month")[0]?.end).toBe("2026-02-28");
  });

  it.each(["day", "week", "month"] as const)("tiles the range once by %s", (interval) => {
    const spans = usagePeriodSpans("2026-01-01", "2026-12-11", interval);
    const days = spans.flatMap((span) => {
      const covered: string[] = [];
      for (let day = span.start; day <= span.end; day = addDays(day, 1)) covered.push(day);
      return covered;
    });
    const expected: string[] = [];
    for (let day = "2026-01-01"; day <= "2026-12-11"; day = addDays(day, 1)) expected.push(day);
    expect(days).toEqual(expected);
  });

  it("has a period for every day even when nothing was requested", () => {
    const report = buildUsageReport([], { range: "7d", interval: "day", groupBy: "model" }, now());
    expect(report.periods).toHaveLength(7);
    expect(report.periods.every((period) => period.totals.requests === 0 && period.groups.length === 0)).toBe(true);
    expect(report.groups).toEqual([]);
  });
});

describe("report", () => {
  const query: UsageReportQuery = { range: "30d", interval: "week", groupBy: "model" };

  it("adds days into Monday-start weeks and keeps the range's totals", () => {
    const report = buildUsageReport(
      [
        row("2026-12-06", "a", 10, { cost: 1, failedRequests: 1 }), // Sunday of the week of 11-30
        row("2026-12-07", "a", 20, { cost: 2 }), // Monday
        row("2026-12-07", "b", 5, { cost: 0.5 }),
        row("2026-12-11", "a", 1, { cost: 0.25 }),
        row("2026-11-11", "a", 999), // before the range
        row("2026-12-12", "a", 999), // after it
      ],
      query,
      now(),
    );
    expect(report.from).toBe("2026-11-12");
    expect(report.to).toBe("2026-12-11");
    const byStart = new Map(report.periods.map((period) => [period.start, period]));
    expect(byStart.get("2026-11-30")?.totals).toMatchObject({ requests: 1, totalTokens: 10, failedRequests: 1 });
    expect(byStart.get("2026-12-07")?.totals).toMatchObject({ requests: 3, totalTokens: 26, cost: 2.75 });
    expect(report.totals).toMatchObject({ requests: 4, totalTokens: 36, failedRequests: 1, cost: 3.75 });
    expect(report.periods.reduce((sum, period) => sum + period.totals.totalTokens, 0)).toBe(36);
  });

  it("buckets by month", () => {
    const report = buildUsageReport(
      [row("2026-11-30", "a", 3), row("2026-12-01", "a", 4), row("2026-12-11", "b", 5)],
      { range: "12m", interval: "month", groupBy: "model" },
      now(),
    );
    expect(report.periods).toHaveLength(12);
    expect(report.periods.at(-1)).toMatchObject({ start: "2026-12-01", end: "2026-12-11" });
    expect(report.periods.at(-1)?.totals.totalTokens).toBe(9);
    expect(report.periods.at(-2)?.totals.totalTokens).toBe(3);
  });

  it("ranks groups by total tokens, then requests, then key", () => {
    const report = buildUsageReport(
      [
        row("2026-12-10", "small", 5),
        row("2026-12-10", "big", 50),
        row("2026-12-10", "tie-b", 20, { requests: 1 }),
        row("2026-12-10", "tie-a", 20, { requests: 1 }),
        row("2026-12-10", "tie-many", 20, { requests: 4 }),
      ],
      { range: "7d", interval: "day", groupBy: "model" },
      now(),
    );
    expect(report.groups.map((group) => group.key)).toEqual(["big", "tie-many", "tie-a", "tie-b", "small"]);
    expect(report.periods.at(-2)?.groups.map((group) => group.key)).toEqual(report.groups.map((group) => group.key));
  });

  it("names models, projects and agent roles", () => {
    expect(groupDisplay("model", "openai-codex/gpt-5.5", "gpt-5.5")).toEqual({
      name: "gpt-5.5",
      title: "openai-codex/gpt-5.5",
    });
    expect(groupDisplay("project", "/Users/me/pro/moa", "")).toEqual({ name: "moa", title: "/Users/me/pro/moa" });
    expect(groupDisplay("project", "/Users/me/pro/moa/", "")).toEqual({ name: "moa", title: "/Users/me/pro/moa/" });
    expect(groupDisplay("project", "C:\\work\\app", "")).toEqual({ name: "app", title: "C:\\work\\app" });
    expect(groupDisplay("project", "/", "")).toEqual({ name: "/", title: "/" });
    expect(groupDisplay("agent", "executor", "")).toEqual({ name: "executor" });
    expect(groupDisplay("agent", "default", "")).toEqual({ name: "default" });
  });

  it("applies the names to the report's groups", () => {
    const report = buildUsageReport(
      [row("2026-12-10", "/Users/me/pro/moa", 1), row("2026-12-10", "/Users/me/other/moa", 1)],
      { range: "7d", interval: "day", groupBy: "project" },
      now(),
    );
    expect(report.groups.map((group) => [group.name, group.title])).toEqual([
      ["other/moa", "/Users/me/other/moa"],
      ["pro/moa", "/Users/me/pro/moa"],
    ]);
  });
});

describe("chart", () => {
  function sevenGroups() {
    const rows = [
      row("2026-12-09", "g1", 700),
      row("2026-12-09", "g2", 600),
      row("2026-12-10", "g3", 500),
      row("2026-12-10", "g4", 400),
      row("2026-12-10", "g5", 300),
      row("2026-12-10", "g6", 200),
      row("2026-12-11", "g7", 100),
      row("2026-12-11", "g1", 50),
      row("2026-12-11", "idle", 0),
    ];
    return buildUsageReport(rows, { range: "7d", interval: "day", groupBy: "model" }, now());
  }

  it("names the five largest groups and draws the rest as one", () => {
    const model = usageChartModel(sevenGroups());
    expect(model.top.map((group) => group.key)).toEqual(["g1", "g2", "g3", "g4", "g5"]);
    expect(model.hasOther).toBe(true);
    const last = model.bars.at(-1);
    expect(last?.segments).toEqual([50, 0, 0, 0, 0]);
    expect(last?.other).toBe(100);
  });

  it("keeps every bar's pieces adding up to its period", () => {
    const report = sevenGroups();
    const model = usageChartModel(report);
    model.bars.forEach((bar, index) => {
      const total = report.periods[index]?.totals.totalTokens ?? -1;
      expect(bar.segments.reduce((sum, value) => sum + value, 0) + bar.other).toBe(total);
      expect(bar.total).toBe(total);
    });
    expect(model.max).toBe(Math.max(...report.periods.map((period) => period.totals.totalTokens)));
    expect(model.bars.reduce((sum, bar) => sum + bar.total, 0)).toBe(report.totals.totalTokens);
  });

  it("names fewer than five when fewer groups used tokens, and none for a group that used none", () => {
    const report = buildUsageReport(
      [row("2026-12-10", "a", 10), row("2026-12-10", "idle", 0)],
      { range: "7d", interval: "day", groupBy: "model" },
      now(),
    );
    const model = usageChartModel(report);
    expect(model.top.map((group) => group.key)).toEqual(["a"]);
    expect(model.hasOther).toBe(false);
  });

  it("rounds the axis to a few clean steps", () => {
    expect(axisTicks(0)).toEqual({ top: 1, ticks: [0, 1] });
    expect(axisTicks(7)).toEqual({ top: 8, ticks: [0, 2, 4, 6, 8] });
    expect(axisTicks(950)).toEqual({ top: 1000, ticks: [0, 500, 1000] });
    expect(axisTicks(1_000_000)).toEqual({ top: 1_000_000, ticks: [0, 500_000, 1_000_000] });
    const { top, ticks } = axisTicks(3_362_768_000);
    expect(top).toBeGreaterThanOrEqual(3_362_768_000);
    expect(ticks[0]).toBe(0);
    expect(ticks.at(-1)).toBe(top);
    expect(ticks.length).toBeLessThanOrEqual(6);
  });
});

describe("csv", () => {
  it("quotes what needs it and defuses formulas", () => {
    expect(csvCell("plain")).toBe("plain");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell("two\nlines")).toBe('"two\nlines"');
    expect(csvCell("=SUM(A1)")).toBe("'=SUM(A1)");
    expect(csvCell("@cmd")).toBe("'@cmd");
    expect(csvCell(12.5)).toBe("12.5");
  });

  it("writes a byte-order mark and CRLF rows", () => {
    expect(toCsv([["a", "b"], [1, 2]])).toBe("\uFEFFa,b\r\n1,2\r\n");
  });

  it("has a row for each group in each period it made requests in", () => {
    const report = buildUsageReport(
      [
        row("2026-12-10", "m1", 10, { cacheReadTokens: 4, cacheWriteTokens: 1, outputTokens: 2, totalTokens: 17, cost: 0.5 }),
        row("2026-12-11", "m1", 1),
        row("2026-12-11", "m2", 2),
      ],
      { range: "7d", interval: "day", groupBy: "model" },
      now(),
    );
    const rows = usageReportCsvRows(report, ["h1", "h2"], (group) => `name:${group.key}`);
    expect(rows[0]).toEqual(["h1", "h2"]);
    expect(rows.slice(1)).toEqual([
      ["2026-12-10", "name:m1", 1, 10, 4, 1, 2, 17, 0.5],
      ["2026-12-11", "name:m1", 1, 1, 0, 0, 0, 1, 0],
      ["2026-12-11", "name:m2", 1, 2, 0, 0, 0, 2, 0],
    ]);
    expect(usageReportFilename(report)).toBe("peacock-usage-2026-12-05_2026-12-11-model-day.csv");
  });
});

describe("group names that would read alike", () => {
  it("names the provider of a model served through several", () => {
    const report = buildUsageReport(
      [
        row("2026-12-11", "ocx/gpt-6.1-sol", 30, { name: "gpt-6.1-sol" }),
        row("2026-12-11", "codex-lb/gpt-6.1-sol", 20, { name: "gpt-6.1-sol" }),
        row("2026-12-11", "opencode-go/opencode-go/deepseek", 10, { name: "opencode-go/deepseek" }),
      ],
      { range: "7d", interval: "day", groupBy: "model" },
      now(),
    );
    expect(report.groups.map((group) => group.name)).toEqual([
      "gpt-6.1-sol · ocx",
      "gpt-6.1-sol · codex-lb",
      "opencode-go/deepseek",
    ]);
  });

  it("adds the parent folder to projects with the same folder name", () => {
    const groups = distinctGroupNames("project", [
      { key: "/Users/me/pro/peacock", name: "peacock", totals: emptyUsageTotals() },
      { key: "/Users/me/pro/wt/peacock", name: "peacock", totals: emptyUsageTotals() },
      { key: "/Users/me/pro/other", name: "other", totals: emptyUsageTotals() },
    ]);
    expect(groups.map((group) => group.name)).toEqual(["pro/peacock", "wt/peacock", "other"]);
  });

  it("leaves agent roles alone", () => {
    const groups = [{ key: "default", name: "default", totals: emptyUsageTotals() }];
    expect(distinctGroupNames("agent", groups)).toBe(groups);
  });
});
