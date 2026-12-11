import { describe, expect, it } from "vitest";
import type { PullWatch, WatchFinding, WatchState } from "../../shared/watch-ipc";
import {
  cadenceLabel,
  deliveryLabel,
  findingDot,
  findingTitle,
  foundItems,
  groupFound,
  muteLabel,
  pullLabel,
  RESOLVED_FINDING_WINDOW_MS,
  watchedPull,
  watchStatusText,
} from "./watch-model";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (offset: number) => new Date(T0 + offset).toISOString();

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

describe("foundItems", () => {
  it("keeps what is still worth a row, newest first", () => {
    const state: WatchState = {
      enabled: true,
      digestCadence: "every-4h",
      watches: [watch()],
      findings: [
        finding("old", { createdAt: at(1000) }),
        finding("new", { createdAt: at(5000) }),
        finding("dismissed", { dismissedAt: at(2000) }),
        finding("superseded", { resolvedAt: at(2000), resolution: "superseded" }),
        finding("passed-recently", { createdAt: at(2000), resolvedAt: at(3000), resolution: "passed" }),
        finding("passed-long-ago", { resolvedAt: at(0), resolution: "passed" }),
        finding("orphan", { watchId: "gone" }),
      ],
    };
    const now = T0 + RESOLVED_FINDING_WINDOW_MS + 1000;
    expect(foundItems(state, now).map((item) => item.finding.id)).toEqual(["new", "passed-recently", "old"]);
  });
});

describe("groupFound", () => {
  it("puts digest findings in their digest's card, and the waiting ones in the next card", () => {
    const state: WatchState = {
      enabled: true,
      digestCadence: "every-4h",
      watches: [watch()],
      findings: [
        finding("now", { createdAt: at(9000) }),
        finding("quiet", { createdAt: at(8000), delivery: "silent" }),
        finding("waiting", { createdAt: at(7000), delivery: "digest" }),
        finding("d2-a", { createdAt: at(6000), delivery: "digest", digestId: "d2", digestedAt: at(6500) }),
        finding("d1-a", { createdAt: at(1000), delivery: "digest", digestId: "d1", digestedAt: at(2000) }),
        finding("d1-b", { createdAt: at(1500), delivery: "digest", digestId: "d1", digestedAt: at(2000) }),
        finding("d3-gone", { delivery: "digest", digestId: "d3", digestedAt: at(3000), dismissedAt: at(3001) }),
      ],
    };
    const groups = groupFound(foundItems(state, T0 + 10_000));
    expect(groups.rows.map((item) => item.finding.id)).toEqual(["now", "quiet"]);
    expect(groups.waiting.map((item) => item.finding.id)).toEqual(["waiting"]);
    expect(groups.digests.map((digest) => [digest.id, digest.at, digest.items.map((item) => item.finding.id)])).toEqual([
      ["d2", T0 + 6500, ["d2-a"]],
      ["d1", T0 + 2000, ["d1-b", "d1-a"]],
    ]);
  });
});

describe("labels", () => {
  it("names deliveries and cadences", () => {
    expect(deliveryLabel("immediate")).toBe("바로 알림");
    expect(deliveryLabel("digest")).toBe("묶음으로 알림");
    expect(deliveryLabel("silent")).toBe("Inbox에만");
    expect(cadenceLabel("hourly")).toBe("1시간마다");
    expect(cadenceLabel("every-4h")).toBe("4시간마다");
    expect(cadenceLabel("twice-daily")).toBe("하루 2번 (12시간마다)");
    expect(cadenceLabel("daily")).toBe("하루 1번");
  });

  it("names findings the way the inbox shows them", () => {
    expect(findingTitle(finding("a", { check: "CI / build" }))).toBe("CI 실패: CI / build");
    expect(findingTitle(finding("b", { kind: "review", reviewer: "alice", reviewState: "changes-requested" }))).toBe(
      "alice님이 변경을 요청했습니다",
    );
    expect(findingTitle(finding("c", { kind: "review", reviewer: "bob", reviewState: "approved" }))).toBe("bob님이 승인했습니다");
    expect(findingTitle(finding("d", { kind: "review", reviewer: "carol", reviewState: "commented" }))).toBe(
      "carol님이 리뷰를 남겼습니다",
    );
    expect(findingDot(finding("e"))).toBe("failed");
    expect(findingDot(finding("f", { resolvedAt: at(0) }))).toBe("idle");
  });

  it("always says why a watch stopped", () => {
    expect(watchStatusText(watch())).toBe("지켜보는 중");
    expect(watchStatusText(watch({ baselined: false }))).toBe("지켜보는 중 · 첫 확인 전");
    expect(watchStatusText(watch({ status: "paused", pauseReason: "unseen" }))).toBe(
      "일시정지 · 확인하지 않은 항목이 5개 쌓였습니다",
    );
    expect(watchStatusText(watch({ status: "paused", pauseReason: "unauthenticated" }))).toMatch(/gh auth login/u);
    expect(watchStatusText(watch({ status: "ended", endReason: "merged" }))).toBe("끝남 · 병합됨");
    expect(watchStatusText(watch({ status: "ended", endReason: "closed" }))).toBe("끝남 · 닫힘");
  });

  it("finds a pull request's watch and labels it", () => {
    const state: WatchState = { enabled: true, digestCadence: "every-4h", watches: [watch()], findings: [] };
    expect(watchedPull(state, "ACME/Widgets", 12)?.id).toBe("w1");
    expect(watchedPull(state, "acme/widgets", 13)).toBeUndefined();
    expect(watchedPull(null, "acme/widgets", 12)).toBeUndefined();
    expect(pullLabel(watch())).toBe("acme/widgets #12 Add widget");
    expect(muteLabel({ kind: "reviewer", login: "bot" })).toBe("@bot");
    expect(muteLabel({ kind: "check", name: "lint" })).toBe("lint");
  });
});
