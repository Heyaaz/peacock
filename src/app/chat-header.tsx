import { GitBranch, Layers, PanelRight } from "lucide-react";
import type { GitStatusSnapshot } from "../../shared/agent-contract";
import type { AgentSession, ToolViewMode } from "../backend/types";
import { t } from "../i18n";
import { AgentMark } from "./agent-mark";
import { statusLabel } from "./format";
import { Dropdown } from "./primitives";

interface ChatHeaderProps {
  selectedSession: AgentSession;
  selectedGit: GitStatusSnapshot | null;
  surface: "chat" | "terminal";
  setSurface: (surface: "chat" | "terminal") => void;
  setTerminalMounted: (mounted: boolean) => void;
  toolViewMode: ToolViewMode;
  changeToolViewMode: (mode: ToolViewMode) => void;
  /**
   * A terminal agent's chat (Claude Code, omp): the agent's terminal is the session's own, and
   * GJC's changed-files and session-info panels have nothing to read for it.
   */
  terminalAgent?: boolean;
  /** Absent where the session has one screen only (a phone shows a terminal agent's chat). */
  surfaceToggle?: boolean;
  /**
   * Whether a panel is open on the right: one of them, or the list of them. The button is pressed
   * then, and closes them.
   */
  panelsOpen?: boolean;
  /**
   * Opens the list of panels, or closes the panels that are open. The one button every panel, the
   * conversation tree and the hand-off hang from (see panel-launcher.tsx); absent where the session
   * has none of them to offer.
   */
  onTogglePanels?: () => void;
}

export function ChatHeader({
  selectedSession,
  selectedGit,
  surface,
  setSurface,
  setTerminalMounted,
  toolViewMode,
  changeToolViewMode,
  terminalAgent = false,
  surfaceToggle = true,
  panelsOpen = false,
  onTogglePanels,
}: ChatHeaderProps) {
  return (
  <header className="chat-header">
    <div className="chat-identity">
      <span className="header-avatar header-avatar--terminal">
        <AgentMark agentKind={selectedSession.agentKind} size={22} />
      </span>
      <span>
        <strong>{selectedSession.title}</strong>
        <small>
          <span
            className={`presence-inline presence-inline--${selectedSession.phase === "compacting" ? "compacting" : selectedSession.status}`}
          />
          {statusLabel(selectedSession.status, selectedSession.phase)}
          {selectedSession.attachment === "terminal-only" && (
            <span className="chat-sync">{t("제어 연결 없음 · 기록 동기화 중")}</span>
          )}
          {selectedSession.attachment === "recovering" && (
            <span
              className="chat-sync"
              title={t("삭제·재연결 결과를 확인하지 못해 기록을 보존했습니다. 이 세션은 다시 이어서 진행해야 보낼 수 있습니다.")}
            >
              {t("복구 필요 · 읽기 전용")} </span>
          )}
          {terminalAgent && (
            <span className="chat-branch" title={selectedSession.workspace}>
              {selectedSession.subtitle}
            </span>
          )}
          {(selectedGit?.branch ||
            selectedSession.worktree?.branch) && (
            <span
              className="chat-branch"
              title={t`${selectedGit?.workspace ?? selectedSession.workspace}의 현재 Git 브랜치`}
            >
              <GitBranch size={11} />
              {selectedGit?.branch || selectedSession.worktree?.branch}
            </span>
          )}
        </small>
      </span>
    </div>
    <div className="chat-header__actions">
      {surfaceToggle && (
      <div className="surface-mode-toggle" role="group" aria-label={t("채팅과 터미널")}>
        <button
          type="button"
          className={surface === "chat" ? "is-active" : ""}
          aria-pressed={surface === "chat"}
          onClick={() => setSurface("chat")}
        >
          {t("채팅")}
        </button>
        <button
          type="button"
          className={surface === "terminal" ? "is-active" : ""}
          aria-pressed={surface === "terminal"}
          data-terminal-toggle
          onClick={() => {
            if (!terminalAgent) setTerminalMounted(true);
            setSurface("terminal");
          }}
        >
          {t("터미널")}
        </button>
      </div>
      )}
      <div className="tool-view-mode-toggle">
        <Dropdown ariaLabel={t("대화 표시 방식")} icon={<Layers size={15} aria-hidden="true" />} value={toolViewMode} onChange={changeToolViewMode}
          options={[
            { value: "basic", label: t("요약"), description: t("도구 요약") },
            { value: "reasoning", label: t("기본"), description: t("도구 카드") },
            { value: "detailed", label: t("상세"), description: t("추론까지 펼침") },
          ]} />
      </div>
      {onTogglePanels && (
        <button
          className={`icon-button ${panelsOpen ? "is-active" : ""}`}
          type="button"
          data-panel-toggle
          title={t("패널 열기·닫기")}
          aria-label={t("패널 열기·닫기")}
          aria-pressed={panelsOpen}
          onClick={onTogglePanels}
        >
          <PanelRight size={18} />
        </button>
      )}
    </div>
  </header>
  );
}
