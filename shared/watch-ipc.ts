/**
 * Watching a pull request (#256): while the app runs, the main process reads one pull request's
 * checks and reviews on a timer, and what changed since the last look becomes a finding in the
 * inbox's "찾아온 것" section, which the Dock badge never counts.
 *
 * Everything here is read-only against GitHub, and nothing carries a credential: `gh` owns the
 * login. A watch is keyed by `repo` and `number`; the local folder it was started from is only a
 * label, so a moved or deleted checkout does not stop it.
 */

export const WATCH_IPC = {
  read: "agent-control:watch:read",
  create: "agent-control:watch:create",
  remove: "agent-control:watch:remove",
  resume: "agent-control:watch:resume",
  setOptions: "agent-control:watch:set-options",
  unmute: "agent-control:watch:unmute",
  /** The one switch for every watch (설정 › 일반). */
  setEnabled: "agent-control:watch:set-enabled",
  /** How one watch reaches the person: at once, in the next digest, or only in the inbox. */
  setDelivery: "agent-control:watch:set-delivery",
  /** How often the digest gathers what the digest watches found. */
  setDigestCadence: "agent-control:watch:set-digest-cadence",
  markSeen: "agent-control:watch:mark-seen",
  feedback: "agent-control:watch:feedback",
  dismiss: "agent-control:watch:dismiss",
  /** Pushed to every window after any change, with the whole state. */
  changed: "agent-control:watch:changed",
} as const;

/** How often one watch looks, at most. */
export const WATCH_INTERVAL_MS = 60 * 60_000;

/**
 * Findings in a row nobody saw before the watch pauses itself. Seeing counts as an answer, so a
 * watch the person reads stays on without a thumb on every row.
 */
export const WATCH_UNSEEN_PAUSE_LIMIT = 5;

/**
 * How a finding reaches the person. `immediate` is one notification per finding, `digest` waits
 * for the next digest (one notification for all of them, and one card in the inbox), and `silent`
 * is the inbox alone. A watch has one; each finding keeps the one its watch had when it was found.
 */
export type WatchDelivery = "immediate" | "digest" | "silent";

export const WATCH_DELIVERIES: readonly WatchDelivery[] = ["immediate", "digest", "silent"];

/** How often the digest runs, for every digest watch at once. */
export type WatchDigestCadence = "hourly" | "every-4h" | "twice-daily" | "daily";

export const WATCH_DIGEST_CADENCES: readonly WatchDigestCadence[] = ["hourly", "every-4h", "twice-daily", "daily"];

export const DEFAULT_WATCH_DIGEST_CADENCE: WatchDigestCadence = "every-4h";

export const WATCH_DIGEST_INTERVAL_MS: Readonly<Record<WatchDigestCadence, number>> = {
  hourly: 60 * 60_000,
  "every-4h": 4 * 60 * 60_000,
  "twice-daily": 12 * 60 * 60_000,
  daily: 24 * 60 * 60_000,
};

/** The longest line the person can leave with a thumbs-down. */
export const WATCH_NOTE_LIMIT = 280;

export type WatchStatus = "active" | "paused" | "ended";

/**
 * Why a watch stopped looking until the person turns it back on: findings piled up unseen, or
 * `gh` cannot answer for anything (no login, no CLI). A network that cannot reach GitHub is not
 * a pause; the watch tries again by itself.
 */
export type WatchPauseReason = "unseen" | "unauthenticated" | "no-cli";

/** The pull request is no longer open, so there is nothing left to watch. */
export type WatchEndReason = "merged" | "closed";

/** What a thumbs-down turned into: a check or a reviewer this watch no longer reports. */
export type WatchMute =
  | { kind: "check"; name: string }
  | { kind: "reviewer"; login: string };

