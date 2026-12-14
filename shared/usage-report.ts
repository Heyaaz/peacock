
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

export interface UsageReportTotals {
  requests: number;
  failedRequests: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  cost: number;
}

export interface UsageReportGroup {
  key: string;
  name: string;
  title?: string;
  totals: UsageReportTotals;
}

export interface UsageReportPeriodGroup {
  key: string;
  totals: UsageReportTotals;
}

export interface UsageReportPeriod {
  start: string;
  end: string;
  totals: UsageReportTotals;
  groups: UsageReportPeriodGroup[];
}

export interface UsageReportAvailable {
  available: true;
  query: UsageReportQuery;
  from: string;
  to: string;
  totals: UsageReportTotals;
  periods: UsageReportPeriod[];
  groups: UsageReportGroup[];
  stale: boolean;
  syncedAt?: string;
  syncError?: string;
}

export type UsageReportUnavailableReason = "no-database" | "schema" | "read-failed";

export interface UsageReportUnavailable {
  available: false;
  reason: UsageReportUnavailableReason;
  detail?: string;
}

export type UsageReport = UsageReportAvailable | UsageReportUnavailable;

export type UsageReportBody = Omit<UsageReportAvailable, "stale" | "syncedAt" | "syncError">;

function oneOf<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return values.find((candidate) => candidate === value);
}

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
