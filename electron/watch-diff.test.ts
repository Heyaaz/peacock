import { describe, expect, it } from "vitest";
import type { PullWatch, WatchFinding } from "../shared/watch-ipc.js";
import {
  applyFailure,
  applyFeedback,
  applyLook,
  applyResume,
  checkFingerprint,
  diffPullSnapshots,
  dismissFinding,
  isDue,
  markSeen,
  parsePullSnapshot,
  removeMute,
  unseenStreak,
  WATCH_FINDINGS_LIMIT,
} from "./watch-diff.js";
import type { PullSnapshot, WatchRecord } from "./watch-diff.js";

const HOUR = 60 * 60_000;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");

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
    createdAt: new Date(T0).toISOString(),
    ...extra,
  };
}

function snapshot(extra: Partial<PullSnapshot> = {}): PullSnapshot {
  return { state: "open", title: "Add widget", author: "me", headSha: "aaa", checks: [], reviews: [], ...extra };
}

const failing = (name: string, conclusion = "FAILURE") => ({ name, outcome: "failing" as const, conclusion });
const passing = (name: string) => ({ name, outcome: "passing" as const, conclusion: "SUCCESS" });

function record(extra: Partial<WatchRecord> = {}): WatchRecord {
  return { version: 1, watch: watch(), snapshot: snapshot(), findings: [], ...extra };
}

function context(now: number) {
  let next = 0;
  return { now, newId: () => `f${(next += 1)}`, intervalMs: HOUR, retryMs: 10 * 60_000 };
}

