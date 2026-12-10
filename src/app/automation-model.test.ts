import { afterEach, describe, expect, it } from "vitest";
import { setLanguageMode } from "../i18n";
import { disabledReasonText, stepLimitText } from "./automation-model";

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
