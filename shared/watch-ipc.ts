
export const WATCH_IPC = {
  read: "agent-control:watch:read",
  create: "agent-control:watch:create",
  remove: "agent-control:watch:remove",
  resume: "agent-control:watch:resume",
  setOptions: "agent-control:watch:set-options",
  unmute: "agent-control:watch:unmute",
  setEnabled: "agent-control:watch:set-enabled",
  setDelivery: "agent-control:watch:set-delivery",
  setDigestCadence: "agent-control:watch:set-digest-cadence",
  markSeen: "agent-control:watch:mark-seen",
  feedback: "agent-control:watch:feedback",
  dismiss: "agent-control:watch:dismiss",
  changed: "agent-control:watch:changed",
} as const;

export const WATCH_INTERVAL_MS = 60 * 60_000;

export const WATCH_UNSEEN_PAUSE_LIMIT = 5;

export type WatchDelivery = "immediate" | "digest" | "silent";

export const WATCH_DELIVERIES: readonly WatchDelivery[] = ["immediate", "digest", "silent"];

export type WatchDigestCadence = "hourly" | "every-4h" | "twice-daily" | "daily";

export const WATCH_DIGEST_CADENCES: readonly WatchDigestCadence[] = ["hourly", "every-4h", "twice-daily", "daily"];

export const DEFAULT_WATCH_DIGEST_CADENCE: WatchDigestCadence = "every-4h";

export const WATCH_DIGEST_INTERVAL_MS: Readonly<Record<WatchDigestCadence, number>> = {
  hourly: 60 * 60_000,
  "every-4h": 4 * 60 * 60_000,
  "twice-daily": 12 * 60 * 60_000,
  daily: 24 * 60 * 60_000,
};

export const WATCH_NOTE_LIMIT = 280;

export type WatchStatus = "active" | "paused" | "ended";

export type WatchPauseReason = "unseen" | "unauthenticated" | "no-cli";

export type WatchEndReason = "merged" | "closed";

export type WatchMute =
  | { kind: "check"; name: string }
  | { kind: "reviewer"; login: string };

export interface PullWatch {
  id: string;
  repo: string;
  number: number;
  title: string;
  url: string;
  workspace?: string;
  ci: boolean;
  reviews: boolean;
  delivery: WatchDelivery;
  status: WatchStatus;
  pauseReason?: WatchPauseReason;
  pauseDetail?: string;
  endReason?: WatchEndReason;
  mutes: WatchMute[];
  notes: string[];
  lastError?: string;
  baselined: boolean;
  createdAt: string;
  lastCheckedAt?: string;
  nextCheckAt?: string;
  unseenSince?: string;
}

export type WatchFindingKind = "ci-failed" | "review";

export type WatchReviewState = "approved" | "changes-requested" | "commented";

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
  fingerprint: string;
  kind: WatchFindingKind;
  check?: string;
  conclusion?: string;
  headSha?: string;
  reviewer?: string;
  reviewState?: WatchReviewState;
  excerpt?: string;
  url: string;
  createdAt: string;
  seenAt?: string;
  dismissedAt?: string;
  resolvedAt?: string;
  resolution?: "passed" | "superseded";
  feedback?: WatchFeedback;
  delivery: WatchDelivery;
  digestId?: string;
  digestedAt?: string;
}

export interface WatchState {
  enabled: boolean;
  digestCadence: WatchDigestCadence;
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
