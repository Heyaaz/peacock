import { memo } from "react";
import { GitBranch } from "lucide-react";
import type { GitStatusSnapshot } from "../../shared/agent-contract";
import type { AgentSession } from "../backend/types";
import { t } from "../i18n";
import { AgentMark } from "./agent-mark";
import { statusLabel } from "./format";
import { PanelToggleButton } from "./panel-launcher";
import { sessionBranch, sessionDirectoryLabel } from "./session-directory";

interface ChatHeaderProps {
  selectedSession: AgentSession;
  selectedGit: GitStatusSnapshot | null;
  surface: "chat" | "terminal";
  setSurface: (surface: "chat" | "terminal") => void;
  setTerminalMounted: (mounted: boolean) => void;
  terminalAgent?: boolean;
  surfaceToggle?: boolean;
  panelsOpen?: boolean;
  onTogglePanels?: () => void;
}

function ChatHeaderView({
  selectedSession,
  selectedGit,
  surface,
  setSurface,
  setTerminalMounted,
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
          {selectedSession.currentDirectory && (
            <span
              className="chat-branch"
              title={t`에이전트가 작업 중인 폴더: ${selectedSession.currentDirectory.path}`}
            >
              {sessionDirectoryLabel(selectedSession.workspace, selectedSession.currentDirectory.path)}
            </span>
          )}
          {sessionBranch(selectedSession, selectedGit?.branch) && (
            <span
              className="chat-branch"
              title={t`${selectedSession.currentDirectory?.path ?? selectedGit?.workspace ?? selectedSession.workspace}의 현재 Git 브랜치`}
            >
              <GitBranch size={11} />
              {sessionBranch(selectedSession, selectedGit?.branch)}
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
      {onTogglePanels && <PanelToggleButton open={panelsOpen} onClick={onTogglePanels} />}
    </div>
  </header>
  );
}

export const ChatHeader = memo(ChatHeaderView);
