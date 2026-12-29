import { ChevronRight } from "lucide-react";
import { memo, useEffect, useId, useState } from "react";
import { agentCatalogEntry } from "../../shared/agent-catalog";
import type { DelegationBoard } from "../../shared/agent-contract";
import {
  isDelegationSettled,
  isDelegationUnreceived,
  type DelegationRecord,
  type DelegationState,
} from "../../shared/delegation";
import type { AgentSession } from "../backend/types";
import { t, useLanguage } from "../i18n";
import { humanErrorMessage } from "./format";
import { useClockTick } from "./use-clock-tick";
import "./delegation-strip.css";

const STATE_LABELS: Record<DelegationState, string> = {
  starting: "전달 중",
  submitted: "전달 중",
  running: "실행 중",
  needs_user: "확인 필요",
  cancelling: "중단 중",
  completed: "완료",
  failed: "실패",
  cancelled: "중단됨",
  unknown: "확정 불가",
};

const STATE_ORDER: Record<DelegationState, number> = {
  needs_user: 0,
  failed: 1,
  unknown: 1,
  starting: 2,
  submitted: 2,
  running: 2,
  cancelling: 2,
  completed: 3,
  cancelled: 3,
};

const STOPPABLE: ReadonlySet<DelegationState> = new Set(["starting", "submitted", "running", "needs_user"]);

const SHOWN_FIELDS = [
  "id",
  "state",
  "title",
  "agent",
  "sessionId",
  "attention",
  "reason",
  "createdAt",
  "settledAt",
] as const;

const NO_WORKERS: readonly DelegationRecord[] = [];

function shownWorkers(records: readonly DelegationRecord[], conductorSessionId: string): readonly DelegationRecord[] {
  const shown = records.filter(
    (record) =>
      record.conductorSessionId === conductorSessionId &&
      (!isDelegationSettled(record.state) || isDelegationUnreceived(record)),
  );
  if (shown.every((record) => record.state === "completed" || record.state === "cancelled")) return NO_WORKERS;
  return shown.sort(
    (left, right) => STATE_ORDER[left.state] - STATE_ORDER[right.state] || left.createdAt - right.createdAt,
  );
}

function sameWorkers(left: readonly DelegationRecord[], right: readonly DelegationRecord[]): boolean {
  return (
    left.length === right.length &&
    left.every((record, index) => SHOWN_FIELDS.every((field) => record[field] === right[index]![field]))
  );
}

function useShownWorkers(board: DelegationBoard, conductorSessionId: string): readonly DelegationRecord[] {
  const [workers, setWorkers] = useState(NO_WORKERS);
  useEffect(() => {
    let current: readonly DelegationRecord[] | undefined;
    const take = (records: DelegationRecord[]): void => {
      const next = shownWorkers(records, conductorSessionId);
      if (current && sameWorkers(current, next)) return;
      current = next;
      setWorkers(next);
    };
    const unsubscribe = board.onChanged(take);
    take(board.list());
    return () => {
      unsubscribe();
    };
  }, [board, conductorSessionId]);
  return workers;
}

