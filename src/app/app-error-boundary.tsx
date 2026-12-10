import { FolderOpen, RotateCw, TriangleAlert } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode, useEffect, useRef, useState } from "react";
import type { SettingsDesktopBridge } from "../../shared/agent-contract";
import { t } from "../i18n";
import { errorDetails, errorSummary } from "./render-failure";

/**
 * The window's last resort: when something above every card's own boundary throws, React unmounts
 * the whole tree and the window goes blank. This puts a screen there instead, with the three things
 * that help: load the app again (the desktop window has no reload button), copy what to report,
 * and open the folder the app keeps its data in.
 *
 * Inspired by OpenBot's layout/route-error.tsx (MIT). It reads nothing from the app's providers,
 * language included beyond the plain `t`, because whatever failed may be what they hold.
 */

interface AppErrorState {
  error: { value: unknown; componentStack?: string } | null;
}

export class AppErrorBoundary extends Component<{ children: ReactNode }, AppErrorState> {
  state: AppErrorState = { error: null };

  static getDerivedStateFromError(error: unknown): AppErrorState {
    return { error: { value: error } };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    console.error("[peacock] the window failed to render:", error, info.componentStack);
    this.setState({ error: { value: error, componentStack: info.componentStack ?? undefined } });
  }

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return <AppErrorScreen error={error.value} componentStack={error.componentStack} />;
  }
}

/** How long "복사했습니다" stays on the button. */
const COPIED_MS = 2000;

export function AppErrorScreen({
  error,
  componentStack,
  bridge = typeof window === "undefined" ? undefined : window.agentControlDesktop?.settings,
  onReload = () => window.location.reload(),
}: {
  error: unknown;
  componentStack?: string;
  /** The desktop host's settings bridge; absent in a plain browser window. */
  bridge?: SettingsDesktopBridge;
  onReload?: () => void;
}) {
  const [at] = useState(() => new Date());
  const [app, setApp] = useState<string>();
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const [folderError, setFolderError] = useState("");
  const reload = useRef<HTMLButtonElement>(null);
  const copiedTimer = useRef<number | undefined>(undefined);

  // The first thing to reach is the way out, by keyboard too.
  useEffect(() => {
    reload.current?.focus();
  }, []);

  useEffect(() => {
    if (typeof bridge?.getSystemInfo !== "function") return;
    let active = true;
    bridge.getSystemInfo().then(
      (info) => {
        if (active && info?.appVersion) setApp(`Peacock ${info.appVersion}`);
      },
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [bridge]);

  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);

  const details = errorDetails(error, {
    at,
    app,
    path: window.location.pathname,
    userAgent: navigator.userAgent,
    componentStack,
  });
  const revealFolder =
    typeof bridge?.revealDataFolder === "function" ? () => bridge.revealDataFolder() : undefined;

  async function copyDetails(): Promise<void> {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(details);
      setCopied("copied");
      window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied("idle"), COPIED_MS);
    } catch {
      setCopied("failed");
    }
  }

  return (
    <main className="app-error" aria-labelledby="app-error-title">
      <div className="app-error__panel">
        <TriangleAlert className="app-error__icon" size={28} aria-hidden="true" />
        <h1 id="app-error-title">{t("화면을 표시하지 못했습니다")}</h1>
        <p>{t("예상하지 못한 오류가 났습니다. 다시 불러오면 대부분 해결됩니다.")}</p>
        <div className="app-error__actions">
          <button ref={reload} type="button" className="button-primary" onClick={onReload}>
            <RotateCw size={13} aria-hidden="true" /> {t("다시 불러오기")}
          </button>
          <button type="button" className="button-secondary" onClick={() => void copyDetails()}>
            {copied === "copied" ? t("복사했습니다") : t("세부 정보 복사")}
          </button>
          {revealFolder ? (
            <button
              type="button"
              className="button-secondary"
              onClick={() =>
                void revealFolder().then(
                  () => setFolderError(""),
                  (cause: unknown) => setFolderError(errorSummary(cause)),
                )
              }
            >
              <FolderOpen size={13} aria-hidden="true" /> {t("데이터 폴더 열기")}
            </button>
          ) : null}
        </div>
        {copied === "failed" ? (
          <p className="app-error__problem" role="alert">
            {t("복사하지 못했습니다. 아래 내용을 직접 선택해 복사하세요.")}
          </p>
        ) : null}
        {folderError ? (
          <p className="app-error__problem" role="alert">
            {t("폴더를 열지 못했습니다: {0}", { 0: folderError })}
          </p>
        ) : null}
        <section aria-labelledby="app-error-details-title">
          <h2 id="app-error-details-title">{t("세부 정보")}</h2>
          <pre className="app-error__details" tabIndex={0}>
            {details}
          </pre>
        </section>
      </div>
    </main>
  );
}
