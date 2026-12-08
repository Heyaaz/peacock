import { ArrowLeftRight, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import type {
  AgentKindId,
  AgentSession,
  TranscriptItem,
} from "../../shared/agent-contract";
import { agentCatalogEntry } from "../../shared/agent-catalog";
import {
  buildHandoffPrompt,
  handoffTargetKinds,
  hasHandoffConversation,
} from "../../shared/provider-handoff";
import type { AgentAvailability } from "../../shared/terminal-ipc";
import { AgentMark } from "./agent-mark";
import { humanErrorMessage } from "./format";
import { t } from "../i18n";

interface HandoffDialogProps {
  source: AgentSession;
  transcript: TranscriptItem[];
  /** Reads the source's conversation when the window has not loaded it (a terminal-only agent). */
  loadTranscript?: (sessionId: string) => Promise<TranscriptItem[]>;
  onCancel: () => void;
  onHandoff: (targetAgentKind: AgentKindId) => Promise<void>;
}

/**
 * Picks the agent that takes over a conversation.
 *
 * Only chat agents the app can send into are offered; Claude Code and Codex run
 * only a terminal here. The prompt shown is the one the host will build and send,
 * so the user can see what leaves the session before switching.
 */
export function HandoffDialog({
  source,
  transcript,
  loadTranscript,
  onCancel,
  onHandoff,
}: HandoffDialogProps) {
  const targets = useMemo(() => handoffTargetKinds(source), [source]);
  const [agents, setAgents] = useState<AgentAvailability[]>([]);
  const [loadedItems, setLoadedItems] = useState<TranscriptItem[]>([]);
  const [picked, setPicked] = useState<AgentKindId | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const terminalBridge = window.agentControlDesktop?.terminal;
  // The window's copy is fresher than a read started when this opened; use it
  // whenever it has a conversation, and fall back to the one read here.
  const items = transcript.length > 0 ? transcript : loadedItems;
  const firstInstalled =
    targets.find((kind) => agents.find((agent) => agent.id === kind)?.installed) ??
    targets[0] ??
    null;
  const pickedAvailable =
    picked !== null &&
    targets.includes(picked) &&
    agents.find((agent) => agent.id === picked)?.installed !== false;
  const target = pickedAvailable ? picked : firstInstalled;

  useEffect(() => {
    if (typeof terminalBridge?.listAgents !== "function") return;
    let current = true;
    terminalBridge.listAgents().then(
      (found) => {
        if (current) setAgents(found);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [terminalBridge]);

  useEffect(() => {
    if (transcript.some((item) => item.kind === "message")) return;
    if (!loadTranscript) return;
    let current = true;
    loadTranscript(source.id).then(
      (loaded) => {
        if (current) setLoadedItems(loaded);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [loadTranscript, source.id, transcript]);

  const targetName = target ? agentCatalogEntry(target).name : "";
  const prompt = useMemo(
    () => (target ? buildHandoffPrompt(source, items, targetName) : ""),
    [items, source, target, targetName],
  );
  const hasConversation = hasHandoffConversation(items);
  const selectedInstalled =
    target !== null &&
    agents.find((agent) => agent.id === target)?.installed === true;
  const running = source.status === "running" || source.status === "waiting";

  async function submit(event: FormEvent): Promise<void> {
    event.preventDefault();
    if (!target || busy || !hasConversation) return;
    setBusy(true);
    setError("");
    try {
      await onHandoff(target);
    } catch (failure) {
      setError(humanErrorMessage(failure));
      setBusy(false);
    }
  }

  return (
    <div className="modal-backdrop" role="presentation" onMouseDown={onCancel}>
      <form
        className="new-session-dialog handoff-dialog"
        aria-label={t("다른 에이전트로 이어가기")}
        onSubmit={(event) => void submit(event)}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <span>
            <ArrowLeftRight size={26} />
          </span>
          <div>
            <h2>{t("다른 에이전트로 이어가기")}</h2>
            <p>
              {t("이 대화의 원래 요청, 최근 내용, 건드린 파일을 새 세션의 첫 메시지로 보냅니다. 숨은 추론과 도구 출력 본문은 보내지 않습니다.")}
            </p>
          </div>
          <button className="icon-button" type="button" onClick={onCancel}>
            <X size={18} />
          </button>
        </header>
        <fieldset className="agent-options">
          <legend>{t("이어받을 에이전트")}</legend>
          {targets.map((kind) => {
            const agent = agents.find((candidate) => candidate.id === kind);
            const name = agent?.name ?? agentCatalogEntry(kind).name;
            return (
              <label
                key={kind}
                className={agent?.installed === false ? "agent-options__unavailable" : undefined}
                title={agent?.installed === false ? agent.reason : agent?.binary ?? name}
              >
                <input
                  type="radio"
                  name="handoff-agent"
                  value={kind}
                  checked={target === kind}
                  disabled={busy || agent?.installed === false}
                  onChange={() => setPicked(kind)}
                />{" "}
                <AgentMark agentKind={kind} size={15} />
                {name}
                {agent?.installed === false ? (
                  <small>{agent.reason ?? t("사용할 수 없음")}</small>
                ) : agent?.version ? (
                  <small>{agent.version}</small>
                ) : null}
              </label>
            );
          })}
        </fieldset>
        <p className="handoff-note">
          {t`작업 폴더는 그대로 둡니다: ${source.workspace}`}
          {running
            ? t(" 진행 중인 턴은 지금까지 끝난 부분까지만 반영됩니다.")
            : ""}
        </p>
        {target === "claude" && (
          <p className="handoff-note">
            {t("Claude Code는 터미널에서 시작합니다. 처음 여는 폴더는 터미널에서 신뢰를 승인해야 하며, 승인하면 첫 메시지가 자동으로 전송됩니다.")}
          </p>
        )}
        {hasConversation ? (
          <details className="handoff-preview">
            <summary>{t`보낼 내용 미리보기 (${prompt.length.toLocaleString()}자)`}</summary>
            <pre>
              {prompt.slice(0, 1_500)}
              {prompt.length > 1_500 ? "\n…" : ""}
            </pre>
          </details>
        ) : (
          <p role="alert">{t("이 세션에는 아직 이어갈 대화가 없습니다.")}</p>
        )}
        {error && <p role="alert">{error}</p>}
        <footer>
          <button type="button" className="button-secondary" onClick={onCancel} disabled={busy}>
            {t("취소")}
          </button>
          <button
            type="submit"
            className="button-primary"
            disabled={!target || !selectedInstalled || busy || !hasConversation}
          >
            {busy ? t("전환 중…") : t("전환")}
          </button>
        </footer>
      </form>
    </div>
  );
}
