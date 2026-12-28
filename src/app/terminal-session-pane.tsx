import { Columns2, GitBranch, Rows2, X } from "lucide-react";
import { memo, useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import type { GitStatusSnapshot } from "../../shared/agent-contract";
import type { AgentSession } from "../backend/types";
import { t } from "../i18n";
import { AgentMark } from "./agent-mark";
import { PanelToggleButton } from "./panel-launcher";
import { sessionBranch, sessionDirectoryLabel } from "./session-directory";
import { TerminalView } from "./terminal-view";

export type SplitDirection = "none" | "horizontal" | "vertical";

const SPLIT_RATIO_KEY = "peacock.terminalSplitRatio";
const MIN_SPLIT_RATIO = 0.2;
const MAX_SPLIT_RATIO = 0.8;
const DEFAULT_SPLIT_RATIO = 0.5;

const sessionSplits = new Map<string, SplitDirection>();

export function clearRememberedSplits(): void {
  sessionSplits.clear();
}

function clampRatio(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SPLIT_RATIO;
  return Math.min(MAX_SPLIT_RATIO, Math.max(MIN_SPLIT_RATIO, value));
}

function readSplitRatio(): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_RATIO_KEY);
    if (!raw) return DEFAULT_SPLIT_RATIO;
    return clampRatio(Number(raw));
  } catch {
    return DEFAULT_SPLIT_RATIO;
  }
}

function writeSplitRatio(ratio: number): void {
  try {
    window.localStorage.setItem(SPLIT_RATIO_KEY, String(Math.round(clampRatio(ratio) * 1000) / 1000));
  } catch {
  }
}

