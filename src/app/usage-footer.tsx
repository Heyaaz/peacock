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

/** The providers' traces move at the speed of a session, not a second. */
const POLL_MS = 60_000;
/** Long enough to cross from a ring to the card above it without the card closing. */
const HOVER_CLOSE_MS = 180;

function windowLabel(window: ModelUsageWindow): string {
  if (window.kind === "five_hour") return t("5시간");
  if (window.kind === "weekly") return t("주간");
  return window.label ?? t("모델");
}

export function usageLevel(remainingPercent: number): "low" | "mid" | "high" {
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

/**
 * How long until a window resets, as the card reads it: "45분", "3시간 9분", "6일 14시간".
 * Empty when the provider named no time or the time has passed (the next reading moves it).
 */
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

/**
 * A window as it stands now. The numbers come from the last session's trace; once the
 * window's reset time has passed, what that trace said is spent no longer, so the window
 * reads as full again until a new trace says otherwise.
 */
export function liveWindow(window: ModelUsageWindow, now: number): ModelUsageWindow & { lapsed?: boolean } {
  if (!window.resetsAt) return window;
  const at = Date.parse(window.resetsAt);
  if (!Number.isFinite(at) || at > now) return window;
  return { ...window, remainingPercent: 100, lapsed: true };
}

/**
 * The limits row closest to running out, shown when the provider names none as the
 * signed-in one.
 *
 * A provider can meter more than one name -- two Claude sign-ins, or Antigravity's
 * model groups -- and mixing the smallest of one row's windows with the smallest of
 * another's reported a five-hour number and a weekly number from different accounts,
 * which read as if one window decided the other. The row shows the account or group
 * that will hit a limit first.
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
 * The rows a provider leads with. One sign-in at a time, so an account provider shows the
 * signed-in one (or the one closest to a limit). Separate meters each count once they have
 * been used; a provider's only meter always counts.
 */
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

/** What a provider's ring fills to: the least left in any window it leads with. */
export function ringPercent(source: ModelUsageSource, now: number = Date.now()): number | undefined {
  const windows = shownRows(source).flatMap(headlineWindows).map((window) => liveWindow(window, now));
  if (windows.length === 0) return undefined;
  return Math.max(0, Math.min(100, Math.min(...windows.map((window) => window.remainingPercent))));
}

const RING_SIZE = 30;
const RING_STROKE = 2.5;

/** A provider's mark inside a ring that empties as its tightest window runs down. */
function UsageRing({ source, percent }: { source: ModelUsageSource; percent: number }) {
  const radius = (RING_SIZE - RING_STROKE) / 2;
  const circumference = 2 * Math.PI * radius;
  return (
    <span className={`usage-ring usage-ring--${usageLevel(percent)}`} data-source={source.id}>
      <svg width={RING_SIZE} height={RING_SIZE} viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`} aria-hidden="true">
        <circle className="usage-ring__track" cx={RING_SIZE / 2} cy={RING_SIZE / 2} r={radius} strokeWidth={RING_STROKE} />
        <circle
          className="usage-ring__fill"
          cx={RING_SIZE / 2}
          cy={RING_SIZE / 2}
          r={radius}
          strokeWidth={RING_STROKE}
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - percent / 100)}
          transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`}
        />
      </svg>
      <span className="usage-ring__mark">
        <AgentMark agentKind={source.id as AgentKindId} size={13} />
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

/**
 * What is left of each subscription, at the foot of the rail: a ring per provider with its
 * mark inside, emptying as its tightest window runs down. Resting on a ring, reaching it with
 * Tab, or pressing it opens that provider's card: each window as a bar, what is left, and how
 * long until it resets. A pressed card stays until it is pressed again, Escape, or a press
 * anywhere else.
 */
export function UsageFooter({ bridge }: { bridge?: ModelUsageDesktopBridge }) {
  // The desktop rail is the only place this renders; a static render (tests, the
  // web build) has no host to ask.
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
    let active = true;
    const load = () => {
      host.read().then(
        (next) => {
          if (!active) return;
          setReport(next);
          setNow(Date.now());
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
  // A ring the pointer rests on is shown over a pressed one; the pressed one comes back after.
  const openId = hoveredId ?? pinnedId ?? focusedId;
  const open = openId !== null;
  // The countdowns are read when a card opens and once a minute while one stays open.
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
  // A pressed card closes on a press anywhere outside the rings and the card.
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
  // Leaving a ring for the card above keeps the card: the card counts as the ring.
  const keep = useCallback(() => window.clearTimeout(closeTimer.current), []);
  const leave = useCallback(() => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setHoveredId(null), HOVER_CLOSE_MS);
  }, []);
  if (!host || !report) return null;
  const rings = report.sources.flatMap((source) => {
    const percent = ringPercent(source, now);
    return percent === undefined ? [] : [{ source, percent }];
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
        {rings.map(({ source, percent }) => (
          <button
            key={source.id}
            type="button"
            className="usage-footer__trigger"
            aria-expanded={openId === source.id}
            aria-controls={openId === source.id ? cardId : undefined}
            aria-label={t`${source.label} ${Math.round(percent)}% 남음`}
            onMouseEnter={() => enter(source.id)}
            onMouseLeave={leave}
            onFocus={() => setFocusedId(source.id)}
            onClick={() => setPinnedId((current) => (current === source.id ? null : source.id))}
          >
            <UsageRing source={source} percent={percent} />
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
