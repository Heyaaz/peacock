import { RefreshCw, SquareTerminal } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { RemoteTerminalBridge, RemoteTerminalScreen } from "../../shared/remote-protocol";
import type { AgentSession } from "../backend/types";
import { locale, t } from "../i18n";
import { remoteTerminalViewBridge } from "./remote-terminal-bridge";
import { remoteTerminalEndMessage, remoteTerminalProblem } from "./remote-terminal-problem";
import { TerminalView } from "./terminal-view";
import "./remote-terminal.css";

/**
 * Another computer's terminal on a phone. A host that streams it (mobile M4) gives a live view the phone types
 * into, at the size the terminal's computer keeps; one that only reads screens (M3) gives the screen as text,
 * read when it opens, when the page comes back into view and when the refresh button is pressed. Neither makes
 * a terminal: a session the desktop has not opened yet says so instead.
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
  return bridge.open ? (
    <RemoteTerminalLive session={session} open={bridge.open} toasts={toasts} />
  ) : (
    <RemoteTerminalText session={session} bridge={bridge} toasts={toasts} />
  );
}

function RemoteTerminalHeader({ session, children }: { session: AgentSession; children?: ReactNode }) {
  return (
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
      {children && <div className="chat-header__actions">{children}</div>}
    </header>
  );
}

/** The live view (mobile M4): the desktop's xterm view, drawn from the host's stream and typing back into it. */
function RemoteTerminalLive({
  session,
  open,
  toasts,
}: {
  session: AgentSession;
  open: NonNullable<RemoteTerminalBridge["open"]>;
  toasts?: ReactNode;
}) {
  // why the last view closed, when the view's own "disconnected" does not say enough
  const [ended, setEnded] = useState("");
  // an input got no answer; it stays until the view attaches again, so it is not missed
  const [uncertain, setUncertain] = useState(false);
  const viewBridge = useMemo(
    () =>
      remoteTerminalViewBridge(open, session.id, session.workspace, {
        onReady: () => {
          setEnded("");
          setUncertain(false);
        },
        onUncertain: () => setUncertain(true),
        onEnd: (end) => {
          if (end.kind === "closed" && end.reason !== "exited") setEnded(remoteTerminalEndMessage(end));
        },
      }),
    [open, session.id, session.workspace],
  );
  return (
    <main className="workspace remote-terminal remote-terminal--live" data-surface="remote-terminal">
      <RemoteTerminalHeader session={session} />
      <div className="remote-terminal__body">
        {ended && (
          <p className="remote-terminal__problem" role="alert">
            {ended}
          </p>
        )}
        {uncertain && (
          <p className="remote-terminal__problem" role="alert">
            {t("보낸 입력 하나가 전달됐는지 확인하지 못했습니다. 실행됐는지 화면에서 확인한 뒤 다시 입력하세요.")}
          </p>
        )}
        <TerminalView cwd={session.workspace} active hidden={false} bridge={viewBridge} toasts={toasts} />
        <footer className="remote-terminal__bar">
          <span>
            {t("입력 전송이 실패하면 실행됐는지 확정할 수 없습니다. 이미 본 화면은 권한을 거둬도 이 기기에서 지워지지 않습니다.")}
          </span>
        </footer>
      </div>
    </main>
  );
}

/** The text view (mobile M3), for a host that does not stream terminals. */
function RemoteTerminalText({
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
      <RemoteTerminalHeader session={session}>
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
      </RemoteTerminalHeader>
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
