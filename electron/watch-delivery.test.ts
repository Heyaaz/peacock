import { afterEach, describe, expect, it } from "vitest";
import type { PullWatch, WatchFinding } from "../shared/watch-ipc.js";
import { setHostLanguage } from "./host-text.js";
import type { WatchRecord } from "./watch-diff.js";
import {
  collectDigest,
  freshFindings,
  immediateNotices,
  isDigestDue,
  nextDigestAt,
  noticeText,
  waitingForDigest,
} from "./watch-delivery.js";

const HOUR = 60 * 60_000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (offset: number) => new Date(T0 + offset).toISOString();

afterEach(() => setHostLanguage("ko"));

function watch(extra: Partial<PullWatch> = {}): PullWatch {
  return {
    id: "w1",
    repo: "acme/widgets",
    number: 12,
    title: "Add widget",
    url: "https://github.com/acme/widgets/pull/12",
    ci: true,
    reviews: true,
    delivery: "immediate",
    status: "active",
    mutes: [],
    notes: [],
    baselined: true,
    createdAt: at(0),
    ...extra,
  };
}

function finding(id: string, extra: Partial<WatchFinding> = {}): WatchFinding {
  return {
    id,
    watchId: "w1",
    fingerprint: id,
    kind: "ci-failed",
    check: "build",
    url: "https://github.com/acme/widgets/pull/12",
    createdAt: at(0),
    delivery: "immediate",
    ...extra,
  };
}

function record(findings: WatchFinding[], extra: Partial<PullWatch> = {}): WatchRecord {
  return { version: 1, watch: watch(extra), findings };
}

describe("immediate notices", () => {
  it("names each finding a change added that is to reach the person at once", () => {
    const before = record([finding("old")]);
    const after = record([
      finding("old"),
      finding("now"),
      finding("quiet", { delivery: "silent" }),
      finding("later", { delivery: "digest" }),
      finding("away", { dismissedAt: at(1) }),
    ]);
    expect(freshFindings(before, after).map((item) => item.id)).toEqual(["now", "quiet", "later", "away"]);
    expect(immediateNotices(before, after)).toEqual([{ kind: "finding", watch: after.watch, finding: after.findings[1] }]);
  });
});

describe("the digest clock", () => {
  it("is due one cadence after the last digest", () => {
    expect(nextDigestAt({ cadence: "every-4h" })).toBeUndefined();
    expect(isDigestDue({ cadence: "every-4h" }, T0 + 100 * HOUR)).toBe(false);
    expect(nextDigestAt({ cadence: "hourly", lastDigestAt: at(0) })).toBe(at(HOUR));
    expect(nextDigestAt({ cadence: "twice-daily", lastDigestAt: at(0) })).toBe(at(12 * HOUR));
    expect(nextDigestAt({ cadence: "daily", lastDigestAt: at(0) })).toBe(at(24 * HOUR));
    expect(isDigestDue({ cadence: "every-4h", lastDigestAt: at(0) }, T0 + 4 * HOUR - 1)).toBe(false);
    expect(isDigestDue({ cadence: "every-4h", lastDigestAt: at(0) }, T0 + 4 * HOUR)).toBe(true);
  });
});

describe("collectDigest", () => {
  it("stamps every waiting digest finding and counts the unseen ones that still stand", () => {
    const waiting = finding("a", { delivery: "digest" });
    const seen = finding("b", { delivery: "digest", seenAt: at(1) });
    const passed = finding("c", { delivery: "digest", resolvedAt: at(1), resolution: "passed" });
    const replaced = finding("d", { delivery: "digest", resolvedAt: at(1), resolution: "superseded" });
    const away = finding("e", { delivery: "digest", dismissedAt: at(1) });
    const sent = finding("f", { delivery: "digest", digestId: "earlier", digestedAt: at(0) });
    const loud = finding("g");
    const other = record([finding("h", { watchId: "w2" })], { id: "w2" });
    const first = record([waiting, seen, passed, replaced, away, sent, loud]);
    expect([waiting, seen, passed, replaced, away, sent, loud].map(waitingForDigest)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
    const { changed, gathered, unseen } = collectDigest([first, other], "digest-1", T0 + 4 * HOUR);
    expect(changed).toHaveLength(1);
    expect(gathered).toBe(3);
    expect(unseen).toBe(1);
    const stamped = changed[0].findings.filter((item) => item.digestId === "digest-1").map((item) => item.id);
    expect(stamped).toEqual(["a", "b", "c"]);
    expect(changed[0].findings[0].digestedAt).toBe(at(4 * HOUR));
    expect(changed[0].findings.find((item) => item.id === "f")?.digestId).toBe("earlier");
    expect(collectDigest([other], "digest-2", T0)).toEqual({ changed: [], gathered: 0, unseen: 0 });
  });
});

describe("noticeText", () => {
  it("says what was found, in the host's language", () => {
    const notice = { kind: "finding" as const, watch: watch(), finding: finding("a", { check: "CI / build" }) };
    expect(noticeText(notice)).toEqual({ title: "acme/widgets #12", subtitle: "Add widget", body: "CI 실패: CI / build" });
    expect(
      noticeText({
        kind: "finding",
        watch: watch({ title: "" }),
        finding: finding("b", { kind: "review", check: undefined, reviewer: "alice", reviewState: "changes-requested" }),
      }),
    ).toEqual({ title: "acme/widgets #12", body: "alice님이 변경을 요청했습니다" });
    expect(noticeText({ kind: "digest", count: 3 })).toEqual({
      title: "PR 감시 묶음",
      body: "찾아온 것 3개를 모았습니다. 눌러서 Inbox를 엽니다.",
    });
    setHostLanguage("en");
    expect(noticeText({ kind: "digest", count: 3 }).body).toBe("3 findings gathered. Click to open the Inbox.");
    expect(noticeText(notice).body).toBe("CI failed: CI / build");
  });
});
