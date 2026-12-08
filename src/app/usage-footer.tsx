import { Gauge } from "lucide-react";
import { useEffect, useState } from "react";
import type {
  ModelUsageDesktopBridge,
  ModelUsageNote,
  ModelUsageReport,
  ModelUsageRow,
  ModelUsageSource,
  ModelUsageWindow,
} from "../../shared/model-usage";
import { locale, t } from "../i18n";

/** The providers' traces move at the speed of a session, not a second. */
const POLL_MS = 60_000;

function windowLabel(window: ModelUsageWindow): string {
  if (window.kind === "five_hour") return t("5시간");
  if (window.kind === "weekly") return t("주간");
  return window.label ?? t("모델");
}

function level(remainingPercent: number): "low" | "mid" | "high" {
  if (remainingPercent <= 10) return "low";
  if (remainingPercent <= 30) return "mid";
  return "high";
}

function noteText(note: ModelUsageNote | undefined): string {
  switch (note) {
    case "no_local_record":
      return t("로컬 기록이 아직 없습니다");
    case "cli_missing":
      return t("agy를 찾지 못했습니다");
    case "read_failed":
      return t("agy가 한도를 답하지 않았습니다");
    case "cli_failed":
      return t("agy를 실행하지 못했습니다");
    default:
      return t("기록 없음");
  }
}

/** "12분 전 기록": the numbers are only as new as the session that wrote them. */
function ageText(recordedAt: string | undefined): string {
  if (!recordedAt) return "";
  const at = Date.parse(recordedAt);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  if (minutes < 1) return t("방금 기록");
  if (minutes < 60) return t`${minutes}분 전 기록`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t`${hours}시간 전 기록`;
  return t("하루 이상 전 기록");
}

