import { afterEach, describe, expect, it } from "vitest";
import { setLanguageMode } from "../i18n";
import { disabledReasonText } from "./automation-model";

afterEach(() => setLanguageMode("ko"));

describe("disabledReasonText", () => {
  it("says the automation was switched off after ten failures in a row", () => {
    expect(disabledReasonText("consecutive-failures")).toBe("10번 연속 실패해 껐습니다");
    setLanguageMode("en");
    expect(disabledReasonText("consecutive-failures")).toBe("Switched off after 10 failures in a row");
  });
});
