import { Columns2, GitBranch, Rows2, SquareTerminal, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { GitStatusSnapshot } from "../../shared/agent-contract";
import type { AgentSession } from "../backend/types";
import { t } from "../i18n";
import { PanelToggleButton } from "./panel-launcher";
import { TerminalView } from "./terminal-view";

type SplitDirection = "none" | "horizontal" | "vertical";

/**
 * A terminal session in place of a conversation: its title, folder, and terminal.
 * Supports side-by-side / top-bottom split panes, and, beside the terminal, the embedded browser
 * pane, the read-only file viewer, the git diff panel and the list of panels that opens them.
 * The header holds one button for those panels (the shell decides what it does, as in the chat's
 * header); the split buttons stay, because splitting is the terminal's own.
 */
export function TerminalSessionPane({
  session,
  git = null,
  changedFiles = false,
  diffOpen = false,
  panel,
  panelsOpen = false,
  onTogglePanels,
  onOpenUrl,
  onOpenFilePath,
  extraPanel,
  splitEnabled = false,
  toasts,
}: {
  session: AgentSession;
  /** The folder's git status, when the session offers it. */
  git?: GitStatusSnapshot | null;
  /** Whether the session offers the changed-files panel at all. */
  changedFiles?: boolean;
  diffOpen?: boolean;
  /** The changed-files panel, drawn while the session offers it and `diffOpen`. */
  panel?: ReactNode;
  /** Whether a panel or the list of panels is open on the right: the panel button is pressed then. */
  panelsOpen?: boolean;
  /**
   * Opens the list of panels, or closes the panels that are open (panel-launcher.tsx). Absent where
   * the session has nothing to open, and then the header has no panel button.
   */
  onTogglePanels?: () => void;
  onOpenUrl?: (url: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  /** The browser, the file viewer or the list of panels, whichever the shell has up beside the terminal. */
  extraPanel?: ReactNode;
  splitEnabled?: boolean;
  /**
   * The app's notices, drawn over the bottom of the terminals: this pane has no composer, and a
   * panel beside it (the in-app browser) must not cover them.
   */
  toasts?: ReactNode;
}) {
  const [split, setSplit] = useState<SplitDirection>("none");
  const branch = git?.branch || session.worktree?.branch;
  const showPanel = changedFiles && diffOpen;
  const hasActions = Boolean(splitEnabled || onTogglePanels);

  return (
    <main className="workspace" data-surface="terminal">
      <header className="chat-header">
        <div className="chat-identity">
          <span className="header-avatar header-avatar--terminal">
            <SquareTerminal size={18} aria-hidden="true" />
          </span>
          <span>
            <strong>{session.title}</strong>
            <small>
              {t("CLI")}
              <span className="chat-branch" title={session.workspace}>
                {session.subtitle}
              </span>
              {branch && (
                <span className="chat-branch" title={t`${git?.workspace ?? session.workspace}의 현재 Git 브랜치`}>
                  <GitBranch size={11} />
                  {branch}
                </span>
              )}
            </small>
          </span>
        </div>
        {hasActions && (
          <div className="chat-header__actions">
            {splitEnabled && (
              <>
                <button
                  className={`icon-button ${split === "horizontal" ? "is-active" : ""}`}
                  type="button"
                  title="좌우 터미널 분할"
                  aria-label="좌우 터미널 분할"
                  aria-pressed={split === "horizontal"}
                  onClick={() => setSplit((cur) => (cur === "horizontal" ? "none" : "horizontal"))}
                >
                  <Columns2 size={16} />
                </button>
                <button
                  className={`icon-button ${split === "vertical" ? "is-active" : ""}`}
                  type="button"
                  title="상하 터미널 분할"
                  aria-label="상하 터미널 분할"
                  aria-pressed={split === "vertical"}
                  onClick={() => setSplit((cur) => (cur === "vertical" ? "none" : "vertical"))}
                >
                  <Rows2 size={16} />
                </button>
              </>
            )}
            {onTogglePanels && <PanelToggleButton open={panelsOpen} onClick={onTogglePanels} />}
          </div>
        )}
      </header>
      <div className="workspace-body">
        {/*
          One structure for every split, so choosing or closing a split never moves the first terminal
          to a different place in the tree (React would unmount it, and its shell view with it). Only
          the second pane comes and goes.
        */}
        <div className={`terminal-split-container terminal-split-container--${split}`}>
          <div className="terminal-split-pane">
            <TerminalView
              key={session.id}
              session={session.id}
              cwd={session.workspace}
              active
              hidden={false}
              onOpenUrl={onOpenUrl}
              onOpenFilePath={onOpenFilePath}
            />
          </div>
          {split !== "none" && (
            <div className="terminal-split-pane terminal-split-pane--secondary">
              <div className="terminal-split-pane__bar">
                <span>보조 터미널 · {session.workspace}</span>
                <button
                  type="button"
                  className="icon-button"
                  title="분할 닫기"
                  aria-label="분할 닫기"
                  onClick={() => setSplit("none")}
                >
                  <X size={13} />
                </button>
              </div>
              <TerminalView
                key={`${session.id}:split`}
                cwd={session.workspace}
                active
                hidden={false}
                onOpenUrl={onOpenUrl}
                onOpenFilePath={onOpenFilePath}
              />
            </div>
          )}
          {toasts}
        </div>
        {showPanel && panel}
        {extraPanel}
      </div>
    </main>
  );
}
