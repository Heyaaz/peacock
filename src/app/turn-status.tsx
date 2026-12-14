import { useEffect, useState, type FormEvent } from "react";
import { Check, ChevronRight, Circle, CircleDot, ListChecks, MessageSquarePlus, Square, Timer, X } from "lucide-react";
import type { SessionLiveStatus, SubagentMessage, SubagentSnapshot, TodoSnapshotTask } from "../../shared/agent-contract";
import { t } from "../i18n";
import { isCompactingLabel } from "./format";
import { PanelListButton } from "./panel-launcher";

const DONE = new Set(["completed", "done", "complete"]);
const ACTIVE = new Set(["in_progress", "in-progress", "active", "running"]);

function elapsedLabel(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function TaskMark({ task }: { task: TodoSnapshotTask }) {
  if (DONE.has(task.status ?? "")) return <Check size={12} className="turn-status-task-icon is-done" aria-label={t("완료")} />;
  if (ACTIVE.has(task.status ?? "")) return <CircleDot size={12} className="turn-status-task-icon is-active" aria-label={t("진행 중")} />;
  return <Circle size={12} className="turn-status-task-icon" aria-label={t("대기")} />;
}

export function TurnStatusLine({
  status,
  running,
  hideContext = false,
}: {
  status: SessionLiveStatus;
  running: boolean;
  hideContext?: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());
  const [todoOpen, setTodoOpen] = useState(false);
  const started = running ? status.turnStartedAtMs : undefined;
  useEffect(() => {
    if (started === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [started]);
  useEffect(() => {
    if (!todoOpen) return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== "Escape" && event.key !== "Esc") return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.defaultPrevented) return;
      event.preventDefault();
      setTodoOpen(false);
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [todoOpen]);
  const tasks = (status.todo ?? []).flatMap((phase) => phase.tasks);
  const done = tasks.filter((task) => DONE.has(task.status ?? "")).length;
  const activity = status.activity ? t(status.activity) : undefined;
  const parts = [
    started !== undefined,
    running && Boolean(activity),
    tasks.length > 0,
    !hideContext && status.contextPercent !== undefined,
  ];
  if (!parts.some(Boolean)) return null;
  return (
    <div className="turn-status-line" role="status">
      {started !== undefined && (
        <span className="turn-status-elapsed" title={t("이번 턴이 지난 시간")}>
          <Timer size={12} aria-hidden="true" />
          {elapsedLabel(now - started)}
        </span>
      )}
      {running && activity && (
        <span className={`turn-status-activity${isCompactingLabel(activity) ? " is-compacting" : ""}`} title={activity}>
          {activity}
        </span>
      )}
      {tasks.length > 0 && (
        <span className="turn-status-todo">
          <button type="button" aria-expanded={todoOpen} title={t("할 일 목록")} onClick={() => setTodoOpen((open) => !open)}>
            <ListChecks size={12} aria-hidden="true" />
            {done}/{tasks.length}
          </button>
          {todoOpen && (
            <span className="turn-status-todo-menu" role="dialog" aria-label={t("할 일 목록")}>
              <header>
                <strong>{t("할 일")}</strong>
                <small>
                  {done}/{tasks.length}
                </small>
                <button type="button" className="icon-button" aria-label={t("닫기")} onClick={() => setTodoOpen(false)}>
                  <X size={12} />
                </button>
              </header>
              {(status.todo ?? []).map((phase, phaseIndex) => (
                <section key={`${phase.name ?? ""}-${phaseIndex}`}>
                  {phase.name && <strong>{phase.name}</strong>}
                  <ul>
                    {phase.tasks.map((task, index) => (
                      <li key={index} className={DONE.has(task.status ?? "") ? "is-done" : ""}>
                        <TaskMark task={task} />
                        <span>{task.content}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </span>
          )}
        </span>
      )}
      {!hideContext && status.contextPercent !== undefined && (
        <span className="turn-status-context" title={t("이 대화가 쓴 컨텍스트 비율")}>
          {t`컨텍스트 ${Math.round(status.contextPercent)}%`}
        </span>
      )}
    </div>
  );
}

const SUBAGENT_STATUS: Record<SubagentSnapshot["status"], string> = {
  running: "실행 중",
  completed: "완료",
  failed: "실패",
  waiting: "대기",
};

function money(value: number): string {
  return value >= 1 ? `$${value.toFixed(2)}` : `$${value.toFixed(3)}`;
}

function tokens(value: number): string {
  return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
}

const STRIP_ROWS = 3;

export function SubagentStrip({
  subagents,
  onOpen,
}: {
  subagents: readonly SubagentSnapshot[];
  onOpen?: () => void;
}) {
  const live = subagents.filter((agent) => agent.status === "running" || agent.status === "waiting");
  const done = subagents.filter((agent) => agent.status === "completed").length;
  const failed = subagents.filter((agent) => agent.status === "failed").length;
  const ticking = live.some((agent) => agent.startedAtMs !== undefined);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);
  if (subagents.length === 0) return null;
  const summary = [
    live.length > 0 ? t`서브에이전트 ${live.length}개 실행 중` : t`서브에이전트 ${subagents.length}개`,
    done > 0 ? t`완료 ${done}` : undefined,
    failed > 0 ? t`실패 ${failed}` : undefined,
  ].filter(Boolean).join(" · ");
  return (
    <section className={`subagent-strip${live.length > 0 ? " is-live" : ""}`} role="status" aria-label={t("서브에이전트")}>
      <button
        type="button"
        className="subagent-strip-head"
        disabled={!onOpen}
        title={onOpen ? t("서브에이전트 패널 열기") : undefined}
        onClick={onOpen}
      >
        <span className="subagent-strip-pulse" aria-hidden="true" />
        <span className="subagent-strip-summary">{summary}</span>
        {onOpen && <ChevronRight size={12} aria-hidden="true" />}
      </button>
      {live.length > 0 && (
        <ul>
          {live.slice(0, STRIP_ROWS).map((agent) => {
            const elapsed = agent.startedAtMs !== undefined ? now - agent.startedAtMs : agent.elapsedMs;
            const doing = agent.recent ?? agent.objective ?? t(SUBAGENT_STATUS[agent.status]);
            const meta = [
              agent.toolCount !== undefined ? t`도구 ${agent.toolCount}` : undefined,
              elapsed !== undefined ? elapsedLabel(elapsed) : undefined,
            ].filter(Boolean);
            return (
              <li key={agent.id} className={`subagent-strip-row subagent-strip-row--${agent.status}`}>
                <strong>{agent.label}</strong>
                <span className="subagent-strip-doing" title={doing}>
                  {doing}
                </span>
                {meta.length > 0 && <small>{meta.join(" · ")}</small>}
              </li>
            );
          })}
          {live.length > STRIP_ROWS && <li className="subagent-strip-more">{t`외 ${live.length - STRIP_ROWS}개`}</li>}
        </ul>
      )}
    </section>
  );
}

export interface SubagentControl {
  cancel(subagentId: string): Promise<unknown>;
  steer(subagentId: string, message: string): Promise<unknown>;
  messages(subagentId: string): Promise<SubagentMessage[]>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type Transcript = { state: "loading" } | { state: "ready"; messages: SubagentMessage[] } | { state: "failed"; error: string };

function SubagentRow({ agent, control }: { agent: SubagentSnapshot; control?: SubagentControl }) {
  const [steering, setSteering] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<Transcript | null>(null);
  const live = agent.status === "running" || agent.status === "waiting";
  const meta = [
    agent.model,
    agent.costUsd !== undefined ? money(agent.costUsd) : undefined,
    agent.elapsedMs !== undefined ? elapsedLabel(agent.elapsedMs) : undefined,
    agent.toolCount !== undefined ? t`도구 ${agent.toolCount}` : undefined,
    agent.contextTokens !== undefined
      ? agent.contextWindow
        ? t`컨텍스트 ${Math.round((agent.contextTokens / agent.contextWindow) * 100)}%`
        : t`토큰 ${tokens(agent.contextTokens)}`
      : undefined,
  ].filter(Boolean);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      return true;
    } catch (failure) {
      setError(errorText(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const toggleTranscript = () => {
    if (!control) return;
    if (transcript) {
      setTranscript(null);
      return;
    }
    setTranscript({ state: "loading" });
    control.messages(agent.id).then(
      (messages) => setTranscript({ state: "ready", messages }),
      (failure: unknown) => setTranscript({ state: "failed", error: errorText(failure) }),
    );
  };
  const submitSteer = async (event: FormEvent) => {
    event.preventDefault();
    const message = draft.trim();
    if (!control || !message) return;
    if (await run(() => control.steer(agent.id, message))) {
      setDraft("");
      setSteering(false);
    }
  };
  return (
    <li className={`subagent-row subagent-row--${agent.status}`}>
      <span className="subagent-row-head">
        <strong>{agent.label}</strong>
        <span className={`subagent-status subagent-status--${agent.status}`}>{t(SUBAGENT_STATUS[agent.status])}</span>
      </span>
      {agent.objective && <p className="subagent-objective">{agent.objective}</p>}
      {meta.length > 0 && <small className="subagent-meta">{meta.join(" · ")}</small>}
      {agent.recent && <small className="subagent-recent">{agent.recent}</small>}
      {control ? (
        <span className="subagent-actions">
          <button
            type="button"
            className="subagent-action"
            aria-expanded={transcript !== null}
            title={agent.sessionFile ?? t("서브에이전트 대화")}
            onClick={toggleTranscript}
          >
            <ChevronRight size={12} className="subagent-action-chevron" aria-hidden="true" />
            {t("대화 보기")}
          </button>
          {live && (
            <button type="button" className="subagent-action" aria-expanded={steering} onClick={() => setSteering((open) => !open)}>
              <MessageSquarePlus size={12} aria-hidden="true" />
              {t("지시 추가")}
            </button>
          )}
          {live && (
            <button
              type="button"
              className="subagent-action subagent-action--stop"
              disabled={busy}
              onClick={() => void run(() => control.cancel(agent.id))}
            >
              <Square size={10} aria-hidden="true" />
              {t("중지")}
            </button>
          )}
        </span>
      ) : (
        agent.sessionFile && (
          <code className="subagent-file" title={t("서브에이전트 기록 파일")}>
            {agent.sessionFile}
          </code>
        )
      )}
      {steering && control && (
        <form className="subagent-steer" onSubmit={(event) => void submitSteer(event)}>
          <input
            autoFocus
            value={draft}
            placeholder={t("서브에이전트에게 더 알릴 내용")}
            aria-label={t("서브에이전트에게 더 알릴 내용")}
            onChange={(event) => setDraft(event.target.value)}
          />
          <button type="submit" disabled={busy || !draft.trim()}>
            {t("보내기")}
          </button>
        </form>
      )}
      {error && <small className="subagent-error">{error}</small>}
      {transcript && (
        <div className="subagent-transcript">
          {transcript.state === "loading" && <small>{t("대화를 읽는 중…")}</small>}
          {transcript.state === "failed" && <small className="subagent-error">{transcript.error}</small>}
          {transcript.state === "ready" &&
            (transcript.messages.length === 0 ? (
              <small>{t("아직 대화가 없습니다")}</small>
            ) : (
              <ol>
                {transcript.messages.map((message, index) => (
                  <li
                    key={index}
                    className={`subagent-message subagent-message--${message.role}${message.error ? " is-error" : ""}`}
                  >
                    <span className="subagent-message-role">
                      {message.role === "tool" ? message.tool : message.role === "user" ? t("지시") : t("응답")}
                    </span>
                    {message.text && <p>{message.text}</p>}
                  </li>
                ))}
              </ol>
            ))}
        </div>
      )}
    </li>
  );
}

export function SubagentsPanel({
  subagents,
  onClose,
  onBack,
  control,
}: {
  subagents: readonly SubagentSnapshot[];
  onClose: () => void;
  onBack?: () => void;
  control?: SubagentControl;
}) {
  const order: SubagentSnapshot["status"][] = ["running", "waiting", "completed", "failed"];
  const sorted = [...subagents].sort((left, right) => order.indexOf(left.status) - order.indexOf(right.status));
  return (
    <aside className="subagents-panel" aria-label={t("서브에이전트")}>
      <header>
        <strong>{t("서브에이전트")}</strong>
        <small>{subagents.length}</small>
        {onBack && <PanelListButton onClick={onBack} />}
        <button type="button" className="icon-button" aria-label={t("닫기")} onClick={onClose}>
          <X size={14} />
        </button>
      </header>
      {sorted.length === 0 ? (
        <p className="subagents-empty">{t("이 대화에서 실행된 서브에이전트가 없습니다")}</p>
      ) : (
        <ul>
          {sorted.map((agent) => (
            <SubagentRow key={agent.id} agent={agent} control={control} />
          ))}
        </ul>
      )}
    </aside>
  );
}
