import type {
  UsageReportAvailable,
  UsageReportBody,
  UsageReportGroup,
  UsageReportGroupBy,
  UsageReportInterval,
  UsageReportPeriod,
  UsageReportQuery,
  UsageReportRange,
  UsageReportTotals,
} from "./usage-report.js";


export const TOP_GROUP_COUNT = 5;

const DAY_MS = 86_400_000;

export function emptyUsageTotals(): UsageReportTotals {
  return {
    requests: 0,
    failedRequests: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cost: 0,
  };
}

export function addUsageTotals(target: UsageReportTotals, source: UsageReportTotals): void {
  target.requests += source.requests;
  target.failedRequests += source.failedRequests;
  target.inputTokens += source.inputTokens;
  target.cacheReadTokens += source.cacheReadTokens;
  target.cacheWriteTokens += source.cacheWriteTokens;
  target.outputTokens += source.outputTokens;
  target.totalTokens += source.totalTokens;
  target.cost += source.cost;
}

export function defaultUsageInterval(range: UsageReportRange): UsageReportInterval {
  if (range === "90d") return "week";
  if (range === "12m") return "month";
  return "day";
}

function dayMs(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, date ?? 1);
}

function dayOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function addDays(day: string, count: number): string {
  return dayOf(dayMs(day) + count * DAY_MS);
}

export function localDay(date: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function localDayStart(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year ?? 1970, (month ?? 1) - 1, date ?? 1).getTime();
}

const RANGE_DAYS: Record<Exclude<UsageReportRange, "12m">, number> = { "7d": 7, "30d": 30, "90d": 90 };

export function usageRangeDays(range: UsageReportRange, now: Date): { from: string; to: string } {
  const to = localDay(now);
  if (range === "12m") {
    const year = Number(to.slice(0, 4));
    const month = Number(to.slice(5, 7));
    const first = year * 12 + (month - 1) - 11;
    const fromYear = Math.floor(first / 12);
    const fromMonth = (first % 12) + 1;
    return { from: `${String(fromYear).padStart(4, "0")}-${String(fromMonth).padStart(2, "0")}-01`, to };
  }
  return { from: addDays(to, -(RANGE_DAYS[range] - 1)), to };
}

export function usageRangeBounds(days: { from: string; to: string }): { fromMs: number; toMs: number } {
  return { fromMs: localDayStart(days.from), toMs: localDayStart(addDays(days.to, 1)) };
}

export function bucketStart(day: string, interval: UsageReportInterval): string {
  if (interval === "day") return day;
  if (interval === "month") return `${day.slice(0, 7)}-01`;
  const weekday = new Date(dayMs(day)).getUTCDay();
  return addDays(day, -((weekday + 6) % 7));
}

function lastDayOfMonth(first: string): string {
  const year = Number(first.slice(0, 4));
  const month = Number(first.slice(5, 7));
  return dayOf(Date.UTC(year, month, 1) - DAY_MS);
}

export interface UsagePeriodSpan {
  bucket: string;
  start: string;
  end: string;
}

export function usagePeriodSpans(from: string, to: string, interval: UsageReportInterval): UsagePeriodSpan[] {
  const spans: UsagePeriodSpan[] = [];
  let start = from;
  while (start <= to) {
    const bucket = bucketStart(start, interval);
    const bucketEnd =
      interval === "day" ? start : interval === "week" ? addDays(bucket, 6) : lastDayOfMonth(bucket);
    const end = bucketEnd < to ? bucketEnd : to;
    spans.push({ bucket, start, end });
    start = addDays(end, 1);
  }
  return spans;
}

export interface UsageDayRow extends UsageReportTotals {
  day: string;
  key: string;
  name: string;
}

