import { WATCH_DIGEST_INTERVAL_MS } from "../shared/watch-ipc.js";
import type { PullWatch, WatchDigestCadence, WatchFinding } from "../shared/watch-ipc.js";
import { hostFormat, hostText } from "./host-text.js";
import type { WatchRecord } from "../shared/watch-diff.js";


export type WatchNotice =
  | { kind: "findings"; watch: Pick<PullWatch, "repo" | "number" | "title">; findings: WatchFinding[] }
  | { kind: "digest"; count: number };

export function freshFindings(before: WatchRecord, after: WatchRecord): WatchFinding[] {
  const known = new Set(before.findings.map((finding) => finding.id));
  return after.findings.filter((finding) => !known.has(finding.id));
}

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

export function nextDigestAt(clock: DigestClock): string | undefined {
  const last = clock.lastDigestAt ? Date.parse(clock.lastDigestAt) : NaN;
  if (!Number.isFinite(last)) return undefined;
  return new Date(last + WATCH_DIGEST_INTERVAL_MS[clock.cadence]).toISOString();
}

export function isDigestDue(clock: DigestClock, now: number): boolean {
  const next = nextDigestAt(clock);
  return next !== undefined && Date.parse(next) <= now;
}

export function waitingForDigest(finding: WatchFinding): boolean {
  return (
    finding.delivery === "digest" &&
    !finding.digestId &&
    !finding.dismissedAt &&
    finding.resolution !== "superseded"
  );
}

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

const NOTICE_NAMES_SHOWN = 4;

function listed(names: readonly string[]): string {
  const distinct = [...new Set(names)];
  const shown = distinct.slice(0, NOTICE_NAMES_SHOWN).join(", ");
  const rest = distinct.length - NOTICE_NAMES_SHOWN;
  return rest > 0 ? hostFormat("{0} 외 {1}건", [shown, rest]) : shown;
}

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