function resetText(resetsAt: string | undefined): string {
  if (!resetsAt) return "";
  const date = new Date(resetsAt);
  if (Number.isNaN(date.getTime())) return "";
  const sameDay = date.toDateString() === new Date().toDateString();
  return date.toLocaleString(
    locale(),
    sameDay
      ? { hour: "2-digit", minute: "2-digit" }
      : { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" },
  );
}

/**
 * The limits row closest to running out, shown when the provider names none as the
 * signed-in one.
 *
 * A provider can meter more than one name -- two Claude sign-ins, or Antigravity's
 * model groups -- and mixing the smallest of one row's windows with the smallest of
 * another's reported a five-hour number and a weekly number from different accounts,
 * which read as if one window decided the other. The row shows the account or group
 * that will hit a limit first, and the rail's count says more rows are behind it.
 */
function bindingRow(source: ModelUsageSource): ModelUsageRow | undefined {
  let binding: ModelUsageRow | undefined;
  let worst = Number.POSITIVE_INFINITY;
  for (const row of source.rows) {
    const lowest = Math.min(...row.windows.map((window) => window.remainingPercent));
    if (lowest < worst) {
      worst = lowest;
      binding = row;
    }
  }
  return binding;
}

/** The rolling windows of that row, five-hour before weekly, or its named limit. */
function headlineWindows(row: ModelUsageRow): ModelUsageWindow[] {
  const rolling = ["five_hour", "weekly"].flatMap((kind) => {
    const window = row.windows.find((candidate) => candidate.kind === kind);
    return window ? [window] : [];
  });
  if (rolling.length > 0) return rolling;
  const named = [...row.windows].sort(
    (left, right) => left.remainingPercent - right.remainingPercent,
  )[0];
  return named ? [named] : [];
}

/**
 * What is left of each subscription, at the foot of the rail.
 *
 * The rail shows the sign-in its provider's CLI is on -- counting the other accounts
 * behind it -- or each meter the provider keeps apart, once that meter has been used.
 * The full breakdown, unused quotas included, sits behind the header.
 */
export function UsageFooter({ bridge }: { bridge?: ModelUsageDesktopBridge }) {
  // The desktop rail is the only place this renders; a static render (tests, the
  // web build) has no host to ask.
  const host = bridge ?? (typeof window === "undefined" ? undefined : window.agentControlDesktop?.usage);
  const [report, setReport] = useState<ModelUsageReport | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!host) return;
    let active = true;
    const load = () => {
      host.read().then(
        (next) => {
          if (active) setReport(next);
        },
        () => undefined,
      );
    };
    load();
    const timer = setInterval(load, POLL_MS);
    window.addEventListener("focus", load);
    return () => {
      active = false;
      clearInterval(timer);
      window.removeEventListener("focus", load);
    };
  }, [host]);
  if (!host || !report) return null;
  const sources = report.sources.filter((source) => source.rows.length > 0);
  if (sources.length === 0 && !open) return null;
  return (
    <div className="usage-footer">
      <button
        type="button"
        className="usage-footer__head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <Gauge size={13} aria-hidden="true" />
        <span>{t("한도")}</span>
        <small aria-hidden="true">{open ? "▾" : "▸"}</small>
      </button>
      {sources.length > 0 && (
        <div className="usage-footer__rows">
          {sources.flatMap((source) => {
            // One sign-in at a time, so the rail leads with it and counts the rest.
            // Separate meters each get a line once they have been used: a quota at
            // 100% is not something the rail has to keep in view, and the breakdown
            // behind the header still lists it. A provider's only meter always shows.
            const used = source.rows.filter((row) =>
              row.windows.some((window) => window.remainingPercent < 100),
            );
            const shown = source.rowKind === "account"
              ? [source.rows.find((row) => row.active) ?? bindingRow(source)].filter(
                  (row): row is ModelUsageRow => row !== undefined,
                )
              : used.length > 0
                ? used
                : [bindingRow(source)].filter((row): row is ModelUsageRow => row !== undefined);
            return shown.map((row) => {
              const headline = headlineWindows(row);
              if (headline.length === 0) return null;
              const worst = Math.min(...headline.map((window) => window.remainingPercent));
              const hidden = source.rowKind === "account" ? source.rows.length - 1 : 0;
              return (
                <div
                  className="usage-footer__row"
                  key={`${source.id}-${row.label}`}
                  title={source.rowKind === "account"
                    ? source.rows.map((candidate) => candidate.label).join("\n")
                    : `${source.label} · ${row.label}`}
                >
                  <span
                    className={`usage-footer__dot usage-footer__dot--${level(worst)}`}
                    aria-hidden="true"
                  />
                  <span className="usage-footer__name">
                    {source.rowKind === "account" ? source.label : row.label}
                  </span>
                  <span className="usage-footer__value">
                    {headline.map((window) => (
                      <span
                        className="usage-footer__stat"
                        key={`${window.kind}-${window.label ?? ""}`}
                      >
                        <span className="usage-footer__window-name">{windowLabel(window)}</span>{" "}
                        <strong>{Math.round(window.remainingPercent)}%</strong>
                      </span>
                    ))}
                    {hidden > 0 && <span className="usage-footer__more">{`+${hidden}`}</span>}
                  </span>
                </div>
              );
            });
          })}
        </div>
      )}
      {open && (
        <div className="usage-footer__detail">
          {report.sources.map((source) => {
            const age = ageText(source.recordedAt);
            return (
              <div className="usage-footer__source" key={source.id}>
                <strong>
                  {source.label}
                  {age && <em>{age}</em>}
                </strong>
                {source.rows.length === 0 && <small>{noteText(source.note)}</small>}
                {source.rows.map((row) => (
                  <div className="usage-footer__line" key={row.label}>
                    <span className="usage-footer__line-name">
                      {row.label}
                      {row.active && <em>{t("사용 중")}</em>}
                    </span>
                    {row.windows.map((window) => {
                      const reset = resetText(window.resetsAt);
                      return (
                        <span
                          className={`usage-footer__window usage-footer__window--${level(window.remainingPercent)}`}
                          key={`${window.kind}-${window.label ?? ""}`}
                        >
                          {windowLabel(window)} {Math.round(window.remainingPercent)}%
                          {reset && (
                            <em>
                              {" "}
                              · {t("리셋")} {reset}
                            </em>
                          )}
                        </span>
                      );
                    })}
                  </div>
                ))}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
