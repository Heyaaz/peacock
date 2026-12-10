import { WATCH_DIGEST_INTERVAL_MS } from "../shared/watch-ipc.js";
import type { PullWatch, WatchDigestCadence, WatchFinding } from "../shared/watch-ipc.js";
import { hostFormat, hostText } from "./host-text.js";
import type { WatchRecord } from "./watch-diff.js";

/**
 * How what the watches found reaches the person (#257), apart from the timer and the notification
 * itself.
 *
 * Each watch has a delivery, and each finding keeps the one its watch had when it was found. An
 * `immediate` finding is one notification of its own. A `digest` finding waits: on the digest's
 * cadence, every digest finding still waiting goes out together, as one card in the inbox and one
 * notification when any of them is unseen. A `silent` finding is only ever in the inbox. Nothing
 * here judges a finding or rewrites it; the digest only gathers.
 */

/** What the person is told outside the app. */
export type WatchNotice =
  | { kind: "finding"; watch: Pick<PullWatch, "repo" | "number" | "title">; finding: WatchFinding }
  | { kind: "digest"; count: number };

/** The findings a change added. */
export function freshFindings(before: WatchRecord, after: WatchRecord): WatchFinding[] {
  const known = new Set(before.findings.map((finding) => finding.id));
  return after.findings.filter((finding) => !known.has(finding.id));
}

/** One notification for each finding a look added that is to reach the person at once. */
export function immediateNotices(before: WatchRecord, after: WatchRecord): WatchNotice[] {
  return freshFindings(before, after)
    .filter((finding) => finding.delivery === "immediate" && !finding.dismissedAt)
    .map((finding) => ({ kind: "finding", watch: after.watch, finding }));
}

export interface DigestClock {
  cadence: WatchDigestCadence;
  lastDigestAt?: string;
}

/** When the next digest is due: one cadence after the last. Undefined before the clock starts. */
export function nextDigestAt(clock: DigestClock): string | undefined {
  const last = clock.lastDigestAt ? Date.parse(clock.lastDigestAt) : NaN;
  if (!Number.isFinite(last)) return undefined;
  return new Date(last + WATCH_DIGEST_INTERVAL_MS[clock.cadence]).toISOString();
}

export function isDigestDue(clock: DigestClock, now: number): boolean {
  const next = nextDigestAt(clock);
  return next !== undefined && Date.parse(next) <= now;
}

/** A digest finding that has not gone out yet, and still has a reason to. */
export function waitingForDigest(finding: WatchFinding): boolean {
  return (
    finding.delivery === "digest" &&
    !finding.digestId &&
    !finding.dismissedAt &&
    finding.resolution !== "superseded"
  );
}

/**
 * One digest: every waiting finding of every watch, stamped with the digest. `changed` is the
 * records to write; `unseen` is how many of the gathered findings the person has not seen and
 * that still stand (a check that passed meanwhile is not news), which decides whether the digest
 * is worth a notification.
 */
export function collectDigest(
  records: readonly WatchRecord[],
  digestId: string,
  now: number,
): { changed: WatchRecord[]; gathered: number; unseen: number } {
  const at = new Date(now).toISOString();
  const changed: WatchRecord[] = [];
  let gathered = 0;
  let unseen = 0;
  for (const record of records) {
    if (!record.findings.some(waitingForDigest)) continue;
    changed.push({
      ...record,
      findings: record.findings.map((finding) => {
        if (!waitingForDigest(finding)) return finding;
        gathered += 1;
        if (!finding.seenAt && !finding.resolvedAt) unseen += 1;
        return { ...finding, digestId, digestedAt: at };
      }),
    });
  }
  return { changed, gathered, unseen };
}

/** The finding in one line, the way the inbox names it, in the host's language. */
export function findingLine(finding: WatchFinding): string {
  if (finding.kind === "ci-failed") return hostFormat("CI 실패: {0}", [finding.check ?? ""]);
  const reviewer = finding.reviewer || "?";
  switch (finding.reviewState) {
    case "approved":
      return hostFormat("{0}님이 승인했습니다", [reviewer]);
    case "changes-requested":
      return hostFormat("{0}님이 변경을 요청했습니다", [reviewer]);
    default:
      return hostFormat("{0}님이 리뷰를 남겼습니다", [reviewer]);
  }
}

/** What a notice says. Pressing any of them opens the inbox. */
export function noticeText(notice: WatchNotice): { title: string; subtitle?: string; body: string } {
  if (notice.kind === "digest")
    return {
      title: hostText("PR 감시 묶음"),
      body: hostFormat("찾아온 것 {0}개를 모았습니다. 눌러서 Inbox를 엽니다.", [notice.count]),
    };
  return {
    title: `${notice.watch.repo} #${notice.watch.number}`,
    ...(notice.watch.title ? { subtitle: notice.watch.title } : {}),
    body: findingLine(notice.finding),
  };
}
