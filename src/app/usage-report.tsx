import { Download } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ManagementDesktopBridge, ManagementSnapshot } from "../../shared/agent-contract";
import {
  USAGE_REPORT_INTERVALS,
  type UsageReport,
  type UsageReportAvailable,
  type UsageReportGroupBy,
  type UsageReportInterval,
  type UsageReportRange,
  type UsageReportUnavailable,
} from "../../shared/usage-report";
import {
  axisTicks,
  defaultUsageInterval,
  toCsv,
  usageChartModel,
  usageReportCsvRows,
  usageReportFilename,
  type UsageChartBar,
  type UsageChartModel,
} from "../../shared/usage-report-model";
import { locale, t } from "../i18n";
import { Dropdown } from "./primitives";
import {
  compactNumber,
  dayText,
  exactNumber,
  groupLabel,
  groupingHeading,
  moneyExactText,
  moneyText,
  periodName,
  periodTick,
  shareText,
} from "./usage-report-format";

/** How many group rows are listed before the rest are folded away. */
const VISIBLE_GROUPS = 10;
/** About how many labels fit under the bars. */
const MAX_TICK_LABELS = 8;

const SERIES_CLASSES = ["usage-series-1", "usage-series-2", "usage-series-3", "usage-series-4", "usage-series-5"];
const OTHER_CLASS = "usage-series-other";

