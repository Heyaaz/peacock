import { WATCH_NOTE_LIMIT, WATCH_UNSEEN_PAUSE_LIMIT } from "../shared/watch-ipc.js";
import type {
  PullWatch,
  WatchFeedbackInput,
  WatchFinding,
  WatchMute,
  WatchReviewState,
} from "../shared/watch-ipc.js";
import { asList, asRecord, entryOutcome, redactDetail } from "./repo-service-core.js";
import type { GithubFailureClassification } from "./repo-service-core.js";


export const PULL_WATCH_FIELDS = "number,title,url,state,author,headRefOid,statusCheckRollup,reviews";

export const WATCH_FINDINGS_LIMIT = 100;

export const WATCH_NOTES_LIMIT = 50;

export interface PullCheck {
  name: string;
  outcome: "failing" | "pending" | "passing";
  conclusion: string;
  url?: string;
}

export interface PullReviewEntry {
  id: string;
  author: string;
  state: WatchReviewState | "other";
  excerpt?: string;
}

export interface PullSnapshot {
  state: "open" | "closed" | "merged";
  title: string;
  author: string;
  headSha: string;
  checks: PullCheck[];
  reviews: PullReviewEntry[];
}

export interface WatchRecord {
  version: 1;
  watch: PullWatch;
  snapshot?: PullSnapshot;
  findings: WatchFinding[];
}

export interface LookContext {
  now: number;
  newId: () => string;
  intervalMs: number;
  retryMs: number;
}

function text(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === "string" ? value : "";
}

function upper(value: string): string {
  return value.trim().toUpperCase();
}

function iso(now: number): string {
  return new Date(now).toISOString();
}

function pullState(value: string): PullSnapshot["state"] | undefined {
  switch (upper(value)) {
    case "OPEN":
      return "open";
    case "MERGED":
      return "merged";
    case "CLOSED":
      return "closed";
    default:
      return undefined;
  }
}

function reviewState(value: string): PullReviewEntry["state"] {
  switch (upper(value)) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "COMMENTED":
      return "commented";
    default:
      return "other";
  }
}

const RANK: Record<PullCheck["outcome"], number> = { passing: 0, pending: 1, failing: 2 };

function parseCheck(entry: unknown): PullCheck | undefined {
  const source = asRecord(entry);
  const own = text(source, "name").trim() || text(source, "context").trim();
  if (!own) return undefined;
  const workflow = text(source, "workflowName").trim();
  const name = workflow && workflow !== own ? `${workflow} / ${own}` : own;
  const conclusion =
    upper(text(source, "conclusion")) || upper(text(source, "state")) || upper(text(source, "status"));
  const link = text(source, "detailsUrl") || text(source, "targetUrl");
  return {
    name,
    outcome: entryOutcome(entry),
    conclusion,
    ...(link.startsWith("https://") ? { url: link } : {}),
  };
}

function excerptOf(body: string): string | undefined {
  const line = body
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line ? redactDetail(line) : undefined;
}

export function parsePullSnapshot(value: unknown): PullSnapshot {
  const source = asRecord(value);
  const state = pullState(text(source, "state"));
  if (!state) throw new Error("gh 응답에 PR 상태가 없습니다.");
  const checks = new Map<string, PullCheck>();
  for (const entry of asList(source.statusCheckRollup)) {
    const check = parseCheck(entry);
    if (!check) continue;
    const earlier = checks.get(check.name);
    if (!earlier || RANK[check.outcome] > RANK[earlier.outcome]) checks.set(check.name, check);
  }
  const reviews: PullReviewEntry[] = [];
  for (const entry of asList(source.reviews)) {
    const review = asRecord(entry);
    const id = text(review, "id").trim();
    if (!id) continue;
    const excerpt = excerptOf(text(review, "body"));
    reviews.push({
      id,
      author: text(asRecord(review.author), "login"),
      state: reviewState(text(review, "state")),
      ...(excerpt ? { excerpt } : {}),
    });
  }
  return {
    state,
    title: text(source, "title"),
    author: text(asRecord(source.author), "login"),
    headSha: text(source, "headRefOid"),
    checks: [...checks.values()],
    reviews,
  };
}

function pullKey(watch: Pick<PullWatch, "repo" | "number">): string {
  return `${watch.repo}#${watch.number}`;
}

export function checkFingerprint(
  watch: Pick<PullWatch, "repo" | "number">,
  check: Pick<PullCheck, "name" | "conclusion">,
  headSha: string,
): string {
  return `${pullKey(watch)}:check:${check.name}:${headSha}:${check.conclusion}`;
}

export function reviewFingerprint(watch: Pick<PullWatch, "repo" | "number">, reviewId: string): string {
  return `${pullKey(watch)}:review:${reviewId}`;
}

