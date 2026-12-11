import { ChevronDown, ChevronRight, Eye, ThumbsDown, ThumbsUp, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  DEFAULT_WATCH_DIGEST_CADENCE,
  WATCH_DELIVERIES,
  WATCH_DIGEST_CADENCES,
  WATCH_NOTE_LIMIT,
} from "../../shared/watch-ipc";
import type {
  PullWatch,
  WatchDesktopBridge,
  WatchFinding,
  WatchNotUsefulReason,
  WatchState,
} from "../../shared/watch-ipc";
import { t, useLanguage } from "../i18n";
import { humanErrorMessage } from "./format";
import { elapsedLabel } from "./inbox-model";
import { Dropdown } from "./primitives";
import { SettingsSection } from "./settings-layout";
import {
  cadenceLabel,
  clockLabel,
  deliveryLabel,
  findingDot,
  findingTitle,
  foundItems,
  groupFound,
  muteLabel,
  pullLabel,
  watchedPull,
  watchStatusText,
  type FoundItem,
} from "./watch-model";

/**
 * Pull request watches on screen (#256): the "지켜보기" button of the diff panel's pull request, the
 * inbox's "찾아온 것" section with its thumbs, and the switch in Settings › 일반.
 *
 * Every piece reads the main process's state and hears its changes; none keeps a copy of its own
 * beyond what is drawn, so the button, the inbox and the settings never disagree.
 */

/** The watch state, kept current by the main process's change events. Null until the first read. */
function useWatchState(bridge: WatchDesktopBridge | undefined): {
  state: WatchState | null;
  failed: boolean;
} {
  const [state, setState] = useState<WatchState | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!bridge) return;
    let active = true;
    const stop = bridge.onChanged((next) => {
      if (active) setState(next);
    });
    void bridge.read().then(
      // a change that arrived while the read was out is newer than the read
      (next) => {
        if (active) setState((current) => current ?? next);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
      stop();
    };
  }, [bridge]);
  return { state, failed };
}