function lastSegment(folder: string): string {
  const trimmed = folder.replace(/[\\/]+$/u, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return (index >= 0 ? trimmed.slice(index + 1) : trimmed) || folder;
}

export function groupDisplay(
  groupBy: UsageReportGroupBy,
  key: string,
  name: string,
): { name: string; title?: string } {
  if (groupBy === "project") return { name: lastSegment(key), title: key };
  if (groupBy === "model") return { name: name || key, ...(key && key !== name ? { title: key } : {}) };
  return { name: name || key };
}

export function distinctGroupNames(groupBy: UsageReportGroupBy, groups: UsageReportGroup[]): UsageReportGroup[] {
  if (groupBy === "agent") return groups;
  const seen = new Map<string, number>();
  for (const group of groups) seen.set(group.name, (seen.get(group.name) ?? 0) + 1);
  return groups.map((group) => {
    if ((seen.get(group.name) ?? 0) < 2) return group;
    if (groupBy === "model") {
      const slash = group.key.indexOf("/");
      const provider = slash > 0 ? group.key.slice(0, slash) : "";
      return provider ? { ...group, name: `${group.name} · ${provider}` } : group;
    }
    const parts = group.key.split(/[\\/]/u).filter(Boolean);
    return parts.length >= 2 ? { ...group, name: parts.slice(-2).join("/") } : group;
  });
}

function compareGroups(left: UsageReportGroup, right: UsageReportGroup): number {
  return (
    right.totals.totalTokens - left.totals.totalTokens ||
    right.totals.requests - left.totals.requests ||
    (left.key < right.key ? -1 : left.key > right.key ? 1 : 0)
  );
}

export function buildUsageReport(
  rows: readonly UsageDayRow[],
  query: UsageReportQuery,
  now: Date,
): UsageReportBody {
  const { from, to } = usageRangeDays(query.range, now);
  const spans = usagePeriodSpans(from, to, query.interval);
  const indexOf = new Map(spans.map((span, index) => [span.bucket, index]));
  const periodTotals = spans.map(() => emptyUsageTotals());
  const periodGroups = spans.map(() => new Map<string, UsageReportTotals>());
  const groupTotals = new Map<string, { name: string; totals: UsageReportTotals }>();
  const totals = emptyUsageTotals();

  for (const row of rows) {
    if (row.day < from || row.day > to) continue;
    const index = indexOf.get(bucketStart(row.day, query.interval));
    const period = index === undefined ? undefined : periodTotals[index];
    const inPeriod = index === undefined ? undefined : periodGroups[index];
    if (index === undefined || !period || !inPeriod) continue;
    addUsageTotals(totals, row);
    addUsageTotals(period, row);
    let overall = groupTotals.get(row.key);
    if (!overall) {
      overall = { name: row.name, totals: emptyUsageTotals() };
      groupTotals.set(row.key, overall);
    }
    addUsageTotals(overall.totals, row);
    let slice = inPeriod.get(row.key);
    if (!slice) {
      slice = emptyUsageTotals();
      inPeriod.set(row.key, slice);
    }
    addUsageTotals(slice, row);
  }

  const groups: UsageReportGroup[] = distinctGroupNames(
    query.groupBy,
    [...groupTotals].map(([key, group]) => ({
      key,
      ...groupDisplay(query.groupBy, key, group.name),
      totals: group.totals,
    })),
  );
  groups.sort(compareGroups);
  const rank = new Map(groups.map((group, index) => [group.key, index]));

  const periods: UsageReportPeriod[] = spans.map((span, index) => ({
    start: span.start,
    end: span.end,
    totals: periodTotals[index] ?? emptyUsageTotals(),
    groups: [...(periodGroups[index] ?? [])]
      .sort((left, right) => (rank.get(left[0]) ?? 0) - (rank.get(right[0]) ?? 0))
      .map(([key, slice]) => ({ key, totals: slice })),
  }));

  return { available: true, query, from, to, totals, periods, groups };
}

export interface UsageChartBar {
  start: string;
  end: string;
  segments: number[];
  other: number;
  total: number;
}

export interface UsageChartModel {
  top: UsageReportGroup[];
  hasOther: boolean;
  bars: UsageChartBar[];
  max: number;
}

export function usageChartModel(
  report: Pick<UsageReportAvailable, "groups" | "periods">,
  topCount = TOP_GROUP_COUNT,
): UsageChartModel {
  const top = report.groups.slice(0, topCount).filter((group) => group.totals.totalTokens > 0);
  const slot = new Map(top.map((group, index) => [group.key, index]));
  const bars = report.periods.map((period): UsageChartBar => {
    const segments = top.map(() => 0);
    let other = 0;
    for (const group of period.groups) {
      const index = slot.get(group.key);
      if (index === undefined) other += group.totals.totalTokens;
      else segments[index] = (segments[index] ?? 0) + group.totals.totalTokens;
    }
    return {
      start: period.start,
      end: period.end,
      segments,
      other,
      total: segments.reduce((sum, value) => sum + value, 0) + other,
    };
  });
  return {
    top,
    hasOther: bars.some((bar) => bar.other > 0),
    bars,
    max: bars.reduce((tallest, bar) => Math.max(tallest, bar.total), 0),
  };
}

export function axisTicks(max: number, target = 4): { top: number; ticks: number[] } {
  if (!(max > 0) || !Number.isFinite(max)) return { top: 1, ticks: [0, 1] };
  const rough = max / target;
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const residual = rough / magnitude;
  const step = (residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 5 ? 5 : 10) * magnitude;
  const count = Math.ceil(max / step - 1e-9);
  return { top: count * step, ticks: Array.from({ length: count + 1 }, (_, index) => index * step) };
}

export function csvCell(value: string | number): string {
  if (typeof value === "number") return String(value);
  const text = /^[=+\-@\t\r]/u.test(value) ? `'${value}` : value;
  return /[",\r\n]/u.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsv(rows: readonly (readonly (string | number)[])[]): string {
  return `\uFEFF${rows.map((row) => row.map(csvCell).join(",")).join("\r\n")}\r\n`;
}

export function usageReportCsvRows(
  report: Pick<UsageReportAvailable, "groups" | "periods">,
  headers: readonly string[],
  nameOf: (group: UsageReportGroup) => string,
): (string | number)[][] {
  const groups = new Map(report.groups.map((group) => [group.key, group]));
  return [
    [...headers],
    ...report.periods.flatMap((period) =>
      period.groups.map((entry) => {
        const group = groups.get(entry.key);
        return [
          period.start,
          group ? nameOf(group) : entry.key,
          entry.totals.requests,
          entry.totals.inputTokens,
          entry.totals.cacheReadTokens,
          entry.totals.cacheWriteTokens,
          entry.totals.outputTokens,
          entry.totals.totalTokens,
          entry.totals.cost,
        ];
      }),
    ),
  ];
}

export function usageReportFilename(report: Pick<UsageReportAvailable, "from" | "to" | "query">): string {
  return `peacock-usage-${report.from}_${report.to}-${report.query.groupBy}-${report.query.interval}.csv`;
}
