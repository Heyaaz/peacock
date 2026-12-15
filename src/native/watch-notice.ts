import type { PullWatch, WatchFinding } from "../../shared/watch-ipc";

export type WatchNotice =
  | { kind: "findings"; watch: Pick<PullWatch, "repo" | "number" | "title">; findings: WatchFinding[] }
  | { kind: "digest"; count: number };

export interface WatchNoticeText {
  title: string;
  subtitle?: string;
  body: string;
}

export type NoticeLanguage = "ko" | "en";

const NOTICE_NAMES_SHOWN = 4;

const ENGLISH: Readonly<Record<string, string>> = {
  "CI 실패: {0}": "CI failed: {0}",
  "CI 실패 {0}건: {1}": "{0} CI failures: {1}",
  "새 리뷰 {0}건: {1}": "{0} new reviews: {1}",
  "{0} 외 {1}건": "{0} and {1} more",
  "{0}님이 승인했습니다": "{0} approved",
  "{0}님이 변경을 요청했습니다": "{0} requested changes",
  "{0}님이 리뷰를 남겼습니다": "{0} left a review",
  "PR 감시 묶음": "PR watch digest",
  "찾아온 것 {0}개를 모았습니다. 눌러서 Inbox를 엽니다.": "{0} findings gathered. Click to open the Inbox.",
};

function format(
  language: NoticeLanguage,
  template: string,
  values: readonly (string | number)[],
): string {
  const text = language === "en" ? (ENGLISH[template] ?? template) : template;
  return text.replace(/\{(\d+)\}/gu, (match, index: string) => String(values[Number(index)] ?? match));
}

function listed(language: NoticeLanguage, names: readonly string[]): string {
  const distinct = [...new Set(names)];
  const shown = distinct.slice(0, NOTICE_NAMES_SHOWN).join(", ");
  const rest = distinct.length - NOTICE_NAMES_SHOWN;
  return rest > 0 ? format(language, "{0} 외 {1}건", [shown, rest]) : shown;
}

export function findingLine(finding: WatchFinding, language: NoticeLanguage): string {
  if (finding.kind === "ci-failed") return format(language, "CI 실패: {0}", [finding.check ?? ""]);
  const reviewer = finding.reviewer || "?";
  switch (finding.reviewState) {
    case "approved":
      return format(language, "{0}님이 승인했습니다", [reviewer]);
    case "changes-requested":
      return format(language, "{0}님이 변경을 요청했습니다", [reviewer]);
    default:
      return format(language, "{0}님이 리뷰를 남겼습니다", [reviewer]);
  }
}

export function findingsLine(findings: readonly WatchFinding[], language: NoticeLanguage): string {
  const checks = findings.filter((finding) => finding.kind === "ci-failed");
  const reviews = findings.filter((finding) => finding.kind === "review");
  const parts: string[] = [];
  if (checks.length === 1) parts.push(findingLine(checks[0]!, language));
  else if (checks.length > 1)
    parts.push(
      format(language, "CI 실패 {0}건: {1}", [
        checks.length,
        listed(language, checks.map((finding) => finding.check ?? "")),
      ]),
    );
  if (reviews.length === 1) parts.push(findingLine(reviews[0]!, language));
  else if (reviews.length > 1)
    parts.push(
      format(language, "새 리뷰 {0}건: {1}", [
        reviews.length,
        listed(language, reviews.map((finding) => finding.reviewer || "?")),
      ]),
    );
  return parts.join(" · ");
}

export function noticeText(notice: WatchNotice, language: NoticeLanguage): WatchNoticeText {
  if (notice.kind === "digest")
    return {
      title: format(language, "PR 감시 묶음", []),
      body: format(language, "찾아온 것 {0}개를 모았습니다. 눌러서 Inbox를 엽니다.", [notice.count]),
    };
  return {
    title: notice.watch.repo + " #" + notice.watch.number,
    ...(notice.watch.title ? { subtitle: notice.watch.title } : {}),
    body: findingsLine(notice.findings, language),
  };
}

export function noticeMessage(text: WatchNoticeText): string {
  return [text.title, text.subtitle, text.body].filter(Boolean).join(" — ");
}
