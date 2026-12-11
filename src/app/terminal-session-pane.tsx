import { Columns2, FolderGit2, FolderOpen, GitBranch, Globe, Rows2, SquareTerminal, X } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { GitStatusSnapshot } from "../../shared/agent-contract";
import type { AgentSession } from "../backend/types";
import { t } from "../i18n";
import { TerminalView } from "./terminal-view";

type SplitDirection = "none" | "horizontal" | "vertical";

/**
 * A terminal session in place of a conversation: its title, folder, and terminal.
 * Supports side-by-side / top-bottom split panes, embedded browser pane,
 * read-only file viewer, and git diff panel.
 */
export function TerminalSessionPane({
  session,
  git = null,
  changedFiles = false,
  diffOpen = false,
  onToggleDiff,
  panel,
  browserOpen = false,
  onToggleBrowser,
  filesOpen = false,
  onToggleFiles,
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
  onToggleDiff?: () => void;
  panel?: ReactNode;
  browserOpen?: boolean;
  onToggleBrowser?: () => void;
  filesOpen?: boolean;
  onToggleFiles?: () => void;
  onOpenUrl?: (url: string) => void;
  onOpenFilePath?: (filePath: string) => void;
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
  const hasActions = Boolean(
    splitEnabled || (changedFiles && onToggleDiff) || onToggleBrowser || onToggleFiles,
  );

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
          {onToggleBrowser && (
            <button
              className={`icon-button ${browserOpen ? "is-active" : ""}`}
              type="button"
              title="내장 브라우저 패널"
              aria-label="내장 브라우저 패널"
              aria-pressed={browserOpen}
              onClick={onToggleBrowser}
            >
              <Globe size={17} />
            </button>
          )}
          {onToggleFiles && (
            <button
              className={`icon-button ${filesOpen ? "is-active" : ""}`}
              type="button"
              title="파일 탐색기"
              aria-label="파일 탐색기"
              aria-pressed={filesOpen}
              onClick={onToggleFiles}
            >
              <FolderOpen size={17} />
            </button>
          )}
            {changedFiles && onToggleDiff && (
              <button
                className={`icon-button ${diffOpen ? "is-active" : ""}`}
                type="button"
                title={t("변경 파일 보기")}
                aria-label={t("변경 파일 보기")}
                aria-pressed={diffOpen}
                onClick={onToggleDiff}
              >
                <FolderGit2 size={18} />
              </button>
            )}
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
