import { WATCH_DIGEST_INTERVAL_MS } from "../shared/watch-ipc.js";
import type { PullWatch, WatchDigestCadence, WatchFinding } from "../shared/watch-ipc.js";
import { hostFormat, hostText } from "./host-text.js";
import type { WatchRecord } from "./watch-diff.js";

/**
 * How what the watches found reaches the person (#257), apart from the timer and the notification
 * itself.
 *
 * Each watch has a delivery, and each finding keeps the one its watch had when it was found. The
 * `immediate` findings one look of a watch adds are one notification together (a matrix of CI jobs
 * failing is one line, not one banner per job). A `digest` finding waits: on the digest's
 * cadence, every digest finding still waiting goes out together, as one card in the inbox and one
 * notification when any of them is unseen. A `silent` finding is only ever in the inbox. Nothing
 * here judges a finding or rewrites it; the digest only gathers.
 */

/** What the person is told outside the app. */
export type WatchNotice =
  | { kind: "findings"; watch: Pick<PullWatch, "repo" | "number" | "title">; findings: WatchFinding[] }
  | { kind: "digest"; count: number };

/** The findings a change added. */
export function freshFindings(before: WatchRecord, after: WatchRecord): WatchFinding[] {
  const known = new Set(before.findings.map((finding) => finding.id));
  return after.findings.filter((finding) => !known.has(finding.id));
}

/**
 * What one look of one watch tells the person at once: a single notice carrying every finding it
 * added that is to reach them now, or none when it added none. Findings do not each get a banner.
 */
export function immediateNotices(before: WatchRecord, after: WatchRecord): WatchNotice[] {
  const findings = freshFindings(before, after).filter(
    (finding) => finding.delivery === "immediate" && !finding.dismissedAt,
  );
  return findings.length === 0 ? [] : [{ kind: "findings", watch: after.watch, findings }];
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

/** How many names a notice lists before it says how many more there are. */
const NOTICE_NAMES_SHOWN = 4;

function listed(names: readonly string[]): string {
  const distinct = [...new Set(names)];
  const shown = distinct.slice(0, NOTICE_NAMES_SHOWN).join(", ");
  const rest = distinct.length - NOTICE_NAMES_SHOWN;
  return rest > 0 ? hostFormat("{0} 외 {1}건", [shown, rest]) : shown;
}

/**
 * The findings of one look in one line: each kind on its own, one finding as the inbox words it
 * and several as a count with their names ("CI 실패 3건: build, lint, test").
 */
export function findingsLine(findings: readonly WatchFinding[]): string {
  const checks = findings.filter((finding) => finding.kind === "ci-failed");
  const reviews = findings.filter((finding) => finding.kind === "review");
  const parts: string[] = [];
  if (checks.length === 1) parts.push(findingLine(checks[0]!));
  else if (checks.length > 1)
    parts.push(hostFormat("CI 실패 {0}건: {1}", [checks.length, listed(checks.map((finding) => finding.check ?? ""))]));
  if (reviews.length === 1) parts.push(findingLine(reviews[0]!));
  else if (reviews.length > 1)
    parts.push(hostFormat("새 리뷰 {0}건: {1}", [reviews.length, listed(reviews.map((finding) => finding.reviewer || "?"))]));
  return parts.join(" · ");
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
    body: findingsLine(notice.findings),
  };
}
