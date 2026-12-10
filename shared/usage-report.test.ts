import { describe, expect, it } from "vitest";
import { parseUsageReportQuery } from "./usage-report.js";

describe("parseUsageReportQuery", () => {
  it("accepts every allowed choice and keeps only the three fields", () => {
    for (const range of ["7d", "30d", "90d", "12m"] as const)
      for (const interval of ["day", "week", "month"] as const)
        for (const groupBy of ["model", "project", "agent"] as const)
          expect(parseUsageReportQuery({ range, interval, groupBy, extra: "ignored" })).toEqual({
            range,
            interval,
            groupBy,
          });
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a string", "30d"],
    ["an array", ["30d", "day", "model"]],
    ["a range outside the presets", { range: "1y", interval: "day", groupBy: "model" }],
    ["a range of another type", { range: 30, interval: "day", groupBy: "model" }],
    ["an interval outside the choices", { range: "30d", interval: "hour", groupBy: "model" }],
    ["a missing grouping", { range: "30d", interval: "day" }],
    ["a grouping outside the choices", { range: "30d", interval: "day", groupBy: "user" }],
    ["a prototype key as a choice", { range: "30d", interval: "day", groupBy: "constructor" }],
    ["SQL in a choice", { range: "30d", interval: "day", groupBy: "model; DROP TABLE messages" }],
  ])("rejects %s", (_name, value) => {
    expect(() => parseUsageReportQuery(value)).toThrow(/Usage report/);
  });
});
