import type {
  UsageReportGroup,
  UsageReportGroupBy,
  UsageReportInterval,
} from "../../shared/usage-report";
import { locale, t } from "../i18n";


const formats = new Map<string, Intl.NumberFormat>();

function numberFormat(kind: string, options: Intl.NumberFormatOptions): Intl.NumberFormat {
  const key = `${locale()}|${kind}`;
  let format = formats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(locale(), options);
    formats.set(key, format);
  }
  return format;
}

export function compactNumber(value: number): string {
  return numberFormat("compact", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

export function exactNumber(value: number): string {
  return numberFormat("exact", { maximumFractionDigits: 0 }).format(value);
}

export function shareText(part: number, whole: number): string {
  return numberFormat("percent", { style: "percent", maximumFractionDigits: 1 }).format(
    whole > 0 ? part / whole : 0,
  );
}

export function moneyText(value: number): string {
  return `$${numberFormat("money", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)}`;
}

export function moneyExactText(value: number): string {
  return `$${numberFormat("money-exact", { minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(value)}`;
}

function dayDate(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

function dateFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale(), { ...options, timeZone: "UTC" });
}

export function dayText(day: string): string {
  return dateFormat({ year: "numeric", month: "long", day: "numeric" }).format(dayDate(day));
}

export function periodTick(period: { start: string }, interval: UsageReportInterval): string {
  return interval === "month"
    ? dateFormat({ year: "numeric", month: "short" }).format(dayDate(period.start))
    : dateFormat({ month: "short", day: "numeric" }).format(dayDate(period.start));
}

export function periodName(period: { start: string; end: string }, interval: UsageReportInterval): string {
  if (interval === "month") return dateFormat({ year: "numeric", month: "long" }).format(dayDate(period.start));
  const short = dateFormat({ month: "short", day: "numeric" });
  if (interval === "week" && period.start !== period.end)
    return `${short.format(dayDate(period.start))} – ${short.format(dayDate(period.end))}`;
  return dateFormat({ weekday: "short", year: "numeric", month: "short", day: "numeric" }).format(
    dayDate(period.start),
  );
}

export function groupLabel(groupBy: UsageReportGroupBy, group: Pick<UsageReportGroup, "key" | "name">): string {
  if (groupBy === "agent") {
    if (group.key === "default") return t("메인");
    if (group.key === "unknown" || !group.key) return t("알 수 없음");
    return group.name || group.key;
  }
  return group.name || t("알 수 없음");
}

export function groupingHeading(groupBy: UsageReportGroupBy): string {
  if (groupBy === "project") return t("프로젝트별");
  if (groupBy === "agent") return t("에이전트 역할별");
  return t("모델별");
}
