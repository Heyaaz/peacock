/**
 * The usage report: what GJC's own call log (`stats.db`) says about tokens, requests and cost
 * over a range of local days, cut by day, week or month and by model, project or agent role.
 *
 * Days are the user's local calendar days, as a window on a desktop shows them. A day is written
 * `YYYY-MM-DD` and carries no zone; only the main process turns a day into the instants it covers.
 */

export const USAGE_REPORT_RANGES = ["7d", "30d", "90d", "12m"] as const;
export type UsageReportRange = (typeof USAGE_REPORT_RANGES)[number];

export const USAGE_REPORT_INTERVALS = ["day", "week", "month"] as const;
export type UsageReportInterval = (typeof USAGE_REPORT_INTERVALS)[number];

export const USAGE_REPORT_GROUPINGS = ["model", "project", "agent"] as const;
export type UsageReportGroupBy = (typeof USAGE_REPORT_GROUPINGS)[number];

export interface UsageReportQuery {
  range: UsageReportRange;
  interval: UsageReportInterval;
  groupBy: UsageReportGroupBy;
}

/**
 * Counts for any slice of the log.
 *
 * `inputTokens` is the input that was neither read from nor written to the prompt cache, so the
 * four token fields never overlap and `totalTokens` is their sum.
 */
export interface UsageReportTotals {
  requests: number;
  /** Calls whose stop reason is `error` or `aborted`. */
  failedRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number;
}

/** One model, project or agent role over the whole range, as the rows under the chart list it. */
export interface UsageReportGroup {
  /** What the log groups by: `provider/model`, a folder path, or the agent role as GJC wrote it. */
  key: string;
  /** What a row calls it: the model, the folder's last segment, or the role. */
  name: string;
  /** The full text behind `name` when it is shortened (a project's whole path). */
  title?: string;
  totals: UsageReportTotals;
}

export interface UsageReportPeriodGroup {
  key: string;
  totals: UsageReportTotals;
}

/**
 * One bar: the days from `start` to `end`, both included. The first and last period of a range
 * are cut to the range, so a week that began before the range starts on its first day.
 */
export interface UsageReportPeriod {
  start: string;
  end: string;
  totals: UsageReportTotals;
  /** The groups that made requests in the period, in the order of `UsageReportAvailable.groups`. */
  groups: UsageReportPeriodGroup[];
}

export interface UsageReportAvailable {
  available: true;
  query: UsageReportQuery;
  /** The first and last local day of the range, both included. */
  from: string;
  to: string;
  totals: UsageReportTotals;
  /** Every period of the range in order, including those with no requests. */
  periods: UsageReportPeriod[];
  /** Largest first by total tokens. */
  groups: UsageReportGroup[];
  /** The log could not be brought up to date, so the newest requests may be missing. */
  stale: boolean;
  /** When the log was last brought up to date by this app (ISO). */
  syncedAt?: string;
  /** Why the last synchronization failed. */
  syncError?: string;
}

/**
 * - `no-database`: GJC has not written a log on this Mac.
 * - `schema`: the log is not shaped the way this app reads it.
 * - `read-failed`: the file exists but could not be read.
 */
export type UsageReportUnavailableReason = "no-database" | "schema" | "read-failed";

export interface UsageReportUnavailable {
  available: false;
  reason: UsageReportUnavailableReason;
  detail?: string;
}

export type UsageReport = UsageReportAvailable | UsageReportUnavailable;

/** A report as read from the log, before the service says whether the log was up to date. */
export type UsageReportBody = Omit<UsageReportAvailable, "stale" | "syncedAt" | "syncError">;

function oneOf<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return values.find((candidate) => candidate === value);
}

/** The query a window sent, or an error when any part is not one of the allowed choices. */
export function parseUsageReportQuery(value: unknown): UsageReportQuery {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Usage report query is invalid");
  const candidate = value as Record<string, unknown>;
  const range = oneOf(candidate.range, USAGE_REPORT_RANGES);
  const interval = oneOf(candidate.interval, USAGE_REPORT_INTERVALS);
  const groupBy = oneOf(candidate.groupBy, USAGE_REPORT_GROUPINGS);
  if (!range) throw new Error("Usage report range is invalid");
  if (!interval) throw new Error("Usage report interval is invalid");
  if (!groupBy) throw new Error("Usage report grouping is invalid");
  return { range, interval, groupBy };
}
