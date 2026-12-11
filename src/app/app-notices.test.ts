import { describe, expect, it } from "vitest";
import { NOTICE_LIFETIME_MS, noticeRole } from "./app-notices";

describe("how a notice is told to a screen reader", () => {
  it("interrupts for an error and waits for a pause for an announcement", () => {
    expect(noticeRole("error")).toBe("alert");
    expect(noticeRole("info")).toBe("status");
  });
});

describe("how long an announcement stays", () => {
  it("is what every message had before errors were told apart", () => {
    expect(NOTICE_LIFETIME_MS).toBe(4_500);
  });
});
