import { describe, expect, it } from "vitest";
import type { WatchFinding } from "../../shared/watch-ipc";
import { noticeMessage, noticeText } from "./watch-notice";

function finding(extra: Partial<WatchFinding>): WatchFinding {
  return {
    id: "f",
    watchId: "w",
    kind: "ci-failed",
    delivery: "immediate",
    createdAt: "2026-12-15T00:00:00.000Z",
    ...extra,
  } as WatchFinding;
}

const watch = { repo: "acme/widgets", number: 12, title: "Add widget" };

describe("noticeText", () => {
  it("names one failing check in Korean and English", () => {
    const findings = [finding({ check: "lint" })];
    expect(noticeText({ kind: "findings", watch, findings }, "ko")).toEqual({
      title: "acme/widgets #12",
      subtitle: "Add widget",
      body: "CI 실패: lint",
    });
    expect(noticeText({ kind: "findings", watch, findings }, "en").body).toBe("CI failed: lint");
  });

  it("summarizes several checks and reviews and caps the listed names", () => {
    const findings = [
      ...["a", "b", "c", "d", "e", "f"].map((check) => finding({ check })),
      finding({ kind: "review", reviewer: "kim", reviewState: "approved" }),
      finding({ kind: "review", reviewer: "lee", reviewState: "changes-requested" }),
    ];
    expect(noticeText({ kind: "findings", watch, findings }, "ko").body).toBe(
      "CI 실패 6건: a, b, c, d 외 2건 · 새 리뷰 2건: kim, lee",
    );
    expect(noticeText({ kind: "findings", watch, findings }, "en").body).toBe(
      "6 CI failures: a, b, c, d and 2 more · 2 new reviews: kim, lee",
    );
  });

  it("words a single review by its state and falls back to a placeholder reviewer", () => {
    const body = (extra: Partial<WatchFinding>, language: "ko" | "en") =>
      noticeText({ kind: "findings", watch, findings: [finding({ kind: "review", ...extra })] }, language).body;
    expect(body({ reviewer: "kim", reviewState: "approved" }, "ko")).toBe("kim님이 승인했습니다");
    expect(body({ reviewer: "kim", reviewState: "changes-requested" }, "en")).toBe("kim requested changes");
    expect(body({ reviewState: "commented" }, "ko")).toBe("?님이 리뷰를 남겼습니다");
  });

  it("describes a digest and joins the parts for the notification message", () => {
    expect(noticeText({ kind: "digest", count: 3 }, "ko")).toEqual({
      title: "PR 감시 묶음",
      body: "찾아온 것 3개를 모았습니다. 눌러서 Inbox를 엽니다.",
    });
    expect(noticeText({ kind: "digest", count: 3 }, "en")).toEqual({
      title: "PR watch digest",
      body: "3 findings gathered. Click to open the Inbox.",
    });
    expect(noticeMessage({ title: "t", body: "b" })).toBe("t — b");
  });

  it("omits the subtitle when the pull request has no title", () => {
    const text = noticeText(
      { kind: "findings", watch: { ...watch, title: "" }, findings: [finding({ check: "x" })] },
      "ko",
    );
    expect(text).not.toHaveProperty("subtitle");
  });
});