describe("parsePullSnapshot", () => {
  it("reads check runs, status contexts and reviews from gh's answer", () => {
    const parsed = parsePullSnapshot({
      number: 12,
      title: "Add widget",
      url: "https://github.com/acme/widgets/pull/12",
      state: "OPEN",
      author: { login: "me" },
      headRefOid: "abc123",
      statusCheckRollup: [
        {
          __typename: "CheckRun",
          name: "build",
          workflowName: "CI",
          status: "COMPLETED",
          conclusion: "FAILURE",
          detailsUrl: "https://github.com/acme/widgets/actions/runs/1/job/2",
        },
        { __typename: "CheckRun", name: "lint", workflowName: "", status: "IN_PROGRESS", conclusion: "" },
        { __typename: "StatusContext", context: "ci/circleci", state: "SUCCESS", targetUrl: "http://insecure" },
        { __typename: "CheckRun", name: "", status: "COMPLETED", conclusion: "FAILURE" },
      ],
      reviews: [
        { id: "PRR_1", author: { login: "alice" }, state: "CHANGES_REQUESTED", body: "\n  Please split this.\nMore." },
        { id: "PRR_2", author: { login: "bob" }, state: "DISMISSED", body: "" },
        { id: "", author: { login: "nobody" }, state: "APPROVED" },
      ],
    });
    expect(parsed).toEqual({
      state: "open",
      title: "Add widget",
      author: "me",
      headSha: "abc123",
      checks: [
        {
          name: "CI / build",
          outcome: "failing",
          conclusion: "FAILURE",
          url: "https://github.com/acme/widgets/actions/runs/1/job/2",
        },
        { name: "lint", outcome: "pending", conclusion: "IN_PROGRESS" },
        { name: "ci/circleci", outcome: "passing", conclusion: "SUCCESS" },
      ],
      reviews: [
        { id: "PRR_1", author: "alice", state: "changes-requested", excerpt: "Please split this." },
        { id: "PRR_2", author: "bob", state: "other" },
      ],
    });
  });

  it("keeps the worst run of a name listed twice", () => {
    const parsed = parsePullSnapshot({
      state: "OPEN",
      statusCheckRollup: [
        { name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
        { name: "test", status: "COMPLETED", conclusion: "FAILURE" },
        { name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
      ],
    });
    expect(parsed.checks).toEqual([{ name: "test", outcome: "failing", conclusion: "FAILURE" }]);
  });

  it("refuses an answer without a state instead of reading it as closed", () => {
    expect(() => parsePullSnapshot({})).toThrow(/PR 상태/u);
    expect(parsePullSnapshot({ state: "MERGED" }).state).toBe("merged");
    expect(parsePullSnapshot({ state: "CLOSED" }).state).toBe("closed");
  });
});

describe("diffPullSnapshots", () => {
  it("reports a check that starts failing, once per commit and conclusion", () => {
    const previous = snapshot({ checks: [passing("build"), failing("lint")] });
    const next = snapshot({ checks: [failing("build"), failing("lint")] });
    const drafts = diffPullSnapshots({ watch: watch(), previous, next });
    expect(drafts).toEqual([
      {
        fingerprint: "acme/widgets#12:check:build:aaa:FAILURE",
        kind: "ci-failed",
        check: "build",
        conclusion: "FAILURE",
        headSha: "aaa",
        url: "https://github.com/acme/widgets/pull/12",
      },
    ]);
    // the same failure on a new commit is news again
    const pushed = snapshot({ headSha: "bbb", checks: [failing("lint")] });
    expect(diffPullSnapshots({ watch: watch(), previous: next, next: pushed }).map((draft) => draft.check)).toEqual([
      "lint",
    ]);
  });

  it("reports new reviews from other people only", () => {
    const previous = snapshot({ reviews: [{ id: "r1", author: "alice", state: "commented" }] });
    const next = snapshot({
      reviews: [
        { id: "r1", author: "alice", state: "commented" },
        { id: "r2", author: "bob", state: "approved", excerpt: "LGTM" },
        { id: "r3", author: "ME", state: "commented" },
        { id: "r4", author: "carol", state: "other" },
      ],
    });
    expect(diffPullSnapshots({ watch: watch(), previous, next })).toEqual([
      {
        fingerprint: "acme/widgets#12:review:r2",
        kind: "review",
        reviewer: "bob",
        reviewState: "approved",
        excerpt: "LGTM",
        url: "https://github.com/acme/widgets/pull/12",
      },
    ]);
  });

  it("leaves out what the options and mutes leave out", () => {
    const previous = snapshot();
    const next = snapshot({
      checks: [failing("build"), failing("flaky")],
      reviews: [
        { id: "r1", author: "Bot", state: "commented" },
        { id: "r2", author: "alice", state: "approved" },
      ],
    });
    const muted = watch({ mutes: [{ kind: "check", name: "flaky" }, { kind: "reviewer", login: "bot" }] });
    expect(diffPullSnapshots({ watch: muted, previous, next }).map((draft) => draft.check ?? draft.reviewer)).toEqual([
      "build",
      "alice",
    ]);
    expect(diffPullSnapshots({ watch: watch({ ci: false }), previous, next }).every((draft) => draft.kind === "review")).toBe(
      true,
    );
    expect(diffPullSnapshots({ watch: watch({ reviews: false }), previous, next }).every((draft) => draft.kind === "ci-failed")).toBe(
      true,
    );
  });
});

describe("applyLook", () => {
  it("records the first look as the baseline without findings", () => {
    const first = record({ watch: watch({ baselined: false }), snapshot: undefined });
    const next = applyLook(first, snapshot({ checks: [failing("build")] }), context(T0));
    expect(next.findings).toEqual([]);
    expect(next.watch.baselined).toBe(true);
    expect(next.snapshot?.checks).toEqual([failing("build")]);
    expect(next.watch.lastCheckedAt).toBe(new Date(T0).toISOString());
    expect(next.watch.nextCheckAt).toBe(new Date(T0 + HOUR).toISOString());
  });

  it("adds findings, never the same fingerprint twice", () => {
    const found = applyLook(record(), snapshot({ checks: [failing("build")] }), context(T0));
    expect(found.findings).toHaveLength(1);
    expect(found.findings[0]).toMatchObject({ id: "f1", watchId: "w1", kind: "ci-failed", delivery: "immediate" });
    // a stale snapshot would report it again; the stored fingerprint stops it
    const repeated = applyLook({ ...found, snapshot: snapshot() }, snapshot({ checks: [failing("build")] }), context(T0 + HOUR));
    expect(repeated.findings).toHaveLength(1);
  });

  it("resolves a failing check's finding when the check passes", () => {
    const found = applyLook(record(), snapshot({ checks: [failing("build")] }), context(T0));
    const pending = applyLook(found, snapshot({ checks: [{ name: "build", outcome: "pending", conclusion: "" }] }), context(T0 + HOUR));
    expect(pending.findings[0].resolvedAt).toBeUndefined();
    const passed = applyLook(pending, snapshot({ checks: [passing("build")] }), context(T0 + 2 * HOUR));
    expect(passed.findings[0]).toMatchObject({ resolution: "passed", resolvedAt: new Date(T0 + 2 * HOUR).toISOString() });
  });

  it("replaces a check's older finding when it fails again on a new commit", () => {
    const found = applyLook(record(), snapshot({ checks: [failing("build")] }), context(T0));
    const again = applyLook(found, snapshot({ headSha: "bbb", checks: [failing("build")] }), {
      ...context(T0 + HOUR),
      newId: () => "f2",
    });
    expect(again.findings.map((finding) => [finding.id, finding.resolution])).toEqual([
      ["f1", "superseded"],
      ["f2", undefined],
    ]);
  });

  it("ends the watch when the pull request is merged or closed", () => {
    const merged = applyLook(record(), snapshot({ state: "merged" }), context(T0));
    expect(merged.watch).toMatchObject({ status: "ended", endReason: "merged" });
    expect(merged.watch.nextCheckAt).toBeUndefined();
    expect(applyLook(record(), snapshot({ state: "closed" }), context(T0)).watch.endReason).toBe("closed");
  });

  it("pauses after five findings in a row nobody saw", () => {
    let current = record();
    for (let index = 0; index < 4; index += 1) {
      current = applyLook(current, snapshot({ headSha: `sha${index}`, checks: [failing("build")] }), {
        ...context(T0 + index * HOUR),
        newId: () => `f${index}`,
      });
    }
    expect(current.watch.status).toBe("active");
    current = applyLook(current, snapshot({ headSha: "sha4", checks: [failing("build")], reviews: [{ id: "r", author: "a", state: "commented" }] }), {
      ...context(T0 + 4 * HOUR),
      newId: (() => {
        let n = 10;
        return () => `f${(n += 1)}`;
      })(),
    });
    // four builds were superseded, so they do not count: the newest build and the review make two
    expect(current.watch.status).toBe("active");
    expect(unseenStreak(current.findings)).toBe(2);
  });

  it("pauses once the unseen streak reaches the limit, and resuming starts the count again", () => {
    let current = record();
    for (let index = 0; index < 5; index += 1) {
      current = applyLook(current, snapshot({ reviews: [...(current.snapshot?.reviews ?? []), { id: `r${index}`, author: "alice", state: "commented" }] }), {
        ...context(T0 + index * HOUR),
        newId: () => `f${index}`,
      });
    }
    expect(current.watch).toMatchObject({ status: "paused", pauseReason: "unseen" });
    expect(isDue(current.watch, T0 + 10 * HOUR)).toBe(false);
    const resumed = applyResume(current, T0 + 6 * HOUR);
    expect(resumed.watch.status).toBe("active");
    expect(resumed.watch.pauseReason).toBeUndefined();
    expect(isDue(resumed.watch, T0 + 6 * HOUR)).toBe(true);
    expect(unseenStreak(resumed.findings, resumed.watch.unseenSince)).toBe(0);
  });

  it("looks afresh when an ended watch is turned back on: what came in meanwhile is the baseline, not findings", () => {
    const watching = record({ snapshot: snapshot({ reviews: [{ id: "r1", author: "alice", state: "commented" }] }) });
    const ended = applyLook(watching, snapshot({ state: "merged", reviews: [{ id: "r1", author: "alice", state: "commented" }] }), context(T0));
    expect(ended.watch.status).toBe("ended");
    // the pull request is reopened and has had reviews and a failing check in the meantime
    const resumed = applyResume(ended, T0 + 30 * HOUR);
    expect(resumed.watch).toMatchObject({ status: "active", baselined: false });
    expect(resumed.watch.endReason).toBeUndefined();
    expect(resumed.snapshot).toBeUndefined();
    const crowded = snapshot({
      checks: [failing("build")],
      reviews: [
        { id: "r1", author: "alice", state: "commented" },
        { id: "r2", author: "bob", state: "changes-requested" },
        { id: "r3", author: "carol", state: "approved" },
      ],
    });
    const baseline = applyLook(resumed, crowded, context(T0 + 30 * HOUR));
    expect(baseline.findings).toEqual([]);
    expect(baseline.watch.baselined).toBe(true);
    // from the baseline on it reports as usual
    const next = applyLook(baseline, snapshot({ ...crowded, reviews: [...crowded.reviews, { id: "r4", author: "dave", state: "commented" }] }), context(T0 + 31 * HOUR));
    expect(next.findings.map((finding) => finding.reviewer)).toEqual(["dave"]);
  });

  it("keeps a paused watch's last look when it is turned back on, so what changed meanwhile is reported", () => {
    const paused = record({
      watch: watch({ status: "paused", pauseReason: "unauthenticated" }),
      snapshot: snapshot({ reviews: [{ id: "r1", author: "alice", state: "commented" }] }),
    });
    const resumed = applyResume(paused, T0 + HOUR);
    expect(resumed.watch).toMatchObject({ status: "active", baselined: true });
    expect(resumed.snapshot).toEqual(paused.snapshot);
    const looked = applyLook(resumed, snapshot({ reviews: [{ id: "r1", author: "alice", state: "commented" }, { id: "r2", author: "bob", state: "commented" }] }), context(T0 + HOUR));
    expect(looked.findings.map((finding) => finding.reviewer)).toEqual(["bob"]);
  });

  it("gives each finding its watch's delivery", () => {
    const quiet = applyLook(record({ watch: watch({ delivery: "digest" }) }), snapshot({ checks: [failing("build")] }), context(T0));
    expect(quiet.findings[0].delivery).toBe("digest");
  });

  it("does not count digest findings that have not gone out toward a pause", () => {
    const base = (id: string, extra: Partial<WatchFinding> = {}): WatchFinding => ({
      id,
      watchId: "w1",
      fingerprint: id,
      kind: "review",
      url: "u",
      createdAt: new Date(T0).toISOString(),
      delivery: "digest",
      ...extra,
    });
    const waiting = Array.from({ length: 6 }, (_, index) => base(`w${index}`));
    expect(unseenStreak(waiting)).toBe(0);
    const sent = waiting.map((finding) => ({ ...finding, digestId: "d1" }));
    expect(unseenStreak(sent)).toBe(6);
  });

  it("keeps the newest findings within the limit", () => {
    const many: WatchFinding[] = Array.from({ length: WATCH_FINDINGS_LIMIT }, (_, index) => ({
      id: `old${index}`,
      watchId: "w1",
      fingerprint: `fp${index}`,
      kind: "review",
      url: "https://github.com/acme/widgets/pull/12",
      createdAt: new Date(T0 - (WATCH_FINDINGS_LIMIT - index) * 1000).toISOString(),
      seenAt: new Date(T0).toISOString(),
      delivery: "immediate",
    }));
    const next = applyLook(record({ findings: many }), snapshot({ reviews: [{ id: "new", author: "alice", state: "approved" }] }), context(T0));
    expect(next.findings).toHaveLength(WATCH_FINDINGS_LIMIT);
    expect(next.findings[0].id).toBe("old1");
    expect(next.findings.at(-1)?.reviewer).toBe("alice");
  });
});

describe("applyFailure", () => {
  it("pauses on a missing login or CLI with gh's reason", () => {
    const paused = applyFailure(record(), { state: "unauthenticated", detail: "GitHub 인증이 필요합니다." }, context(T0));
    expect(paused.watch).toMatchObject({ status: "paused", pauseReason: "unauthenticated", pauseDetail: "GitHub 인증이 필요합니다." });
    expect(applyFailure(record(), { state: "no-cli", detail: "x" }, context(T0)).watch.pauseReason).toBe("no-cli");
    expect(paused.findings).toEqual([]);
  });

  it("tries again soon when GitHub cannot be reached, and on schedule after a refusal", () => {
    const offline = applyFailure(record(), { state: "unreachable", detail: "timeout" }, context(T0));
    expect(offline.watch).toMatchObject({ status: "active", lastError: "timeout", nextCheckAt: new Date(T0 + 10 * 60_000).toISOString() });
    const refused = applyFailure(record(), { state: "error", detail: "no pull requests found" }, context(T0));
    expect(refused.watch).toMatchObject({ status: "active", nextCheckAt: new Date(T0 + HOUR).toISOString() });
    // a later good look clears the error
    expect(applyLook(offline, snapshot(), context(T0 + HOUR)).watch.lastError).toBeUndefined();
  });
});

describe("feedback", () => {
  const found = (): WatchRecord =>
    applyLook(
      record(),
      snapshot({
        checks: [failing("build"), failing("flaky")],
        reviews: [{ id: "r1", author: "bot", state: "commented" }],
      }),
      context(T0),
    );

  it("turns a thumbs-down's reasons into mutes and puts matching findings away", () => {
    const current = found();
    const flaky = current.findings.find((finding) => finding.check === "flaky")!;
    const next = applyFeedback(
      current,
      { findingId: flaky.id, verdict: "not-useful", reasons: ["mute-check", "mute-reviewer", "already-known"], note: "  늘\n깨지는 체크  " },
      T0 + 1000,
    )!;
    expect(next.watch.mutes).toEqual([{ kind: "check", name: "flaky" }]);
    expect(next.watch.notes).toEqual(["늘 깨지는 체크"]);
    const after = next.findings.find((finding) => finding.id === flaky.id)!;
    expect(after.feedback).toMatchObject({ verdict: "not-useful", reasons: ["mute-check", "already-known"], note: "늘 깨지는 체크" });
    expect(after.dismissedAt).toBeDefined();
    expect(after.seenAt).toBeDefined();
    // the build finding stays
    expect(next.findings.find((finding) => finding.check === "build")?.dismissedAt).toBeUndefined();
  });

  it("puts away other open findings of a newly muted reviewer", () => {
    const current = found();
    const review = current.findings.find((finding) => finding.kind === "review")!;
    const twin: WatchFinding = { ...review, id: "twin", fingerprint: "other", reviewer: "BOT" };
    const next = applyFeedback({ ...current, findings: [...current.findings, twin] }, { findingId: review.id, verdict: "not-useful", reasons: ["mute-reviewer"] }, T0)!;
    expect(next.watch.mutes).toEqual([{ kind: "reviewer", login: "bot" }]);
    expect(next.findings.find((finding) => finding.id === "twin")?.dismissedAt).toBeDefined();
    expect(removeMute(next, { kind: "reviewer", login: "Bot" }).watch.mutes).toEqual([]);
  });

  it("keeps a thumbs-up finding where it is and counts it as seen", () => {
    const current = found();
    const target = current.findings[0];
    const next = applyFeedback(current, { findingId: target.id, verdict: "useful", reasons: ["mute-check"] }, T0)!;
    const after = next.findings[0];
    expect(after.feedback).toEqual({ verdict: "useful", at: new Date(T0).toISOString() });
    expect(after.dismissedAt).toBeUndefined();
    expect(after.seenAt).toBeDefined();
    expect(next.watch.mutes).toEqual([]);
    expect(applyFeedback(current, { findingId: "missing", verdict: "useful" }, T0)).toBeUndefined();
  });

  it("marks seen and dismisses without touching other findings", () => {
    const current = found();
    const [first, second] = current.findings;
    const seen = markSeen(current, new Set([first.id]), T0);
    expect(seen.findings[0].seenAt).toBeDefined();
    expect(seen.findings[1].seenAt).toBeUndefined();
    expect(markSeen(seen, new Set([first.id]), T0 + 1)).toBe(seen);
    const dismissed = dismissFinding(seen, second.id, T0);
    expect(dismissed.findings[1]).toMatchObject({ dismissedAt: new Date(T0).toISOString(), seenAt: new Date(T0).toISOString() });
  });
});

describe("fingerprints", () => {
  it("names the pull request, the check, the commit and the conclusion", () => {
    expect(checkFingerprint(watch(), { name: "CI / build", conclusion: "TIMED_OUT" }, "abc")).toBe(
      "acme/widgets#12:check:CI / build:abc:TIMED_OUT",
    );
  });
});
