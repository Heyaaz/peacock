import type {
  UsageReportGroup,
  UsageReportGroupBy,
  UsageReportInterval,
} from "../../shared/usage-report";
import { locale, t } from "../i18n";

/**
 * How the usage report writes its numbers, dates and names. Everything reads `locale()` when it is
 * called, so a language switch is picked up on the next render.
 */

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

/** A count of tokens as a tile or an axis writes it, 1.2M, and in full where it is pointed at. */
export function compactNumber(value: number): string {
  return numberFormat("compact", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

export function exactNumber(value: number): string {
  return numberFormat("exact", { maximumFractionDigits: 0 }).format(value);
}

/** What part of the whole a value is, "42.5%", or "0%" of nothing. */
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

/** The days are zoneless, so they are read and written as UTC midnights: the zone cannot shift them. */
function dayDate(day: string): Date {
  return new Date(`${day}T00:00:00Z`);
}

function dateFormat(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat(locale(), { ...options, timeZone: "UTC" });
}

/** A day as the range line writes it: "2026년 12월 11일". */
export function dayText(day: string): string {
  return dateFormat({ year: "numeric", month: "long", day: "numeric" }).format(dayDate(day));
}

/** A period's start under its bar: "12월 1일", or "2026년 12월" for a month. */
export function periodTick(period: { start: string }, interval: UsageReportInterval): string {
  return interval === "month"
    ? dateFormat({ year: "numeric", month: "short" }).format(dayDate(period.start))
    : dateFormat({ month: "short", day: "numeric" }).format(dayDate(period.start));
}

/** A period as its tooltip names it: a day with its weekday, a week by its first and last day, a month. */
export function periodName(period: { start: string; end: string }, interval: UsageReportInterval): string {
  if (interval === "month") return dateFormat({ year: "numeric", month: "long" }).format(dayDate(period.start));
  const short = dateFormat({ month: "short", day: "numeric" });
  if (interval === "week" && period.start !== period.end)
    return `${short.format(dayDate(period.start))} – ${short.format(dayDate(period.end))}`;
  return dateFormat({ weekday: "short", year: "numeric", month: "short", day: "numeric" }).format(
    dayDate(period.start),
  );
}

/** The word for a group: roles are worded here, models and projects are shown as the log has them. */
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
