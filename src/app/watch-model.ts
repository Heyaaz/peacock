import { WATCH_UNSEEN_PAUSE_LIMIT } from "../../shared/watch-ipc";
import type {
  PullWatch,
  WatchDelivery,
  WatchDigestCadence,
  WatchFinding,
  WatchMute,
  WatchState,
} from "../../shared/watch-ipc";
import { getLanguage, t } from "../i18n";


export const RESOLVED_FINDING_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface FoundItem {
  finding: WatchFinding;
  watch: PullWatch;
  at: number;
}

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

export interface FoundDigest {
  id: string;
  at: number;
  items: FoundItem[];
}

export interface FoundGroups {
  rows: FoundItem[];
  digests: FoundDigest[];
  waiting: FoundItem[];
}

export function groupFound(items: readonly FoundItem[]): FoundGroups {
  const rows: FoundItem[] = [];
  const waiting: FoundItem[] = [];
  const digests = new Map<string, FoundDigest>();
  for (const item of items) {
    const { finding } = item;
    if (finding.delivery !== "digest") rows.push(item);
    else if (!finding.digestId) waiting.push(item);
    else {
      const sent = Date.parse(finding.digestedAt ?? "");
      const digest = digests.get(finding.digestId) ?? {
        id: finding.digestId,
        at: Number.isFinite(sent) ? sent : item.at,
        items: [],
      };
      digest.items.push(item);
      digests.set(finding.digestId, digest);
    }
  }
  return { rows, digests: [...digests.values()].sort((left, right) => right.at - left.at), waiting };
}

export function deliveryLabel(delivery: WatchDelivery): string {
  switch (delivery) {
    case "digest":
      return t("묶음으로 알림");
    case "silent":
      return t("Inbox에만");
    default:
      return t("바로 알림");
  }
}

export function cadenceLabel(cadence: WatchDigestCadence): string {
  switch (cadence) {
    case "hourly":
      return t("1시간마다");
    case "twice-daily":
      return t("하루 2번 (12시간마다)");
    case "daily":
      return t("하루 1번");
    default:
      return t("4시간마다");
  }
}

export function watchedPull(state: WatchState | null, repo: string, number: number): PullWatch | undefined {
  return state?.watches.find(
    (watch) => watch.repo.toLowerCase() === repo.toLowerCase() && watch.number === number,
  );
}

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

export function findingDot(finding: WatchFinding): string {
  if (finding.resolvedAt) return "idle";
  if (finding.kind === "ci-failed") return "failed";
  if (finding.reviewState === "changes-requested") return "waiting";
  if (finding.reviewState === "approved") return "running";
  return "idle";
}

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

export function clockLabel(iso: string): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "";
  return new Date(at).toLocaleString(getLanguage() === "en" ? "en-US" : "ko-KR", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function muteLabel(mute: WatchMute): string {
  return mute.kind === "check" ? mute.name : `@${mute.login}`;
}