function seriesClass(index: number, charted: number): string {
  return index < charted ? (SERIES_CLASSES[index] ?? OTHER_CLASS) : OTHER_CLASS;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Saves text as a file the way a browser does: the host shows its own save dialog. */
function downloadText(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // after the click has been handed to the host
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function totalInput(totals: { inputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }): number {
  return totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
}

/** The range's totals as five tiles. Input counts what was read from and written to the cache too. */
function UsageTiles({ report }: { report: UsageReportAvailable }) {
  const { totals } = report;
  const input = totalInput(totals);
  const tiles: { id: string; label: string; value: string; title: string; note?: string }[] = [
    { id: "total", label: t("총 토큰"), value: compactNumber(totals.totalTokens), title: exactNumber(totals.totalTokens) },
    {
      id: "input",
      label: t("입력 토큰"),
      value: compactNumber(input),
      title: exactNumber(input),
      note: t`캐시에서 ${shareText(totals.cacheReadTokens, input)}`,
    },
    { id: "output", label: t("출력 토큰"), value: compactNumber(totals.outputTokens), title: exactNumber(totals.outputTokens) },
    {
      id: "requests",
      label: t("요청"),
      value: exactNumber(totals.requests),
      title: exactNumber(totals.requests),
      ...(totals.failedRequests > 0 ? { note: t`실패 ${exactNumber(totals.failedRequests)}건` } : {}),
    },
    { id: "cost", label: t("비용"), value: moneyText(totals.cost), title: moneyExactText(totals.cost) },
  ];
  return (
    <section className="usage-summary" aria-label={t("사용량 요약")}>
      {tiles.map((tile) => (
        <span key={tile.id} data-tile={tile.id}>
          <strong title={tile.title}>{tile.value}</strong>
          <small>{tile.label}</small>
          {tile.note && <small className="usage-summary__note">{tile.note}</small>}
        </span>
      ))}
    </section>
  );
}

function barSummary(
  bar: UsageChartBar,
  model: UsageChartModel,
  interval: UsageReportInterval,
  nameOf: (index: number) => string,
): string {
  const name = periodName(bar, interval);
  if (bar.total === 0) return `${name} · ${t("사용 없음")}`;
  const parts = model.top.flatMap((_group, index) =>
    (bar.segments[index] ?? 0) > 0 ? [`${nameOf(index)} ${exactNumber(bar.segments[index] ?? 0)}`] : [],
  );
  if (bar.other > 0) parts.push(`${t("기타")} ${exactNumber(bar.other)}`);
  return `${name} · ${t`토큰 ${exactNumber(bar.total)}`} · ${parts.join(", ")}`;
}

/** The bars' tooltip: the period's name, each charted group's tokens, the rest, and the total. */
function BarTooltip({
  bar,
  index,
  count,
  model,
  interval,
  nameOf,
}: {
  bar: UsageChartBar;
  index: number;
  count: number;
  model: UsageChartModel;
  interval: UsageReportInterval;
  nameOf: (index: number) => string;
}) {
  const ratio = (index + 0.5) / count;
  const side = ratio < 0.2 ? "is-start" : ratio > 0.8 ? "is-end" : "";
  return (
    <div
      className={`usage-tooltip ${side}`}
      style={side ? undefined : { left: `${ratio * 100}%` }}
      aria-hidden="true"
    >
      <strong>{periodName(bar, interval)}</strong>
      {bar.total === 0 && <span className="usage-tooltip__empty">{t("사용 없음")}</span>}
      {model.top.map((group, slot) =>
        (bar.segments[slot] ?? 0) > 0 ? (
          <span key={group.key} className="usage-tooltip__row">
            <i className={`usage-swatch ${seriesClass(slot, model.top.length)}`} />
            <span>{nameOf(slot)}</span>
            <b>{exactNumber(bar.segments[slot] ?? 0)}</b>
          </span>
        ) : null,
      )}
      {bar.other > 0 && (
        <span className="usage-tooltip__row">
          <i className={`usage-swatch ${OTHER_CLASS}`} />
          <span>{t("기타")}</span>
          <b>{exactNumber(bar.other)}</b>
        </span>
      )}
      {bar.total > 0 && (
        <span className="usage-tooltip__row usage-tooltip__total">
          <span>{t("합계")}</span>
          <b>{exactNumber(bar.total)}</b>
        </span>
      )}
    </div>
  );
}

/**
 * Tokens per period as stacked bars, built from boxes rather than a chart library: the five
 * largest groups in the theme's colors with the rest as one muted piece. Every bar can be
 * focused, and hover and focus show the same tooltip.
 */
function UsageChart({
  report,
  interval,
  groupBy,
}: {
  report: UsageReportAvailable;
  interval: UsageReportInterval;
  groupBy: UsageReportGroupBy;
}) {
  const model = useMemo(() => usageChartModel(report), [report]);
  const [active, setActive] = useState<number | null>(null);
  const { top, ticks } = axisTicks(model.max);
  const count = model.bars.length;
  const every = Math.max(1, Math.ceil(count / MAX_TICK_LABELS));
  const nameOf = (slot: number): string => {
    const group = model.top[slot];
    return group ? groupLabel(groupBy, group) : "";
  };
  const activeBar = active === null ? undefined : model.bars[active];

  return (
    <div className="usage-chart">
      <div className="usage-chart__body">
        <div className="usage-chart__axis" aria-hidden="true">
          {ticks.map((tick) => (
            <span key={tick} style={{ bottom: `${(tick / top) * 100}%` }}>
              {compactNumber(tick)}
            </span>
          ))}
        </div>
        <div className="usage-chart__plot" onMouseLeave={() => setActive(null)}>
          <div className="usage-chart__grid" aria-hidden="true">
            {ticks.map((tick) => (
              <i key={tick} style={{ bottom: `${(tick / top) * 100}%` }} />
            ))}
          </div>
          <div className="usage-chart__bars" role="group" aria-label={t("기간별 토큰 사용량")}>
            {model.bars.map((bar, index) => (
              <div
                key={bar.start}
                className={`usage-bar ${active === index ? "is-active" : ""}`}
                tabIndex={0}
                role="img"
                aria-label={barSummary(bar, model, interval, nameOf)}
                onMouseEnter={() => setActive(index)}
                onFocus={() => setActive(index)}
                onBlur={() => setActive((current) => (current === index ? null : current))}
              >
                {bar.total > 0 && (
                  <div className="usage-bar__stack" style={{ height: `${(bar.total / top) * 100}%` }}>
                    {bar.segments.map((tokens, slot) =>
                      tokens > 0 ? (
                        <b
                          key={model.top[slot]?.key ?? slot}
                          className={seriesClass(slot, model.top.length)}
                          style={{ height: `${(tokens / bar.total) * 100}%` }}
                        />
                      ) : null,
                    )}
                    {bar.other > 0 && <b className={OTHER_CLASS} style={{ height: `${(bar.other / bar.total) * 100}%` }} />}
                  </div>
                )}
              </div>
            ))}
          </div>
          {activeBar && active !== null && (
            <BarTooltip bar={activeBar} index={active} count={count} model={model} interval={interval} nameOf={nameOf} />
          )}
        </div>
      </div>
      <div className="usage-chart__labels" aria-hidden="true">
        {model.bars.map((bar, index) => (
          <span key={bar.start}>{index % every === 0 ? periodTick(bar, interval) : ""}</span>
        ))}
      </div>
      <ul className="usage-chart__legend">
        {model.top.map((group, slot) => (
          <li key={group.key}>
            <i className={`usage-swatch ${seriesClass(slot, model.top.length)}`} aria-hidden="true" />
            {nameOf(slot)}
          </li>
        ))}
        {model.hasOther && (
          <li>
            <i className={`usage-swatch ${OTHER_CLASS}`} aria-hidden="true" />
            {t("기타")}
          </li>
        )}
      </ul>
    </div>
  );
}

/** Every group, largest first: its swatch where its bars are, how its tokens split, its share. */
function UsageGroupList({ report, groupBy }: { report: UsageReportAvailable; groupBy: UsageReportGroupBy }) {
  const [expanded, setExpanded] = useState(false);
  const charted = useMemo(() => usageChartModel(report).top.length, [report]);
  const visible = expanded ? report.groups : report.groups.slice(0, VISIBLE_GROUPS);
  const hidden = report.groups.length - visible.length;
  const whole = report.totals.totalTokens;
  return (
    <section className="usage-groups">
      <h3>{groupingHeading(groupBy)}</h3>
      <ul>
        {visible.map((group, index) => {
          const label = groupLabel(groupBy, group);
          return (
            <li key={group.key} className="usage-group" data-group={group.key}>
              <i className={`usage-swatch ${seriesClass(index, charted)}`} aria-hidden="true" />
              <span className="usage-group__name">
                <strong title={group.title ?? label}>{label}</strong>
                <small>
                  {t`입력 ${compactNumber(totalInput(group.totals))} · 출력 ${compactNumber(group.totals.outputTokens)} · ${moneyText(group.totals.cost)}`}
                </small>
              </span>
              <span className="usage-group__total">
                <strong title={t`토큰 ${exactNumber(group.totals.totalTokens)}`}>{compactNumber(group.totals.totalTokens)}</strong>
                <small>{shareText(group.totals.totalTokens, whole)}</small>
              </span>
            </li>
          );
        })}
      </ul>
      {hidden > 0 && (
        <button type="button" className="button-secondary" onClick={() => setExpanded(true)}>
          {t`${exactNumber(hidden)}개 더 보기`}
        </button>
      )}
      {expanded && report.groups.length > VISIBLE_GROUPS && (
        <button type="button" className="button-secondary" onClick={() => setExpanded(false)}>
          {t("접기")}
        </button>
      )}
    </section>
  );
}

function unavailableText(report: UsageReportUnavailable): string {
  switch (report.reason) {
    case "no-database":
      return t("GJC가 남긴 사용 기록 파일이 아직 없습니다.");
    case "schema":
      return t("GJC 사용 기록의 형식이 이 앱이 아는 것과 달라 읽을 수 없습니다.");
    default:
      return t("GJC 사용 기록을 읽지 못했습니다.");
  }
}

/** What a log that cannot be read leaves: the summary of the last 24 hours that `gjc stats` prints. */
function RecentSummary({
  bridge,
  workspace,
  report,
}: {
  bridge: ManagementDesktopBridge;
  workspace: string;
  report: UsageReportUnavailable;
}) {
  const [loaded, setLoaded] = useState<{ snapshot: ManagementSnapshot | null; error: string } | null>(null);
  useEffect(() => {
    let active = true;
    void bridge
      .getSnapshot(workspace)
      .then((snapshot) => {
        if (active) setLoaded({ snapshot, error: "" });
      })
      .catch((error: unknown) => {
        if (active) setLoaded({ snapshot: null, error: message(error) });
      });
    return () => {
      active = false;
    };
  }, [bridge, workspace]);
  const usage = loaded?.snapshot?.usage;
  return (
    <div className="management-panel">
      <p className="usage-report__notice" role="status" title={report.detail}>
        {unavailableText(report)} {t("기간별 보고서 대신 최근 24시간 요약을 보여 줍니다.")}
      </p>
      {!loaded && <p className="settings-empty">{t("불러오는 중…")}</p>}
      {loaded?.error && <p className="diff-error">{loaded.error}</p>}
      {usage && (
        <>
          <section className="usage-summary" aria-label={t("최근 24시간")}>
            <span>
              <strong>{usage.requests.toLocaleString(locale())}</strong>
              <small>{t("요청")}</small>
            </span>
            <span>
              <strong>{usage.inputTokens.toLocaleString(locale())}</strong>
              <small>{t("입력 토큰")}</small>
            </span>
            <span>
              <strong>{usage.outputTokens.toLocaleString(locale())}</strong>
              <small>{t("출력 토큰")}</small>
            </span>
            <span>
              <strong>{(usage.cacheRate * 100).toFixed(1)}%</strong>
              <small>{t("캐시율")}</small>
            </span>
            <span>
              <strong>${usage.cost.toFixed(2)}</strong>
              <small>{t("비용")}</small>
            </span>
          </section>
          <div className="management-list">
            <h3>{t("최근 24시간")} · {t("모델별 사용량")}</h3>
            {usage.models.map((model) => (
              <article key={`${model.provider}-${model.model}`}>
                <span>
                  <strong>{model.model}</strong>
                  <small>
                    {model.provider} · {model.requests.toLocaleString(locale())}{t("회 · $")} {(model.cacheRate * 100).toFixed(1)}% cache
                  </small>
                </span>
                <strong>${model.cost.toFixed(2)}</strong>
              </article>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

interface Loaded {
  key: string;
  report: UsageReport | null;
  error: string;
}

/**
 * Settings › 사용량: GJC's usage over the last week, month, quarter or year, by day, week or
 * month and by model, project or agent role, with the same days as a CSV file.
 */
export function UsageReportPanel({ bridge, workspace }: { bridge: ManagementDesktopBridge; workspace: string }) {
  const [range, setRange] = useState<UsageReportRange>("30d");
  const [chosenInterval, setChosenInterval] = useState<UsageReportInterval | null>(null);
  const [groupBy, setGroupBy] = useState<UsageReportGroupBy>("model");
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [exportError, setExportError] = useState("");
  const interval = chosenInterval ?? defaultUsageInterval(range);
  const key = `${workspace}|${range}|${interval}|${groupBy}|${attempt}`;

  useEffect(() => {
    let active = true;
    bridge
      .getUsageReport(workspace, { range, interval, groupBy })
      .then((report) => {
        if (active) setLoaded({ key, report, error: "" });
      })
      .catch((error: unknown) => {
        if (active) setLoaded({ key, report: null, error: message(error) });
      });
    return () => {
      active = false;
    };
  }, [bridge, workspace, range, interval, groupBy, key]);

  // What was on screen stays up, dimmed, while the next report loads.
  const loading = !loaded || loaded.key !== key;
  const report = loaded?.report ?? null;
  const showing = report?.available ? report : null;
  const exportable = Boolean(showing && showing.totals.requests > 0);

  function exportCsv(): void {
    if (!showing) return;
    setExportError("");
    try {
      const headers = [
        t("기간 시작"),
        t("그룹"),
        t("요청"),
        t("입력 (캐시 제외)"),
        t("캐시 읽기"),
        t("캐시 쓰기"),
        t("출력"),
        t("합계"),
        t("비용"),
      ];
      const rows = usageReportCsvRows(showing, headers, (group) => groupLabel(showing.query.groupBy, group));
      downloadText(usageReportFilename(showing), toCsv(rows));
    } catch (error) {
      setExportError(message(error));
    }
  }

  return (
    <div className={`usage-report ${loading && loaded ? "is-loading" : ""}`} aria-busy={loading}>
      <div className="usage-report__controls">
        <Dropdown
          value={range}
          ariaLabel={t("기간")}
          options={[
            { value: "7d", label: t("최근 7일") },
            { value: "30d", label: t("최근 30일") },
            { value: "90d", label: t("최근 90일") },
            { value: "12m", label: t("최근 12개월") },
          ]}
          onChange={(next) => {
            setRange(next);
            setChosenInterval(null);
          }}
        />
        <div className="usage-interval" role="group" aria-label={t("간격")}>
          {USAGE_REPORT_INTERVALS.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={interval === value}
              onClick={() => setChosenInterval(value)}
            >
              {value === "day" ? t("일") : value === "week" ? t("주") : t("월")}
            </button>
          ))}
        </div>
        <Dropdown
          value={groupBy}
          ariaLabel={t("묶는 기준")}
          options={[
            { value: "model", label: t("모델별") },
            { value: "project", label: t("프로젝트별") },
            { value: "agent", label: t("에이전트 역할별") },
          ]}
          onChange={setGroupBy}
        />
        <button
          type="button"
          className="button-secondary usage-report__export"
          disabled={!exportable}
          onClick={exportCsv}
        >
          <Download size={13} aria-hidden="true" /> {t("CSV 내보내기")}
        </button>
      </div>
      {exportError && (
        <p className="diff-error" role="alert">
          {t("CSV를 저장하지 못했습니다.")} {exportError}
        </p>
      )}

      {!loaded && <p className="settings-empty">{t("불러오는 중…")}</p>}
      {loaded && !loading && loaded.error && (
        <div className="usage-report__failure" role="alert">
          <p className="diff-error">
            {t("사용량을 불러오지 못했습니다.")} {loaded.error}
          </p>
          <button type="button" className="button-secondary" onClick={() => setAttempt((count) => count + 1)}>
            {t("다시 시도")}
          </button>
        </div>
      )}
      {report && !report.available && (
        <RecentSummary bridge={bridge} workspace={workspace} report={report} />
      )}
      {showing && (
        <>
          <p className="usage-report__note">
            {dayText(showing.from)} – {dayText(showing.to)} ·{" "}
            {t("날짜는 이 컴퓨터의 시간대 기준이고, 주는 월요일에 시작합니다.")}
          </p>
          {showing.stale && (
            <p className="usage-report__notice" role="status" title={showing.syncError}>
              {t("GJC 기록을 최신으로 맞추지 못해, 가장 최근 사용량이 빠졌을 수 있습니다.")}
            </p>
          )}
          {showing.totals.requests === 0 ? (
            <p className="settings-empty">{t("이 기간에 GJC 사용 기록이 없습니다")}</p>
          ) : (
            <>
              <UsageTiles report={showing} />
              <UsageChart report={showing} interval={showing.query.interval} groupBy={showing.query.groupBy} />
              <UsageGroupList report={showing} groupBy={showing.query.groupBy} />
            </>
          )}
        </>
      )}
    </div>
  );
}
