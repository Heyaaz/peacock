import { Gauge } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { AgentKindId } from "../../shared/agent-contract";
import type {
  ModelUsageDesktopBridge,
  ModelUsageNote,
  ModelUsageReport,
  ModelUsageRow,
  ModelUsageSource,
  ModelUsageWindow,
} from "../../shared/model-usage";
import { t } from "../i18n";
import { AgentMark } from "./agent-mark";
import { pollModelUsage } from "./model-usage-poll";
import { windowLabel } from "./usage-window";

const HOVER_CLOSE_MS = 180;

export function usageLevel(remainingPercent: number): "low" | "mid" | "high" {
  if (remainingPercent <= 20) return "low";
  if (remainingPercent <= 50) return "mid";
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

function ageText(recordedAt: string | undefined, now: number): string {
  if (!recordedAt) return "";
  const at = Date.parse(recordedAt);
  if (!Number.isFinite(at)) return "";
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return t("방금 기록");
  if (minutes < 60) return t`${minutes}분 전 기록`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t`${hours}시간 전 기록`;
  return t("하루 이상 전 기록");
}

export function resetCountdown(resetsAt: string | undefined, now: number): string {
  if (!resetsAt) return "";
  const at = Date.parse(resetsAt);
  if (!Number.isFinite(at) || at <= now) return "";
  const minutes = Math.max(1, Math.ceil((at - now) / 60_000));
  if (minutes < 60) return t`${minutes}분`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest > 0 ? t`${hours}시간 ${rest}분` : t`${hours}시간`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours > 0 ? t`${days}일 ${restHours}시간` : t`${days}일`;
}

export function liveWindow(window: ModelUsageWindow, now: number): ModelUsageWindow & { lapsed?: boolean } {
  if (!window.resetsAt) return window;
  const at = Date.parse(window.resetsAt);
  if (!Number.isFinite(at) || at > now) return window;
  return { ...window, remainingPercent: 100, lapsed: true };
}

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

export function shownRows(source: ModelUsageSource): ModelUsageRow[] {
  if (source.rowKind === "account") {
    const row = source.rows.find((candidate) => candidate.active) ?? bindingRow(source);
    return row ? [row] : [];
  }
  const used = source.rows.filter((row) =>
    row.windows.some((window) => window.remainingPercent < 100),
  );
  if (used.length > 0) return used;
  const row = bindingRow(source);
  return row ? [row] : [];
}

export function ringWindows(
  source: ModelUsageSource,
  now: number = Date.now(),
): { outer: { kind: ModelUsageWindow["kind"]; percent: number }; inner?: { kind: ModelUsageWindow["kind"]; percent: number } } | undefined {
  const windows = shownRows(source).flatMap((row) => row.windows).map((window) => liveWindow(window, now));
  const least = (kind: ModelUsageWindow["kind"]): number | undefined => {
    const of = windows.filter((window) => window.kind === kind).map((window) => window.remainingPercent);
    return of.length > 0 ? Math.max(0, Math.min(100, Math.min(...of))) : undefined;
  };
  const fiveHour = least("five_hour");
  const weekly = least("weekly");
  if (fiveHour !== undefined && weekly !== undefined)
    return { outer: { kind: "five_hour", percent: fiveHour }, inner: { kind: "weekly", percent: weekly } };
  if (fiveHour !== undefined) return { outer: { kind: "five_hour", percent: fiveHour } };
  if (weekly !== undefined) return { outer: { kind: "weekly", percent: weekly } };
  const scoped = least("scoped");
  return scoped === undefined ? undefined : { outer: { kind: "scoped", percent: scoped } };
}

const RING_SIZE = 32;
const RING_STROKE = 1.5;
const RING_GAP = 1.5;

function RingArc({ radius, percent, className }: { radius: number; percent: number; className: string }) {
  const circumference = 2 * Math.PI * radius;
  const center = RING_SIZE / 2;
  return (
    <g className={`usage-ring__arc usage-ring__arc--${usageLevel(percent)} ${className}`}>
      <circle className="usage-ring__track" cx={center} cy={center} r={radius} strokeWidth={RING_STROKE} />
      <circle
        className="usage-ring__fill"
        cx={center}
        cy={center}
        r={radius}
        strokeWidth={RING_STROKE}
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - percent / 100)}
        transform={`rotate(-90 ${center} ${center})`}
      />
    </g>
  );
}

function UsageRing({ source, rings }: { source: ModelUsageSource; rings: NonNullable<ReturnType<typeof ringWindows>> }) {
  const outer = (RING_SIZE - RING_STROKE) / 2;
  const inner = outer - RING_STROKE - RING_GAP;
  const worst = Math.min(rings.outer.percent, rings.inner?.percent ?? 100);
  return (
    <span className={`usage-ring usage-ring--${usageLevel(worst)}`} data-source={source.id}>
      <svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden="true">
        <RingArc radius={outer} percent={rings.outer.percent} className="usage-ring__outer" />
        {rings.inner && <RingArc radius={inner} percent={rings.inner.percent} className="usage-ring__inner" />}
      </svg>
      <span className="usage-ring__mark">
        <AgentMark agentKind={source.id as AgentKindId} size={11} />
      </span>
    </span>
  );
}

