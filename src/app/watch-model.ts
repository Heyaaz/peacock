import { WATCH_UNSEEN_PAUSE_LIMIT } from "../../shared/watch-ipc";
import type { PullWatch, WatchFinding, WatchMute, WatchState } from "../../shared/watch-ipc";
import { t } from "../i18n";

/**
 * What the inbox's "찾아온 것" section and the watch controls show of the watch state.
 *
 * The main process keeps every finding until it ages out of the watch's file; this decides which
 * of them are still worth a row. A finding the person put away is gone, a check's finding that a
 * newer failure replaced is gone, and one whose check passed stays for a day, marked, so the person
 * sees it went away rather than wondering where it went.
 */

export const RESOLVED_FINDING_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface FoundItem {
  finding: WatchFinding;
  watch: PullWatch;
  /** When it was found, for ordering and the elapsed label. */
  at: number;
}

/** The rows of "찾아온 것", newest first. */
export function foundItems(state: WatchState, now: number): FoundItem[] {
  const watches = new Map(state.watches.map((watch) => [watch.id, watch]));
  const items: FoundItem[] = [];
  for (const finding of state.findings) {
    const watch = watches.get(finding.watchId);
    if (!watch || finding.dismissedAt || finding.resolution === "superseded") continue;
    if (finding.resolvedAt) {
      const resolved = Date.parse(finding.resolvedAt);
      if (Number.isFinite(resolved) && now - resolved > RESOLVED_FINDING_WINDOW_MS) continue;
    }
    const at = Date.parse(finding.createdAt);
    items.push({ finding, watch, at: Number.isFinite(at) ? at : 0 });
  }
  return items.sort((left, right) => right.at - left.at);
}

/** The watch of one pull request, matched the way the main process matches it. */
export function watchedPull(state: WatchState | null, repo: string, number: number): PullWatch | undefined {
  return state?.watches.find(
    (watch) => watch.repo.toLowerCase() === repo.toLowerCase() && watch.number === number,
  );
}

/** `owner/name #12 Title`. */
export function pullLabel(watch: Pick<PullWatch, "repo" | "number" | "title">): string {
  return `${watch.repo} #${watch.number}${watch.title ? ` ${watch.title}` : ""}`;
}

export function findingTitle(finding: WatchFinding): string {
  if (finding.kind === "ci-failed") return t("CI 실패: {check}", { check: finding.check ?? "" });
  const reviewer = finding.reviewer || "?";
  switch (finding.reviewState) {
    case "approved":
      return t("{reviewer}님이 승인했습니다", { reviewer });
    case "changes-requested":
      return t("{reviewer}님이 변경을 요청했습니다", { reviewer });
    default:
      return t("{reviewer}님이 리뷰를 남겼습니다", { reviewer });
  }
}

/** The state dot of a finding row, in the rail's colours. */
export function findingDot(finding: WatchFinding): string {
  if (finding.resolvedAt) return "idle";
  if (finding.kind === "ci-failed") return "failed";
  if (finding.reviewState === "changes-requested") return "waiting";
  if (finding.reviewState === "approved") return "running";
  return "idle";
}

/** Where the watch stands, including why it stopped. Always shown, so a watch never goes quiet unseen. */
export function watchStatusText(watch: PullWatch): string {
  if (watch.status === "ended")
    return watch.endReason === "merged" ? t("끝남 · 병합됨") : t("끝남 · 닫힘");
  if (watch.status === "paused") {
    switch (watch.pauseReason) {
      case "unseen":
        return t("일시정지 · 확인하지 않은 항목이 {count}개 쌓였습니다", { count: WATCH_UNSEEN_PAUSE_LIMIT });
      case "unauthenticated":
        return t("일시정지 · GitHub 로그인이 필요합니다 (gh auth login)");
      case "no-cli":
        return t("일시정지 · GitHub CLI(gh)를 찾을 수 없습니다");
      default:
        return t("일시정지됨");
    }
  }
  return watch.baselined ? t("지켜보는 중") : t("지켜보는 중 · 첫 확인 전");
}

export function muteLabel(mute: WatchMute): string {
  return mute.kind === "check" ? mute.name : `@${mute.login}`;
}