function sameLogin(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

export function isCheckMuted(mutes: readonly WatchMute[], name: string): boolean {
  return mutes.some((mute) => mute.kind === "check" && mute.name === name);
}

export function isReviewerMuted(mutes: readonly WatchMute[], login: string): boolean {
  return mutes.some((mute) => mute.kind === "reviewer" && sameLogin(mute.login, login));
}

export type FindingDraft = Pick<
  WatchFinding,
  "fingerprint" | "kind" | "check" | "conclusion" | "headSha" | "reviewer" | "reviewState" | "excerpt" | "url"
>;

export function diffPullSnapshots(input: {
  watch: Pick<PullWatch, "repo" | "number" | "url" | "ci" | "reviews" | "mutes">;
  previous: PullSnapshot;
  next: PullSnapshot;
}): FindingDraft[] {
  const { watch, previous, next } = input;
  const drafts: FindingDraft[] = [];
  if (watch.ci) {
    const before = new Set(
      previous.checks
        .filter((check) => check.outcome === "failing")
        .map((check) => checkFingerprint(watch, check, previous.headSha)),
    );
    for (const check of next.checks) {
      if (check.outcome !== "failing") continue;
      const fingerprint = checkFingerprint(watch, check, next.headSha);
      if (before.has(fingerprint) || isCheckMuted(watch.mutes, check.name)) continue;
      drafts.push({
        fingerprint,
        kind: "ci-failed",
        check: check.name,
        conclusion: check.conclusion,
        headSha: next.headSha,
        url: check.url ?? watch.url,
      });
    }
  }
  if (watch.reviews) {
    const before = new Set(previous.reviews.map((review) => review.id));
    for (const review of next.reviews) {
      if (review.state === "other" || before.has(review.id)) continue;
      if (next.author && sameLogin(review.author, next.author)) continue;
      if (isReviewerMuted(watch.mutes, review.author)) continue;
      drafts.push({
        fingerprint: reviewFingerprint(watch, review.id),
        kind: "review",
        reviewer: review.author,
        reviewState: review.state,
        ...(review.excerpt ? { excerpt: review.excerpt } : {}),
        url: watch.url,
      });
    }
  }
  return drafts;
}

function open(finding: WatchFinding): boolean {
  return finding.resolvedAt === undefined && finding.dismissedAt === undefined;
}

export function unseenStreak(findings: readonly WatchFinding[], since?: string): number {
  let count = 0;
  const newestFirst = [...findings].sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  for (const finding of newestFirst) {
    if (since !== undefined && finding.createdAt < since) break;
    if (finding.resolution === "superseded") continue;
    if (finding.delivery === "digest" && !finding.digestId && !finding.seenAt) continue;
    if (finding.seenAt || finding.dismissedAt || finding.feedback) break;
    count += 1;
  }
  return count;
}

function keepNewest<T>(items: readonly T[], limit: number): T[] {
  return items.length > limit ? items.slice(items.length - limit) : [...items];
}

export function applyLook(record: WatchRecord, next: PullSnapshot, context: LookContext): WatchRecord {
  const at = iso(context.now);
  const watch: PullWatch = {
    ...record.watch,
    title: next.title || record.watch.title,
    baselined: true,
    lastCheckedAt: at,
    nextCheckAt: iso(context.now + context.intervalMs),
  };
  delete watch.lastError;
  const drafts =
    record.snapshot && record.watch.baselined
      ? diffPullSnapshots({ watch: record.watch, previous: record.snapshot, next })
      : [];
  const known = new Set(record.findings.map((finding) => finding.fingerprint));
  const fresh = drafts.filter((draft) => !known.has(draft.fingerprint));
  const passing = new Set(next.checks.filter((check) => check.outcome === "passing").map((check) => check.name));
  const failingAgain = new Set(fresh.flatMap((draft) => (draft.check ? [draft.check] : [])));
  let findings = record.findings.map((finding): WatchFinding => {
    if (finding.kind !== "ci-failed" || !finding.check || !open(finding)) return finding;
    if (passing.has(finding.check)) return { ...finding, resolvedAt: at, resolution: "passed" };
    if (failingAgain.has(finding.check)) return { ...finding, resolvedAt: at, resolution: "superseded" };
    return finding;
  });
  findings = keepNewest(
    [
      ...findings,
      ...fresh.map(
        (draft): WatchFinding => ({
          ...draft,
          id: context.newId(),
          watchId: watch.id,
          createdAt: at,
          delivery: record.watch.delivery ?? "immediate",
        }),
      ),
    ],
    WATCH_FINDINGS_LIMIT,
  );
  if (next.state !== "open") {
    watch.status = "ended";
    watch.endReason = next.state;
    delete watch.nextCheckAt;
  } else if (fresh.length > 0 && unseenStreak(findings, watch.unseenSince) >= WATCH_UNSEEN_PAUSE_LIMIT) {
    watch.status = "paused";
    watch.pauseReason = "unseen";
    delete watch.pauseDetail;
    delete watch.nextCheckAt;
  }
  return { version: 1, watch, snapshot: next, findings };
}

export function applyFailure(
  record: WatchRecord,
  failure: GithubFailureClassification,
  context: Pick<LookContext, "now" | "intervalMs" | "retryMs">,
): WatchRecord {
  const watch: PullWatch = { ...record.watch };
  if (failure.state === "unauthenticated" || failure.state === "no-cli") {
    watch.status = "paused";
    watch.pauseReason = failure.state;
    watch.pauseDetail = failure.detail;
    delete watch.nextCheckAt;
    delete watch.lastError;
  } else {
    watch.lastError = failure.detail;
    watch.nextCheckAt = iso(context.now + (failure.state === "unreachable" ? context.retryMs : context.intervalMs));
  }
  return { ...record, watch };
}

export function applyResume(record: WatchRecord, now: number): WatchRecord {
  const at = iso(now);
  const ended = record.watch.status === "ended";
  const watch: PullWatch = {
    ...record.watch,
    status: "active",
    unseenSince: at,
    nextCheckAt: at,
    ...(ended ? { baselined: false } : {}),
  };
  delete watch.pauseReason;
  delete watch.pauseDetail;
  delete watch.endReason;
  return ended ? { version: record.version, watch, findings: record.findings } : { ...record, watch };
}

export function isDue(watch: PullWatch, now: number): boolean {
  if (watch.status !== "active") return false;
  if (watch.nextCheckAt === undefined) return true;
  const due = Date.parse(watch.nextCheckAt);
  return !Number.isFinite(due) || due <= now;
}

export function markSeen(record: WatchRecord, ids: ReadonlySet<string>, now: number): WatchRecord {
  if (!record.findings.some((finding) => ids.has(finding.id) && !finding.seenAt)) return record;
  const at = iso(now);
  return {
    ...record,
    findings: record.findings.map((finding) =>
      ids.has(finding.id) && !finding.seenAt ? { ...finding, seenAt: at } : finding,
    ),
  };
}

export function dismissFinding(record: WatchRecord, id: string, now: number): WatchRecord {
  const at = iso(now);
  return {
    ...record,
    findings: record.findings.map((finding) =>
      finding.id === id && !finding.dismissedAt
        ? { ...finding, seenAt: finding.seenAt ?? at, dismissedAt: at }
        : finding,
    ),
  };
}

function sameMute(left: WatchMute, right: WatchMute): boolean {
  if (left.kind === "check" && right.kind === "check") return left.name === right.name;
  if (left.kind === "reviewer" && right.kind === "reviewer") return sameLogin(left.login, right.login);
  return false;
}

export function removeMute(record: WatchRecord, mute: WatchMute): WatchRecord {
  return {
    ...record,
    watch: { ...record.watch, mutes: record.watch.mutes.filter((entry) => !sameMute(entry, mute)) },
  };
}

function matchesMute(finding: WatchFinding, mute: WatchMute): boolean {
  if (mute.kind === "check") return finding.kind === "ci-failed" && finding.check === mute.name;
  return finding.kind === "review" && finding.reviewer !== undefined && sameLogin(finding.reviewer, mute.login);
}

export function applyFeedback(
  record: WatchRecord,
  input: WatchFeedbackInput,
  now: number,
): WatchRecord | undefined {
  const target = record.findings.find((finding) => finding.id === input.findingId);
  if (!target) return undefined;
  const at = iso(now);
  const reasons =
    input.verdict === "not-useful"
      ? [...new Set(input.reasons ?? [])].filter(
          (reason) =>
            (reason !== "mute-check" || (target.kind === "ci-failed" && Boolean(target.check))) &&
            (reason !== "mute-reviewer" || (target.kind === "review" && Boolean(target.reviewer))),
        )
      : [];
  const note = (input.note ?? "").replace(/\s+/gu, " ").trim().slice(0, WATCH_NOTE_LIMIT);
  const added: WatchMute[] = [];
  if (reasons.includes("mute-check") && target.check) added.push({ kind: "check", name: target.check });
  if (reasons.includes("mute-reviewer") && target.reviewer) added.push({ kind: "reviewer", login: target.reviewer });
  const mutes = [...record.watch.mutes];
  for (const mute of added) if (!mutes.some((entry) => sameMute(entry, mute))) mutes.push(mute);
  const notes = note ? keepNewest([...record.watch.notes, note], WATCH_NOTES_LIMIT) : record.watch.notes;
  const findings = record.findings.map((finding): WatchFinding => {
    if (finding.id === target.id) {
      return {
        ...finding,
        seenAt: finding.seenAt ?? at,
        feedback: {
          verdict: input.verdict,
          ...(reasons.length > 0 ? { reasons } : {}),
          ...(note ? { note } : {}),
          at,
        },
        ...(input.verdict === "not-useful" && !finding.dismissedAt ? { dismissedAt: at } : {}),
      };
    }
    if (!finding.dismissedAt && added.some((mute) => matchesMute(finding, mute)))
      return { ...finding, seenAt: finding.seenAt ?? at, dismissedAt: at };
    return finding;
  });
  return { ...record, watch: { ...record.watch, mutes, notes }, findings };
}