export interface PullWatch {
  id: string;
  /** `owner/name` of the repository the pull request is in. */
  repo: string;
  number: number;
  /** The pull request's title, as of the last look. */
  title: string;
  url: string;
  /** The folder the watch was started from; a label, never read. */
  workspace?: string;
  /** Report checks that start failing. */
  ci: boolean;
  /** Report new reviews from other people. */
  reviews: boolean;
  /** How what this watch finds reaches the person. */
  delivery: WatchDelivery;
  status: WatchStatus;
  pauseReason?: WatchPauseReason;
  /** `gh`'s own words for a pause on `gh`, redacted. */
  pauseDetail?: string;
  endReason?: WatchEndReason;
  mutes: WatchMute[];
  /** The person's own lines from thumbs-down; kept to read, not applied. */
  notes: string[];
  /** Why the last look failed when the watch went on anyway (offline, an API refusal). */
  lastError?: string;
  /** False until a look has recorded what the pull request looked like when the watch began. */
  baselined: boolean;
  createdAt: string;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  /** Unseen findings from before this time do not count toward a pause; set by turning it back on. */
  unseenSince?: string;
}

export type WatchFindingKind = "ci-failed" | "review";

export type WatchReviewState = "approved" | "changes-requested" | "commented";

/** The reasons a thumbs-down offers. The first two become a mute on the watch. */
export const WATCH_NOT_USEFUL_REASONS = [
  "mute-check",
  "mute-reviewer",
  "already-known",
  "not-important",
] as const;
export type WatchNotUsefulReason = (typeof WATCH_NOT_USEFUL_REASONS)[number];

export interface WatchFeedback {
  verdict: "useful" | "not-useful";
  reasons?: WatchNotUsefulReason[];
  note?: string;
  at: string;
}

export interface WatchFinding {
  id: string;
  watchId: string;
  /** What makes two findings the same: the check, commit and conclusion, or the review id. */
  fingerprint: string;
  kind: WatchFindingKind;
  /** A failing check's name, with its workflow when it has one. */
  check?: string;
  /** GitHub's word for how the check ended, such as `FAILURE`. */
  conclusion?: string;
  headSha?: string;
  reviewer?: string;
  reviewState?: WatchReviewState;
  /** The start of the review's text, one line. */
  excerpt?: string;
  /** The check's page or the pull request. */
  url: string;
  createdAt: string;
  seenAt?: string;
  dismissedAt?: string;
  /**
   * A failing check that later passed (`passed`), or that failed again on a newer commit, whose
   * newer finding replaces it (`superseded`).
   */
  resolvedAt?: string;
  resolution?: "passed" | "superseded";
  feedback?: WatchFeedback;
  /** Its watch's delivery when it was found. */
  delivery: WatchDelivery;
  /** The digest a `digest` finding went out in; absent while it waits for the next one. */
  digestId?: string;
  digestedAt?: string;
}

export interface WatchState {
  /** The global switch; off means no watch looks, whatever its own status. */
  enabled: boolean;
  digestCadence: WatchDigestCadence;
  /** When the last digest ran, and when the next one is due. */
  lastDigestAt?: string;
  nextDigestAt?: string;
  watches: PullWatch[];
  findings: WatchFinding[];
}

export interface PullWatchInput {
  repo: string;
  number: number;
  title: string;
  workspace?: string;
}

export interface WatchFeedbackInput {
  findingId: string;
  verdict: "useful" | "not-useful";
  reasons?: WatchNotUsefulReason[];
  note?: string;
}

export interface WatchDesktopBridge {
  read(): Promise<WatchState>;
  /** Starts watching, or turns an existing watch of the same pull request back on. */
  create(input: PullWatchInput): Promise<PullWatch>;
  remove(id: string): Promise<void>;
  resume(id: string): Promise<PullWatch>;
  setOptions(id: string, options: { ci: boolean; reviews: boolean }): Promise<PullWatch>;
  unmute(id: string, mute: WatchMute): Promise<PullWatch>;
  setEnabled(enabled: boolean): Promise<boolean>;
  setDelivery(id: string, delivery: WatchDelivery): Promise<PullWatch>;
  setDigestCadence(cadence: WatchDigestCadence): Promise<WatchDigestCadence>;
  markSeen(findingIds: string[]): Promise<void>;
  feedback(input: WatchFeedbackInput): Promise<void>;
  dismiss(findingId: string): Promise<void>;
  onChanged(listener: (state: WatchState) => void): () => void;
}
