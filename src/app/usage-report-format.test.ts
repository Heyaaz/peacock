import { afterEach, describe, expect, it } from "vitest";
import { setLanguageMode } from "../i18n";
import {
  compactNumber,
  dayText,
  exactNumber,
  groupLabel,
  groupingHeading,
  moneyExactText,
  moneyText,
  periodName,
  periodTick,
  shareText,
} from "./usage-report-format";

afterEach(() => setLanguageMode("ko"));

describe("usage report format", () => {
  it("writes numbers in the selected language", () => {
    setLanguageMode("en");
    expect(compactNumber(1_234_567)).toBe("1.2M");
    expect(compactNumber(950)).toBe("950");
    expect(exactNumber(1_234_567)).toBe("1,234,567");
    expect(shareText(1, 3)).toBe("33.3%");
    expect(shareText(5, 0)).toBe("0%");
    expect(moneyText(12.3456)).toBe("$12.35");
    expect(moneyExactText(12.3456)).toBe("$12.3456");
    setLanguageMode("ko");
    expect(compactNumber(12_345)).toBe("1.2만");
    expect(exactNumber(1_234_567)).toBe("1,234,567");
  });

  it("names a period by its kind, never moved by the machine's zone", () => {
    setLanguageMode("en");
    expect(periodName({ start: "2026-12-01", end: "2026-12-01" }, "day")).toBe("Tue, Dec 1, 2026");
    expect(periodName({ start: "2026-12-07", end: "2026-12-11" }, "week")).toBe("Dec 7 – Dec 11");
    expect(periodName({ start: "2026-12-07", end: "2026-12-07" }, "week")).toBe("Mon, Dec 7, 2026");
    expect(periodName({ start: "2026-12-01", end: "2026-12-11" }, "month")).toBe("December 2026");
    expect(periodTick({ start: "2026-12-01" }, "day")).toBe("Dec 1");
    expect(periodTick({ start: "2026-12-01" }, "month")).toBe("Dec 2026");
    expect(dayText("2026-12-11")).toBe("December 11, 2026");
    setLanguageMode("ko");
    expect(periodName({ start: "2026-12-01", end: "2026-12-31" }, "month")).toBe("2026년 12월");
    expect(dayText("2026-12-11")).toBe("2026년 12월 11일");
  });

  it("words agent roles and leaves models and projects as the log has them", () => {
    expect(groupLabel("agent", { key: "default", name: "default" })).toBe("메인");
    expect(groupLabel("agent", { key: "unknown", name: "unknown" })).toBe("알 수 없음");
    expect(groupLabel("agent", { key: "executor", name: "executor" })).toBe("executor");
    expect(groupLabel("model", { key: "openai/gpt-5.5", name: "gpt-5.5" })).toBe("gpt-5.5");
    expect(groupLabel("project", { key: "/a/moa", name: "moa" })).toBe("moa");
    setLanguageMode("en");
    expect(groupLabel("agent", { key: "default", name: "default" })).toBe("Main");
    expect(groupLabel("agent", { key: "unknown", name: "unknown" })).toBe("Unknown");
    expect(groupingHeading("project")).toBe("By project");
  });
});