function summaryLine(workers: readonly DelegationRecord[]): string {
  const count = (state: DelegationState): number => workers.filter((record) => record.state === state).length;
  const waiting = count("needs_user");
  const failed = count("failed");
  const unknown = count("unknown");
  const completed = count("completed");
  const stopped = count("cancelled");
  const active = workers.length - waiting - failed - unknown - completed - stopped;
  return [
    t`워커 ${workers.length}`,
    waiting > 0 ? t`확인 필요 ${waiting}` : undefined,
    failed > 0 ? t`실패 ${failed}` : undefined,
    unknown > 0 ? t`확정 불가 ${unknown}` : undefined,
    active > 0 ? t`실행 중 ${active}` : undefined,
    completed > 0 ? t`완료 ${completed}` : undefined,
    stopped > 0 ? t`중단됨 ${stopped}` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

const CODE_WITH_NOTE =
  /^(limit_exceeded|no_answer|session_deleted|process_killed|turn_failed|process_exited\([^)]*\))\. ([\s\S]+)$/u;

function reasonText(reason: string): string {
  const noted = CODE_WITH_NOTE.exec(reason);
  if (noted) return `${reasonText(noted[1]!)}. ${t(noted[2]!)}`;
  if (reason === "limit_exceeded") return t("사용량 한도를 넘어 멈췄습니다");
  if (reason === "turn_failed") return t("작업 중 오류가 났습니다");
  if (reason === "process_killed") return t("워커 프로세스가 강제로 종료됐습니다");
  if (reason === "session_deleted") return t("워커 세션이 삭제됐습니다");
  if (reason === "no_answer") return t("답 없이 끝났습니다");
  const exited = /^process_exited\((.*)\)$/u.exec(reason);
  if (exited)
    return /^-?\d+$/u.test(exited[1]!)
      ? t`워커 프로세스가 종료됐습니다 (코드 ${exited[1]})`
      : t("워커 프로세스가 종료됐습니다");
  const failure = /^(turn_failed|delivery_failed|start_failed): ([\s\S]*)$/u.exec(reason);
  if (failure?.[1] === "turn_failed") return t`작업 중 오류가 났습니다: ${failure[2]}`;
  if (failure?.[1] === "delivery_failed") return t`작업을 전달하지 못했습니다: ${failure[2]}`;
  if (failure?.[1] === "start_failed") return t`워커를 시작하지 못했습니다: ${failure[2]}`;
  return t(reason);
}

function detailLine(record: DelegationRecord, session: AgentSession | undefined): string | undefined {
  if (record.state === "needs_user") return record.attention ? t(record.attention) : undefined;
  if (record.state === "failed" || record.state === "unknown")
    return record.reason ? reasonText(record.reason) : undefined;
  if (record.state === "completed") return undefined;
  const activity = session?.liveStatus?.activity;
  return activity ? t(activity) : undefined;
}

function elapsedLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function DelegationStripView({
  board,
  conductorSessionId,
  sessions,
  readOnly = false,
  placement = "composer",
  onOpenSession,
  onError,
}: {
  board: DelegationBoard;
  conductorSessionId: string;
  sessions: readonly AgentSession[];
  readOnly?: boolean;
  placement?: "composer" | "terminal";
  onOpenSession: (sessionId: string) => void;
  onError: (message: string) => void;
}) {
  useLanguage();
  const workers = useShownWorkers(board, conductorSessionId);
  const [open, setOpen] = useState(false);
  const [stopping, setStopping] = useState<ReadonlySet<string>>(() => new Set());
  const listId = useId();
  const live = workers.some((record) => !isDelegationSettled(record.state));
  const now = useClockTick(open && live, 1000);
  if (open && workers.length === 0) setOpen(false);
  if (workers.length === 0) return null;

  const waiting = workers.find((record) => record.state === "needs_user")?.attention;
  const stoppable = !readOnly && typeof board.cancelWorker === "function";
  const stop = async (delegationId: string): Promise<void> => {
    setStopping((current) => new Set(current).add(delegationId));
    try {
      await board.cancelWorker!(delegationId);
    } catch (error) {
      onError(humanErrorMessage(error));
    } finally {
      setStopping((current) => {
        const next = new Set(current);
        next.delete(delegationId);
        return next;
      });
    }
  };

  const strip = (
    <section className={`subagent-strip delegation-strip${live ? " is-live" : ""}`} aria-label={t("위임 현황")}>
      <button
        type="button"
        className="subagent-strip-head delegation-strip-head"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        {live && <span className="subagent-strip-pulse" aria-hidden="true" />}
        <span className="subagent-strip-summary">{summaryLine(workers)}</span>
        {waiting && (
          <span className="delegation-strip-attention" title={t(waiting)}>
            · {t(waiting)}
          </span>
        )}
        <ChevronRight size={12} className="delegation-strip-chevron" aria-hidden="true" />
      </button>
      {open && (
        <ul id={listId}>
          {workers.map((record) => {
            const session = sessions.find((candidate) => candidate.id === record.sessionId);
            const detail = detailLine(record, session);
            const endedAt = isDelegationSettled(record.state) ? (record.settledAt ?? record.updatedAt) : now;
            const body = (
              <>
                <span className="delegation-strip-line">
                  <strong className="delegation-strip-title">{record.title}</strong>
                  <span className="delegation-strip-agent">{agentCatalogEntry(record.agent).name}</span>
                  <span className="delegation-strip-state">{t(STATE_LABELS[record.state])}</span>
                  <small className="delegation-strip-time">{elapsedLabel(endedAt - record.createdAt)}</small>
                </span>
                {detail && (
                  <span className="delegation-strip-detail" title={detail}>
                    {detail}
                  </span>
                )}
              </>
            );
            return (
              <li key={record.id} className="delegation-strip-row">
                {session ? (
                  <button
                    type="button"
                    className="delegation-strip-open"
                    title={t("워커 세션 열기")}
                    onClick={() => onOpenSession(session.id)}
                  >
                    {body}
                  </button>
                ) : (
                  <div className="delegation-strip-open">{body}</div>
                )}
                {stoppable && STOPPABLE.has(record.state) && (
                  <button
                    type="button"
                    className="subagent-action subagent-action--stop delegation-strip-stop"
                    disabled={stopping.has(record.id)}
                    aria-label={t`${record.title} 중단`}
                    onClick={() => void stop(record.id)}
                  >
                    {t("중단")}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
  return placement === "terminal" ? <div className="delegation-strip-terminal">{strip}</div> : strip;
}

export const DelegationStrip = memo(DelegationStripView);