function TerminalSessionPaneView({
  session,
  visible = true,
  git = null,
  changedFiles = false,
  diffOpen = false,
  panel,
  toasts,
  panelsOpen = false,
  onTogglePanels,
  onOpenUrl,
  onOpenFilePath,
  extraPanel,
  footer,
  splitEnabled = false,
}: {
  session: AgentSession;
  git?: GitStatusSnapshot | null;
  changedFiles?: boolean;
  diffOpen?: boolean;
  panel?: ReactNode;
  toasts?: ReactNode;
  panelsOpen?: boolean;
  onTogglePanels?: () => void;
  onOpenUrl?: (url: string) => void;
  onOpenFilePath?: (filePath: string) => void;
  extraPanel?: ReactNode;
  footer?: ReactNode;
  splitEnabled?: boolean;
  visible?: boolean;
}) {
  const [split, setSplitState] = useState<SplitDirection>(() => sessionSplits.get(session.id) ?? "none");
  const [splitRatio, setSplitRatio] = useState<number>(() => readSplitRatio());
  const [resizing, setResizing] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setSplitState(sessionSplits.get(session.id) ?? "none");
  }, [session.id]);

  const setSplit = useCallback(
    (next: SplitDirection | ((current: SplitDirection) => SplitDirection)) => {
      setSplitState((current) => {
        const resolved = typeof next === "function" ? next(current) : next;
        if (resolved === "none") sessionSplits.delete(session.id);
        else sessionSplits.set(session.id, resolved);
        return resolved;
      });
    },
    [session.id],
  );

  const startResize = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      if (split === "none") return;
      event.preventDefault();
      const container = containerRef.current;
      if (!container) return;
      setResizing(true);
      const isHorizontal = split === "horizontal";

      const onMove = (moveEvent: MouseEvent): void => {
        const rect = container.getBoundingClientRect();
        const total = isHorizontal ? rect.width : rect.height;
        if (total <= 0) return;
        const offset = isHorizontal ? moveEvent.clientX - rect.left : moveEvent.clientY - rect.top;
        const next = clampRatio(offset / total);
        setSplitRatio(next);
        writeSplitRatio(next);
      };

      const onUp = (): void => {
        setResizing(false);
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };

      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [split],
  );

  const resetSplitRatio = useCallback(() => {
    setSplitRatio(DEFAULT_SPLIT_RATIO);
    writeSplitRatio(DEFAULT_SPLIT_RATIO);
  }, []);

  const here = session.currentDirectory;
  const branch = sessionBranch(session, git?.branch);
  const showPanel = changedFiles && diffOpen;
  const hasActions = Boolean(splitEnabled || onTogglePanels);

  const primaryPaneStyle: CSSProperties | undefined =
    split !== "none" ? { flex: `0 0 calc(${(splitRatio * 100).toFixed(2)}% - 3px)` } : undefined;
  const secondaryPaneStyle: CSSProperties | undefined =
    split !== "none" ? { flex: "1 1 0%" } : undefined;

  return (
    <main className="workspace" data-surface="terminal">
      <header className="chat-header">
        <div className="chat-identity">
          <span className="header-avatar header-avatar--terminal">
            <AgentMark agentKind={session.agentKind} size={22} />
          </span>
          <span>
            <strong>{session.title}</strong>
            <small>
              {t("CLI")}
              <span className="chat-branch" title={session.workspace}>
                {session.subtitle}
              </span>
              {here && (
                <span className="chat-branch" title={t`에이전트가 작업 중인 폴더: ${here.path}`}>
                  {sessionDirectoryLabel(session.workspace, here.path)}
                </span>
              )}
              {branch && (
                <span className="chat-branch" title={t`${here?.path ?? git?.workspace ?? session.workspace}의 현재 Git 브랜치`}>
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
                  title={t("좌우 터미널 분할")}
                  aria-label={t("좌우 터미널 분할")}
                  aria-pressed={split === "horizontal"}
                  onClick={() => setSplit((cur) => (cur === "horizontal" ? "none" : "horizontal"))}
                >
                  <Columns2 size={16} />
                </button>
                <button
                  className={`icon-button ${split === "vertical" ? "is-active" : ""}`}
                  type="button"
                  title={t("상하 터미널 분할")}
                  aria-label={t("상하 터미널 분할")}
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
        <div
          ref={containerRef}
          className={`terminal-split-container terminal-split-container--${split}${resizing ? " is-resizing" : ""}`}
        >
          {toasts}
          <div className="terminal-split-pane" style={primaryPaneStyle}>
            <TerminalView
              key={session.id}
              session={session.id}
              cwd={session.workspace}
              active={visible}
              hidden={false}
              onOpenUrl={onOpenUrl}
              onOpenFilePath={onOpenFilePath}
              isSplit={split !== "none"}
              onSplitHorizontal={splitEnabled ? () => setSplit("horizontal") : undefined}
              onSplitVertical={splitEnabled ? () => setSplit("vertical") : undefined}
              onCloseSplit={splitEnabled ? () => setSplit("none") : undefined}
            />
          </div>
          {split !== "none" && (
            <div
              className={`terminal-split-resizer terminal-split-resizer--${split}`}
              role="separator"
              aria-label={t("터미널 분할 크기 조절")}
              aria-orientation={split === "horizontal" ? "vertical" : "horizontal"}
              aria-valuemin={Math.round(MIN_SPLIT_RATIO * 100)}
              aria-valuemax={Math.round(MAX_SPLIT_RATIO * 100)}
              aria-valuenow={Math.round(splitRatio * 100)}
              tabIndex={0}
              onMouseDown={startResize}
              onDoubleClick={resetSplitRatio}
              onKeyDown={(event) => {
                const step = 0.05;
                if (
                  (split === "horizontal" && event.key === "ArrowLeft") ||
                  (split === "vertical" && event.key === "ArrowUp")
                ) {
                  event.preventDefault();
                  const next = clampRatio(splitRatio - step);
                  setSplitRatio(next);
                  writeSplitRatio(next);
                } else if (
                  (split === "horizontal" && event.key === "ArrowRight") ||
                  (split === "vertical" && event.key === "ArrowDown")
                ) {
                  event.preventDefault();
                  const next = clampRatio(splitRatio + step);
                  setSplitRatio(next);
                  writeSplitRatio(next);
                } else if (event.key === "Enter" || event.key === "Home") {
                  event.preventDefault();
                  resetSplitRatio();
                }
              }}
            />
          )}
          {split !== "none" && (
            <div className="terminal-split-pane terminal-split-pane--secondary" style={secondaryPaneStyle}>
              <div className="terminal-split-pane__bar">
                <span>{t("보조 터미널")} · {session.workspace}</span>
                <button
                  type="button"
                  className="icon-button"
                  title={t("분할 닫기")}
                  aria-label={t("분할 닫기")}
                  onClick={() => setSplit("none")}
                >
                  <X size={13} />
                </button>
              </div>
              <TerminalView
                key={`${session.id}:split`}
                cwd={session.workspace}
                active={visible}
                hidden={false}
                onOpenUrl={onOpenUrl}
                onOpenFilePath={onOpenFilePath}
                isSplit
                onSplitHorizontal={splitEnabled ? () => setSplit("horizontal") : undefined}
                onSplitVertical={splitEnabled ? () => setSplit("vertical") : undefined}
                onCloseSplit={splitEnabled ? () => setSplit("none") : undefined}
              />
            </div>
          )}
        </div>
        {showPanel && panel}
        {extraPanel}
      </div>
      {footer}
    </main>
  );
}

export const TerminalSessionPane = memo(TerminalSessionPaneView);
