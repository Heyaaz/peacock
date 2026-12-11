import { RefreshCw, SquareTerminal } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { RemoteTerminalBridge, RemoteTerminalScreen } from "../../shared/remote-protocol";
import type { AgentSession } from "../backend/types";
import { locale, t } from "../i18n";
import { remoteTerminalProblem } from "./remote-terminal-problem";
import "./remote-terminal.css";

/**
 * Another computer's terminal on a phone (mobile M3): the screen as text, read when it opens, when the page
 * comes back into view and when the refresh button is pressed. The phone types nothing and never resizes the
 * terminal; a session the desktop has not opened yet says so instead of having a terminal made for it.
 */

const SCREEN_LINES = 200;

export function RemoteTerminalPane({
  session,
  bridge,
  toasts,
}: {
  session: AgentSession;
  bridge: RemoteTerminalBridge;
  toasts?: ReactNode;
}) {
  const [screen, setScreen] = useState<RemoteTerminalScreen | null>(null);
  const [problem, setProblem] = useState("");
  // the first read starts with the pane
  const [loading, setLoading] = useState(true);
  const screenRef = useRef<HTMLPreElement>(null);
  // only the newest read lands: a slow one that finishes after a newer one, or after the session changed, is dropped
  const generation = useRef(0);

  const read = useCallback(() => {
    const current = ++generation.current;
    void bridge
      .readScreen(session.id, SCREEN_LINES)
      .then((next) => {
        if (current !== generation.current) return;
        setScreen(next);
        setProblem("");
      })
      .catch((error: unknown) => {
        if (current === generation.current) setProblem(remoteTerminalProblem(error));
      })
      .finally(() => {
        if (current === generation.current) setLoading(false);
      });
  }, [bridge, session.id]);

  const refresh = useCallback(() => {
    setLoading(true);
    read();
  }, [read]);

  // one pane per session (the shell keys it by id), so a new session starts from an empty screen
  useEffect(() => {
    read();
    const onVisible = (): void => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      generation.current += 1;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [read, refresh]);

  // the newest lines are at the bottom, where a terminal's cursor is
  useLayoutEffect(() => {
    const element = screenRef.current;
    if (element) element.scrollTop = element.scrollHeight;
  }, [screen]);

  const readAt = screen ? new Date(screen.at) : null;
  return (
    <main className="workspace remote-terminal" data-surface="remote-terminal">
      <header className="chat-header">
        <div className="chat-identity">
          <span className="header-avatar header-avatar--terminal">
            <SquareTerminal size={18} aria-hidden="true" />
          </span>
          <span>
            <strong>{session.title}</strong>
            <small>
              {session.machineName ?? t("다른 컴퓨터")}
              <span className="chat-branch" title={session.workspace}>
                {session.subtitle}
              </span>
            </small>
          </span>
        </div>
        <div className="chat-header__actions">
          <button
            className="icon-button"
            type="button"
            title={t("화면 새로고침")}
            aria-label={t("화면 새로고침")}
            disabled={loading}
            onClick={refresh}
          >
            <RefreshCw size={16} aria-hidden="true" />
          </button>
        </div>
      </header>
      <div className="remote-terminal__body">
        {toasts}
        {problem && (
          <p className="remote-terminal__problem" role="alert">
            {problem}
          </p>
        )}
        {screen ? (
          <pre className="remote-terminal__screen" ref={screenRef} aria-label={t("터미널 화면")} tabIndex={0}>
            {screen.text}
          </pre>
        ) : (
          !problem && <p className="remote-terminal__empty">{t("터미널 화면을 읽는 중…")}</p>
        )}
        <footer className="remote-terminal__bar">
          <span>
            {readAt && !Number.isNaN(readAt.getTime())
              ? t`${readAt.toLocaleTimeString(locale())}에 읽은 화면입니다. 이 화면에서는 입력할 수 없습니다.`
              : t("이 화면에서는 입력할 수 없습니다.")}
          </span>
        </footer>
      </div>
    </main>
  );
}