/** The diff panel's control for the session's open pull request. */
export function PullWatchButton({
  bridge,
  repo,
  number,
  title,
  workspace,
}: {
  bridge: WatchDesktopBridge | undefined;
  repo: string;
  number: number;
  title: string;
  workspace?: string;
}) {
  useLanguage();
  const { state } = useWatchState(bridge);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  if (!bridge || !state) return null;
  const watch = watchedPull(state, repo, number);
  const watching = watch && watch.status !== "ended" ? watch : undefined;

  async function act(work: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      await work();
    } catch (error) {
      setProblem(humanErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="pull-watch">
      {!watching ? (
        <button
          className="button-secondary"
          type="button"
          disabled={busy || !state.enabled}
          title={
            state.enabled
              ? t("이 PR의 CI 실패와 새 리뷰를 한 시간에 한 번 확인해 알리고 Inbox의 ‘찾아온 것’에 올립니다. 알림 방식은 감시 목록에서 바꿉니다. Peacock이 꺼져 있으면 감시하지 않습니다.")
              : t("설정 › 일반에서 PR 지켜보기를 켜야 합니다.")
          }
          onClick={() => void act(() => bridge.create({ repo, number, title, ...(workspace ? { workspace } : {}) }))}
        >
          <Eye size={13} aria-hidden="true" /> {t("지켜보기")}
        </button>
      ) : (
        <>
          <span className="repo-badge" title={watchStatusText(watching)}>
            {watching.status === "paused" ? t("감시 일시정지") : t("지켜보는 중")}
          </span>
          {watching.status === "paused" && (
            <button className="button-secondary" type="button" disabled={busy} onClick={() => void act(() => bridge.resume(watching.id))}>
              {t("다시 켜기")}
            </button>
          )}
          <button className="button-secondary" type="button" disabled={busy} onClick={() => void act(() => bridge.remove(watching.id))}>
            {t("그만 보기")}
          </button>
        </>
      )}
      {problem && (
        <span className="diff-error" role="alert">
          {problem}
        </span>
      )}
    </span>
  );
}

const REASON_LABELS: Record<WatchNotUsefulReason, string> = {
  "mute-check": "이 체크는 무시",
  "mute-reviewer": "이 리뷰어는 무시",
  "already-known": "이미 알고 있었음",
  "not-important": "중요하지 않음",
};

function reasonsFor(finding: WatchFinding): WatchNotUsefulReason[] {
  return [
    finding.kind === "ci-failed" ? "mute-check" : "mute-reviewer",
    "already-known",
    "not-important",
  ];
}

/**
 * Why a finding was not useful: a few reasons to pick and a line of the person's own, all optional,
 * as OpenBot's item feedback asks it (CopilotKit/openbot, MIT, app/src/components/suggestions/
 * item-feedback.tsx). Here the mute reasons take effect on the watch at once, and the line is kept
 * as a note rather than read back as an instruction.
 */
function NotUsefulForm({
  finding,
  bridge,
  onDone,
}: {
  finding: WatchFinding;
  bridge: WatchDesktopBridge;
  onDone: () => void;
}) {
  const [reasons, setReasons] = useState<WatchNotUsefulReason[]>([]);
  const [note, setNote] = useState("");
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState("");

  async function send(): Promise<void> {
    if (sending) return;
    setSending(true);
    setProblem("");
    try {
      await bridge.feedback({
        findingId: finding.id,
        verdict: "not-useful",
        ...(reasons.length > 0 ? { reasons } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      onDone();
    } catch (error) {
      setProblem(humanErrorMessage(error));
      setSending(false);
    }
  }

  return (
    <form
      className="watch-feedback"
      aria-label={t("필요 없었던 이유")}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <strong>{t("왜 필요 없었나요?")}</strong>
      <small>{t("고른 무시 규칙은 이 감시에 바로 적용되고, 감시 목록에서 풀 수 있습니다.")}</small>
      <div className="watch-feedback__reasons" role="group" aria-label={t("이유")}>
        {reasonsFor(finding).map((reason) => {
          const picked = reasons.includes(reason);
          return (
            <button
              key={reason}
              type="button"
              className="watch-chip"
              aria-pressed={picked}
              onClick={() =>
                setReasons((current) =>
                  current.includes(reason) ? current.filter((value) => value !== reason) : [...current, reason],
                )
              }
            >
              {t(REASON_LABELS[reason])}
            </button>
          );
        })}
      </div>
      <input
        aria-label={t("한 줄 메모 (선택)")}
        placeholder={t("한 줄 메모 (선택)")}
        value={note}
        maxLength={WATCH_NOTE_LIMIT}
        onChange={(event) => setNote(event.target.value)}
      />
      {problem && (
        <p className="diff-error" role="alert">
          {problem}
        </p>
      )}
      <div>
        <button className="button-secondary" type="button" disabled={sending} onClick={onDone}>
          {t("취소")}
        </button>
        <button className="button-primary" type="submit" disabled={sending}>
          {sending ? t("보내는 중…") : t("보내기")}
        </button>
      </div>
    </form>
  );
}

function FindingRow({ item, bridge, now }: { item: FoundItem; bridge: WatchDesktopBridge; now: number }) {
  const { finding, watch } = item;
  const [asking, setAsking] = useState(false);
  const [problem, setProblem] = useState("");
  const title = findingTitle(finding);
  const useful = finding.feedback?.verdict === "useful";

  function act(work: () => Promise<unknown>): void {
    setProblem("");
    void work().catch((error: unknown) => setProblem(humanErrorMessage(error)));
  }

  return (
    <li className="inbox-row watch-finding" data-kind="watch-finding" data-resolved={finding.resolvedAt ? "true" : undefined}>
      <div className="watch-finding__main">
        <span className={`session-state-dot session-state-dot--${findingDot(finding)}`} aria-hidden="true" />
        <span className="inbox-row__copy">
          <span className="inbox-row__topline">
            <strong>
              {finding.url.startsWith("https://") ? (
                <a href={finding.url} target="_blank" rel="noreferrer noopener">
                  {title}
                </a>
              ) : (
                title
              )}
            </strong>
            {finding.resolution === "passed" && <span className="inbox-row__tag">{t("통과로 해소됨")}</span>}
            <time>{elapsedLabel(item.at, now)}</time>
          </span>
          <span className="inbox-row__project">{pullLabel(watch)}</span>
          {finding.excerpt && <span className="inbox-row__preview">{finding.excerpt}</span>}
        </span>
        <span className="watch-finding__actions">
          <button
            type="button"
            className="icon-button"
            aria-label={t("도움이 됐어요")}
            aria-pressed={useful}
            title={useful ? t("도움이 됐다고 알렸습니다") : t("도움이 됐어요")}
            onClick={() => act(() => bridge.feedback({ findingId: finding.id, verdict: "useful" }))}
          >
            <ThumbsUp size={14} />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={t("필요 없었어요")}
            aria-expanded={asking}
            title={t("필요 없었어요")}
            onClick={() => setAsking((open) => !open)}
          >
            <ThumbsDown size={14} />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label={t("치우기")}
            title={t("치우기")}
            onClick={() => act(() => bridge.dismiss(finding.id))}
          >
            <X size={14} />
          </button>
        </span>
      </div>
      {problem && (
        <p className="diff-error watch-finding__problem" role="alert">
          {problem}
        </p>
      )}
      {asking && <NotUsefulForm finding={finding} bridge={bridge} onDone={() => setAsking(false)} />}
    </li>
  );
}

function WatchRow({ watch, bridge, now }: { watch: PullWatch; bridge: WatchDesktopBridge; now: number }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const checked = watch.lastCheckedAt ? Date.parse(watch.lastCheckedAt) : NaN;

  async function act(work: () => Promise<unknown>): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      await work();
    } catch (error) {
      setProblem(humanErrorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const label = pullLabel(watch);
  return (
    <li className="watch-row" data-status={watch.status}>
      <span className="watch-row__copy">
        {watch.url.startsWith("https://") ? (
          <a href={watch.url} target="_blank" rel="noreferrer noopener">
            {label}
          </a>
        ) : (
          <strong>{label}</strong>
        )}
        <small className="watch-row__status">
          {watchStatusText(watch)}
          {watch.status === "active" && Number.isFinite(checked) &&
            ` · ${t("마지막 확인 {elapsed}", { elapsed: elapsedLabel(checked, now) })}`}
        </small>
        {watch.status === "paused" && watch.pauseDetail && <small className="watch-row__detail">{watch.pauseDetail}</small>}
        {watch.status === "active" && watch.lastError && (
          <small className="watch-row__detail">{t("마지막 확인 실패: {error}", { error: watch.lastError })}</small>
        )}
        {watch.mutes.length > 0 && (
          <span className="watch-row__mutes" aria-label={t("무시 규칙")}>
            {watch.mutes.map((mute) => {
              const name = muteLabel(mute);
              return (
                <button
                  key={`${mute.kind}:${name}`}
                  type="button"
                  className="watch-chip"
                  disabled={busy}
                  aria-label={t("무시 해제: {name}", { name })}
                  title={t("무시 해제: {name}", { name })}
                  onClick={() => void act(() => bridge.unmute(watch.id, mute))}
                >
                  {t("무시: {name}", { name })} <X size={10} aria-hidden="true" />
                </button>
              );
            })}
          </span>
        )}
        {watch.notes.length > 0 && (
          <ul className="watch-row__notes" aria-label={t("메모")}>
            {watch.notes.map((note, index) => (
              <li key={index}>{note}</li>
            ))}
          </ul>
        )}
        {problem && (
          <span className="diff-error" role="alert">
            {problem}
          </span>
        )}
      </span>
      <span className="watch-row__actions">
        {watch.status !== "ended" && (
          <>
            <label>
              <input
                type="checkbox"
                checked={watch.ci}
                disabled={busy || (watch.ci && !watch.reviews)}
                onChange={(event) => void act(() => bridge.setOptions(watch.id, { ci: event.target.checked, reviews: watch.reviews }))}
              />
              CI
            </label>
            <label>
              <input
                type="checkbox"
                checked={watch.reviews}
                disabled={busy || (watch.reviews && !watch.ci)}
                onChange={(event) => void act(() => bridge.setOptions(watch.id, { ci: watch.ci, reviews: event.target.checked }))}
              />
              {t("리뷰")}
            </label>
          </>
        )}
        {watch.status !== "ended" && (
          <Dropdown
            ariaLabel={t("알림 방식")}
            value={watch.delivery ?? "immediate"}
            options={WATCH_DELIVERIES.map((delivery) => ({ value: delivery, label: deliveryLabel(delivery) }))}
            onChange={(delivery) => void act(() => bridge.setDelivery(watch.id, delivery))}
          />
        )}
        {watch.status === "paused" && (
          <button className="button-secondary" type="button" disabled={busy} onClick={() => void act(() => bridge.resume(watch.id))}>
            {t("다시 켜기")}
          </button>
        )}
        <button className="button-secondary" type="button" disabled={busy} onClick={() => void act(() => bridge.remove(watch.id))}>
          {t("그만 보기")}
        </button>
      </span>
    </li>
  );
}

/**
 * A folded card of digest findings: one digest that went out, or the findings waiting for the next.
 * Its rows are drawn, and so counted as seen, only once it is unfolded.
 */
function FoundCard({
  title,
  detail,
  items,
  at,
  open,
  onToggle,
  bridge,
  now,
  kind,
}: {
  title: string;
  detail: string;
  items: readonly FoundItem[];
  at?: number;
  open: boolean;
  onToggle: () => void;
  bridge: WatchDesktopBridge;
  now: number;
  kind: "digest" | "waiting";
}) {
  const unseen = items.filter((item) => !item.finding.seenAt).length;
  return (
    <li className="inbox-row watch-digest" data-kind={`watch-${kind}`}>
      <button type="button" className="watch-digest__toggle" aria-expanded={open} onClick={onToggle}>
        {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
        <span className="inbox-row__copy">
          <span className="inbox-row__topline">
            <strong>{title}</strong>
            {unseen > 0 && <span className="inbox-row__tag">{t`새 항목 ${unseen}개`}</span>}
            {at !== undefined && <time>{elapsedLabel(at, now)}</time>}
          </span>
          <span className="inbox-row__project">{detail}</span>
        </span>
      </button>
      {open && (
        <ul className="watch-digest__items">
          {items.map((item) => (
            <FindingRow key={item.finding.id} item={item} bridge={bridge} now={now} />
          ))}
        </ul>
      )}
    </li>
  );
}

function pullsOf(items: readonly FoundItem[]): string {
  return [...new Set(items.map((item) => pullLabel(item.watch)))].join(", ");
}

const WAITING_CARD = "waiting";

/**
 * The inbox's "찾아온 것": what the watches found, and the watches themselves with where each stands.
 * It is never part of the badge. A finding drawn while the window is in front counts as seen, which
 * is the answer that keeps its watch from pausing. Digest findings sit in folded cards, one per
 * digest that went out and one for the next (#257).
 */
export function WatchInboxSection({ bridge, now }: { bridge: WatchDesktopBridge | undefined; now: number }) {
  useLanguage();
  const { state, failed } = useWatchState(bridge);
  const [openCards, setOpenCards] = useState<ReadonlySet<string>>(() => new Set());
  const items = useMemo(() => (state ? foundItems(state, now) : []), [state, now]);
  const groups = useMemo(() => groupFound(items), [items]);
  const drawn = [
    ...groups.rows,
    ...(openCards.has(WAITING_CARD) ? groups.waiting : []),
    ...groups.digests.flatMap((digest) => (openCards.has(digest.id) ? digest.items : [])),
  ];
  const unseenKey = drawn
    .filter((item) => !item.finding.seenAt)
    .map((item) => item.finding.id)
    .join(",");

  useEffect(() => {
    if (!bridge || !unseenKey) return;
    const ids = unseenKey.split(",");
    const markIfSeen = (): void => {
      if (!document.hidden && document.hasFocus()) void bridge.markSeen(ids).catch(() => undefined);
    };
    markIfSeen();
    window.addEventListener("focus", markIfSeen);
    document.addEventListener("visibilitychange", markIfSeen);
    return () => {
      window.removeEventListener("focus", markIfSeen);
      document.removeEventListener("visibilitychange", markIfSeen);
    };
  }, [bridge, unseenKey]);

  if (!bridge) return null;
  if (failed && !state) return <p className="inbox-view__notice">{t("지켜보는 PR을 읽지 못했습니다.")}</p>;
  if (!state || (state.watches.length === 0 && items.length === 0)) return null;
  const toggle = (id: string) =>
    setOpenCards((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  return (
    <div className="watch-found">
      <section className="inbox-section" data-section="found" aria-label={t("찾아온 것")}>
        <header>
          <span>{t("찾아온 것")}</span>
          <small>{items.length}</small>
        </header>
        {!state.enabled && <p className="watch-found__notice">{t("PR 지켜보기가 꺼져 있습니다. 설정 › 일반에서 켭니다.")}</p>}
        {items.length > 0 && (
          <ul>
            {groups.rows.map((item) => (
              <FindingRow key={item.finding.id} item={item} bridge={bridge} now={now} />
            ))}
            {groups.waiting.length > 0 && (
              <FoundCard
                kind="waiting"
                title={t`다음 묶음에 모으는 중 · ${groups.waiting.length}개`}
                detail={
                  state.nextDigestAt
                    ? `${t("{time}에 묶어 알립니다", { time: clockLabel(state.nextDigestAt) })} · ${pullsOf(groups.waiting)}`
                    : pullsOf(groups.waiting)
                }
                items={groups.waiting}
                open={openCards.has(WAITING_CARD)}
                onToggle={() => toggle(WAITING_CARD)}
                bridge={bridge}
                now={now}
              />
            )}
            {groups.digests.map((digest) => (
              <FoundCard
                key={digest.id}
                kind="digest"
                title={t`묶음 · ${digest.items.length}개`}
                detail={pullsOf(digest.items)}
                items={digest.items}
                at={digest.at}
                open={openCards.has(digest.id)}
                onToggle={() => toggle(digest.id)}
                bridge={bridge}
                now={now}
              />
            ))}
          </ul>
        )}
        {state.watches.length > 0 && (
          <div className="watch-list" aria-label={t("지켜보는 PR")}>
            <header>
              <span>{t("지켜보는 PR")}</span>
              <small>{t("Peacock이 꺼져 있으면 감시하지 않습니다.")}</small>
            </header>
            <ul>
              {state.watches.map((watch) => (
                <WatchRow key={watch.id} watch={watch} bridge={bridge} now={now} />
              ))}
            </ul>
          </div>
        )}
      </section>
    </div>
  );
}

/** Settings › 일반: the one switch for every watch, and how often the digest gathers. */
export function WatchSettingsSection({ bridge }: { bridge: WatchDesktopBridge | undefined }) {
  useLanguage();
  const { state } = useWatchState(bridge);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState("");
  if (!bridge) return null;
  const label = t("PR 지켜보기");
  return (
    <SettingsSection
      title={label}
      description={t("Peacock이 켜져 있는 동안만 확인합니다. 앱이 꺼져 있으면 감시하지 않습니다.")}
    >
      <div className="settings-toggle-row">
        <span>
          <strong>{t("PR 지켜보기 켜기")}</strong>
          <small>
            {t("diff 패널에서 지켜보기로 고른 PR의 CI 실패와 새 리뷰를 한 시간에 한 번 확인해 알리고 Inbox의 ‘찾아온 것’에 올립니다. Dock 배지에는 세지 않습니다.")}
          </small>
          {problem && (
            <small className="composer-error" role="alert">
              {problem}
            </small>
          )}
        </span>
        <input
          type="checkbox"
          aria-label={t("PR 지켜보기 켜기")}
          checked={state?.enabled ?? false}
          disabled={!state || saving}
          onChange={(event) => {
            const enabled = event.target.checked;
            setSaving(true);
            setProblem("");
            void bridge
              .setEnabled(enabled)
              .catch((error: unknown) => setProblem(humanErrorMessage(error)))
              .finally(() => setSaving(false));
          }}
        />
      </div>
      <div className="settings-toggle-row">
        <span>
          <strong>{t("묶음 주기")}</strong>
          <small>{t("‘묶음으로 알림’인 감시가 찾은 것을 이 주기마다 모아, 확인하지 않은 것이 있으면 알림 한 번과 Inbox 카드 하나로 보냅니다.")}</small>
          {state?.nextDigestAt && (
            <small>{t("다음 묶음 {time}", { time: clockLabel(state.nextDigestAt) })}</small>
          )}
        </span>
        <Dropdown
          ariaLabel={t("묶음 주기")}
          value={state?.digestCadence ?? DEFAULT_WATCH_DIGEST_CADENCE}
          options={WATCH_DIGEST_CADENCES.map((cadence) => ({ value: cadence, label: cadenceLabel(cadence) }))}
          onChange={(cadence) => {
            setProblem("");
            void bridge.setDigestCadence(cadence).catch((error: unknown) => setProblem(humanErrorMessage(error)));
          }}
        />
      </div>
    </SettingsSection>
  );
}