function WindowLine({ window: recorded, now }: { window: ModelUsageWindow; now: number }) {
  const window = liveWindow(recorded, now);
  const percent = Math.max(0, Math.min(100, window.remainingPercent));
  const reset = window.lapsed ? t("초기화됨") : resetCountdown(window.resetsAt, now);
  return (
    <div className={`usage-card__window usage-card__window--${usageLevel(percent)}${window.lapsed ? " is-lapsed" : ""}`}>
      <span className="usage-card__window-name">{windowLabel(window)}</span>
      <span className="usage-card__bar" aria-hidden="true">
        <span style={{ width: `${percent}%` }} />
      </span>
      <strong>{t`${Math.round(percent)}% 남음`}</strong>
      <span className="usage-card__reset" title={window.resetsAt ? new Date(window.resetsAt).toLocaleString() : undefined}>
        {reset}
      </span>
    </div>
  );
}

function SourceCard({ source, now }: { source: ModelUsageSource; now: number }) {
  const age = ageText(source.recordedAt, now);
  const several = source.rows.length > 1;
  return (
    <section className="usage-card__source" data-source={source.id}>
      <header>
        <AgentMark agentKind={source.id as AgentKindId} size={14} />
        <strong>{source.label}</strong>
        {age && <small>{age}</small>}
      </header>
      {source.rows.length === 0 && <p className="usage-card__note">{noteText(source.note)}</p>}
      {source.rows.map((row) => (
        <div className="usage-card__row" key={row.label}>
          {several && (
            <span className="usage-card__row-name">
              {row.label}
              {row.active && <em>{t("사용 중")}</em>}
            </span>
          )}
          {row.windows.map((window) => (
            <WindowLine key={`${window.kind}-${window.label ?? ""}`} window={window} now={now} />
          ))}
        </div>
      ))}
    </section>
  );
}

function ringLabel(source: ModelUsageSource, rings: NonNullable<ReturnType<typeof ringWindows>>): string {
  const part = (ring: { kind: ModelUsageWindow["kind"]; percent: number }) =>
    t`${windowLabel({ kind: ring.kind, remainingPercent: ring.percent })} ${Math.round(ring.percent)}% 남음`;
  return [source.label, part(rings.outer), ...(rings.inner ? [part(rings.inner)] : [])].join(", ");
}

export function UsageFooter({ bridge }: { bridge?: ModelUsageDesktopBridge }) {
  const host = bridge ?? (typeof window === "undefined" ? undefined : window.agentControlDesktop?.usage);
  const [report, setReport] = useState<ModelUsageReport | null>(null);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const closeTimer = useRef(0);
  const footerRef = useRef<HTMLDivElement>(null);
  const cardId = useId();
  useEffect(() => {
    if (!host) return;
    return pollModelUsage(host, (next) => {
      setReport(next);
      setNow(Date.now());
    });
  }, [host]);
  const openId = hoveredId ?? pinnedId ?? focusedId;
  const open = openId !== null;
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setPinnedId(null);
      setHoveredId(null);
      setFocusedId(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  useEffect(() => {
    if (pinnedId === null) return;
    const onDown = (event: PointerEvent | MouseEvent) => {
      if (footerRef.current?.contains(event.target as Node | null)) return;
      setPinnedId(null);
      setFocusedId(null);
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [pinnedId]);
  useEffect(() => () => window.clearTimeout(closeTimer.current), []);
  const enter = useCallback((id: string) => {
    window.clearTimeout(closeTimer.current);
    setHoveredId(id);
  }, []);
  const keep = useCallback(() => window.clearTimeout(closeTimer.current), []);
  const leave = useCallback(() => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setHoveredId(null), HOVER_CLOSE_MS);
  }, []);
  if (!host || !report) return null;
  const rings = report.sources.flatMap((source) => {
    const windows = ringWindows(source, now);
    return windows === undefined ? [] : [{ source, windows }];
  });
  if (rings.length === 0) return null;
  const shown = rings.find(({ source }) => source.id === openId)?.source;
  return (
    <div
      className="usage-footer"
      ref={footerRef}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusedId(null);
      }}
    >
      <div className="usage-footer__rings">
        {rings.map(({ source, windows }) => (
          <button
            key={source.id}
            type="button"
            className="usage-footer__trigger"
            aria-expanded={openId === source.id}
            aria-controls={openId === source.id ? cardId : undefined}
            aria-label={ringLabel(source, windows)}
            onMouseEnter={() => enter(source.id)}
            onMouseLeave={leave}
            onFocus={() => setFocusedId(source.id)}
            onClick={() => setPinnedId((current) => (current === source.id ? null : source.id))}
          >
            <UsageRing source={source} rings={windows} />
          </button>
        ))}
      </div>
      {shown && (
        <div
          className="usage-card"
          id={cardId}
          role="dialog"
          aria-label={t`${shown.label} 사용량`}
          onMouseEnter={keep}
          onMouseLeave={leave}
        >
          <header className="usage-card__head">
            <Gauge size={14} aria-hidden="true" />
            <strong>{t("사용량")}</strong>
          </header>
          <SourceCard source={shown} now={now} />
        </div>
      )}
    </div>
  );
}
