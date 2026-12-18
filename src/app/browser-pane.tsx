import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  Copy,
  ExternalLink,
  Globe,
  Hand,
  Lock,
  RotateCw,
  Search,
  ShieldOff,
  X,
} from "lucide-react";
import { addressFromTyped, isSecureAddress } from "../../shared/browser-address";
import type { BrowserPaneCommand, BrowserPaneIssuedGrant, BrowserPaneState } from "../../shared/mesh-ipc";
import { t, useLanguage } from "../i18n";
import { BrowserHandoffCard } from "./browser-handoff";
import { PanelListButton } from "./panel-launcher";
import { showsResult } from "./use-browser-handoff";

export interface BrowserPaneProps {
  paneId?: string;
  initialUrl: string;
  machineId?: string;
  onClose: () => void;
  onBack?: () => void;
  onMountedChange?: (mounted: boolean) => void;
  dismissedResult?: string;
  onDismissResult?: (requestId: string) => void;
}

/**
 * A dialog, menu or popover open over the page: native WebContentsViews draw above DOM overlays,
 * so the view steps aside while any modal overlay is mounted (adapted from Doriterm).
 */
function hasBlockingOverlay(): boolean {
  return (
    document.querySelector('[role="dialog"], [role="menu"], [role="listbox"], [data-slot="popover"]') !== null
  );
}

export const BROWSER_FIT_WIDTH = 390;
const BROWSER_FIT_MIN_ZOOM = 0.5;

export function browserFitZoom(width: number): number {
  if (width >= BROWSER_FIT_WIDTH) return 1;
  return Math.max(BROWSER_FIT_MIN_ZOOM, Math.floor((width / BROWSER_FIT_WIDTH) * 100) / 100);
}

function buildAgentConnectionSnippet(grant: BrowserPaneIssuedGrant, url: string): string {
  return [
    `# Peacock Scoped Browser Pane CDP (${url || "about:blank"})`,
    `PEACOCK_BROWSER_CDP_HOST=127.0.0.1`,
    `PEACOCK_BROWSER_CDP_PORT=${grant.port}`,
    `PEACOCK_BROWSER_CDP_SECRET=${grant.secret}`,
    ``,
    `# Protocol (NUL-delimited JSON frames over TCP 127.0.0.1:${grant.port}):`,
    `# 1. Send hello frame: {"secret":"${grant.secret}"}\\0`,
    `# 2. Call Target.getTargets -> Target.attachToTarget(flatten:true) -> Page.*/DOM.*/Input.*/Runtime.*`,
    `#`,
    `# If Peacock closes the connection, the grant was revoked (Take back, pane closed, app quit): stop.`,
    `#`,
    `# Asking the person for help (a sign-in, a captcha) - no page session needed:`,
    `# 3. {"id":10,"method":"Peacock.requestHelp","params":{"reason":"Sign in to GitHub","kind":"sign-in"}}`,
    `#    -> {"requestId":"...","state":"pending"}   kind: sign-in | captcha | verification | other`,
    `#    Asking again while a request is open returns the same requestId.`,
    `#    From this moment your sessions are detached (Target.detachedFromTarget): attach and page`,
    `#    commands fail with error -32010, and a command still running ends with -32010.`,
    `# 4. {"id":11,"method":"Peacock.helpStatus","params":{"requestId":"...","waitMs":60000}}`,
    `#    Replies when the request moves on, or after waitMs (at most 60000). Ask again, on this or a new`,
    `#    connection, until "state" is "ended": "outcome" is "handed-back", "declined" (retryAfterMs) or`,
    `#    "expired" (nobody answered within 10 minutes), each with url, title and reattach:true.`,
    `#    The person typing or clicking on the page takes it: the request turns "human_control" and`,
    `#    no longer times out.`,
    `# Event Peacock.controlChanged tells each change of control; attach again once it says "control":"agent".`,
    `# Passkeys and WebAuthn do not work in this browser, so do not ask for them.`,
  ].join("\n");
}

/**
 * Embedded Chromium WebContentsView browser pane positioned over its host box.
 * Uses Electron main-process WebContentsView (adapted from Doriterm) so Peacock's
 * strict renderer CSP stays completely untouched, transparently tunnels remote
 * `localhost` URLs over the E2EE mesh when `machineId` is set, hides cleanly behind
 * DOM modals, and supports scoped agent CDP control with one-click "Take back".
 */
export function BrowserPane({
  paneId = "peacock-side-browser",
  initialUrl,
  machineId,
  onClose,
  onBack,
  onMountedChange,
  dismissedResult,
  onDismissResult,
}: BrowserPaneProps) {
  useLanguage();
  const bridge = window.agentControlDesktop?.browserPane;
  const meshBridge = window.agentControlDesktop?.mesh;
  const hostRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const addressInputRef = useRef<HTMLInputElement>(null);
  const [address, setAddress] = useState(initialUrl);
  const [draft, setDraft] = useState<string | null>(null);
  const addressFocused = useRef(false);
  const seenUrl = useRef(initialUrl);
  const clickFocusing = useRef(false);
  const [resolvedUrl, setResolvedUrl] = useState(initialUrl);
  const [remoteBadge, setRemoteBadge] = useState<string | undefined>(undefined);
  const [issuedGrant, setIssuedGrant] = useState<BrowserPaneIssuedGrant | null>(null);
  const [copiedGrant, setCopiedGrant] = useState(false);
  const [grantError, setGrantError] = useState<string | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [state, setState] = useState<BrowserPaneState>({
    id: paneId,
    url: initialUrl,
    title: initialUrl,
    loading: false,
    canGoBack: false,
    canGoForward: false,
  });

  useEffect(() => {
    let active = true;
    const resolve = async (): Promise<void> => {
      if (!machineId || !meshBridge) {
        setResolvedUrl(initialUrl);
        setRemoteBadge(undefined);
        return;
      }
      try {
        const res = await meshBridge.resolveBrowserUrl({ url: initialUrl, machineId });
        if (!active) return;
        setResolvedUrl(res.url);
        setRemoteBadge(res.remoteLabel);
      } catch {
        if (!active) return;
        setResolvedUrl(initialUrl);
        setRemoteBadge(undefined);
      }
    };
    void resolve();
    return () => {
      active = false;
    };
  }, [initialUrl, machineId, meshBridge]);

  useEffect(() => {
    if (!bridge) return;
    return bridge.onState((next) => {
      if (next.id !== paneId) return;
      setState(next);
      if (next.url && !remoteBadge) setAddress(next.url);
      if (next.url !== seenUrl.current) {
        seenUrl.current = next.url;
        if (!addressFocused.current) setDraft(null);
      }
      if (!next.agentControl) {
        setIssuedGrant(null);
      }
    });
  }, [bridge, paneId, remoteBadge]);

  const lastNavigated = useRef(resolvedUrl);
  useEffect(() => {
    if (!bridge || resolvedUrl === lastNavigated.current) return;
    lastNavigated.current = resolvedUrl;
    void bridge.command(paneId, { kind: "navigate", url: resolvedUrl });
  }, [bridge, paneId, resolvedUrl]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el || !bridge) return;

    let appliedZoom: number | undefined;
    const syncBounds = (): void => {
      if (hasBlockingOverlay()) {
        void bridge.hide(paneId);
        return;
      }
      const rect = el.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) {
        void bridge.hide(paneId);
        return;
      }
      const zoom = browserFitZoom(rect.width);
      void bridge
        .show(paneId, resolvedUrl, {
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
        })
        .then(() => {
          if (zoom === appliedZoom) return;
          appliedZoom = zoom;
          return bridge.command(paneId, { kind: "zoom", factor: zoom });
        });
    };

    syncBounds();
    const resizeObserver = new ResizeObserver(syncBounds);
    resizeObserver.observe(el);
    const overlayObserver = new MutationObserver(syncBounds);
    overlayObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["role", "hidden", "data-slot"],
    });
    window.addEventListener("resize", syncBounds);
    return () => {
      resizeObserver.disconnect();
      overlayObserver.disconnect();
      window.removeEventListener("resize", syncBounds);
      void bridge.hide(paneId);
    };
  }, [bridge, paneId, resolvedUrl]);

  useEffect(() => {
    onMountedChange?.(true);
    return () => onMountedChange?.(false);
  }, [onMountedChange]);

  const handleClose = (): void => {
    if (bridge) void bridge.close(paneId);
    onClose();
  };

  const handleToggleAgentControl = useCallback(async (): Promise<void> => {
    if (!bridge) return;
    setGrantError(null);
    if (state.agentControl || issuedGrant) {
      await bridge.revoke(paneId);
      setIssuedGrant(null);
      setCopiedGrant(false);
      return;
    }
    try {
      const granted = await bridge.issueGrant(paneId, "Coding agent");
      setIssuedGrant(granted);
      setCopiedGrant(false);
    } catch (error) {
      setGrantError(error instanceof Error ? error.message : t("에이전트 제어 권한을 열지 못했습니다."));
    }
  }, [bridge, issuedGrant, paneId, state.agentControl]);

  const handleCopyGrant = useCallback(async (): Promise<void> => {
    if (!issuedGrant) return;
    try {
      await navigator.clipboard.writeText(buildAgentConnectionSnippet(issuedGrant, state.url));
      setCopiedGrant(true);
      window.setTimeout(() => setCopiedGrant(false), 2000);
    } catch {
      setGrantError(t("클립보드에 복사하지 못했습니다."));
    }
  }, [issuedGrant, state.url]);

  const handleToggleFind = useCallback((): void => {
    setFindOpen((prev) => {
      const next = !prev;
      if (!next && bridge) {
        void bridge.command(paneId, { kind: "find-stop" });
      }
      return next;
    });
  }, [bridge, paneId]);

  useEffect(() => {
    if (findOpen) findInputRef.current?.focus();
  }, [findOpen]);

  const handleFindSubmit = (event: React.FormEvent, forward = true): void => {
    event.preventDefault();
    if (!bridge) return;
    if (!findQuery) {
      void bridge.command(paneId, { kind: "find-stop" });
      return;
    }
    void bridge.command(paneId, { kind: "find", text: findQuery, forward, next: true });
  };

  const runPaneCommand = (command: BrowserPaneCommand): void => {
    setDraft(null);
    void bridge?.command(paneId, command);
  };

  const handleNavigate = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const raw = addressFromTyped(draft ?? address);
    if (!bridge || raw === null) return;
    setDraft(null);
    setAddress(raw);
    const go = async (): Promise<void> => {
      if (machineId && meshBridge) {
        try {
          const res = await meshBridge.resolveBrowserUrl({ url: raw, machineId });
          setRemoteBadge(res.remoteLabel);
          setResolvedUrl(res.url);
          await bridge.command(paneId, { kind: "navigate", url: res.url });
          return;
        } catch {
        }
      }
      setRemoteBadge(undefined);
      await bridge.command(paneId, { kind: "navigate", url: raw });
    };
    await go();
    addressInputRef.current?.blur();
    void bridge.command(paneId, { kind: "focus", on: "page" });
  };

  const activeControl = state.agentControl ?? issuedGrant ?? undefined;
  const control = activeControl?.control ?? "agent";
  const helpRequest = activeControl?.request;

  const handoffStep = useCallback(
    async (step: (id: string) => Promise<void>): Promise<boolean> => {
      if (!bridge) return false;
      setGrantError(null);
      try {
        await step(paneId);
        return true;
      } catch (error) {
        setGrantError(error instanceof Error ? error.message : t("브라우저 제어를 바꾸지 못했습니다."));
        return false;
      }
    },
    [bridge, paneId],
  );
  const handleTakeControl = useCallback(async (): Promise<void> => {
    if (!bridge) return;
    if (await handoffStep((id) => bridge.takeControl(id))) void bridge.command(paneId, { kind: "focus", on: "page" });
  }, [bridge, handoffStep, paneId]);
  const handleDeclineHelp = useCallback(() => {
    if (bridge) void handoffStep((id) => bridge.declineHelp(id));
  }, [bridge, handoffStep]);
  const handleHandBack = useCallback(() => {
    if (bridge) void handoffStep((id) => bridge.handBack(id));
  }, [bridge, handoffStep]);

  const [ownDismissed, setOwnDismissed] = useState<string | undefined>(undefined);
  const dismissed = onDismissResult ? dismissedResult : ownDismissed;
  const showResult = showsResult(control, helpRequest, dismissed);
  const dismissResult = useCallback(() => {
    const id = helpRequest?.id;
    if (id === undefined) return;
    if (onDismissResult) onDismissResult(id);
    else setOwnDismissed(id);
  }, [helpRequest?.id, onDismissResult]);

  return (
    <aside
      className={`side-tool-pane side-tool-pane--browser${
        control === "human_control" ? " is-human-driven" : activeControl ? " is-agent-driven" : ""
      }`}
      aria-label={t("내장 브라우저")}
    >
      <header className="side-tool-pane__head">
        <div className="browser-pane__nav">
          <button
            type="button"
            className="icon-button"
            title={t("뒤로")}
            aria-label={t("뒤로")}
            disabled={!state.canGoBack}
            onClick={() => runPaneCommand({ kind: "back" })}
          >
            <ArrowLeft size={15} />
          </button>
          <button
            type="button"
            className="icon-button"
            title={t("앞으로")}
            aria-label={t("앞으로")}
            disabled={!state.canGoForward}
            onClick={() => runPaneCommand({ kind: "forward" })}
          >
            <ArrowRight size={15} />
          </button>
          <button
            type="button"
            className="icon-button"
            title={t("새로고침")}
            aria-label={t("새로고침")}
            onClick={(e) =>
              runPaneCommand({
                kind: state.loading ? "stop" : e.shiftKey ? "hard-reload" : "reload",
              })
            }
          >
            <RotateCw size={14} className={state.loading ? "is-spinning" : ""} />
          </button>
        </div>

        <form className="browser-pane__address" onSubmit={(e) => void handleNavigate(e)}>
          {isSecureAddress(address) ? (
            <Lock size={13} role="img" aria-label={t("https 보안 연결")} />
          ) : (
            <Globe size={13} aria-hidden="true" />
          )}
          {remoteBadge && <span className="browser-pane__remote-badge">{remoteBadge}</span>}
          <input
            ref={addressInputRef}
            type="text"
            value={draft ?? address}
            onChange={(e) => setDraft(e.target.value)}
            onMouseDown={(e) => {
              clickFocusing.current = document.activeElement !== e.currentTarget;
            }}
            onFocus={(e) => {
              addressFocused.current = true;
              e.target.select();
            }}
            onBlur={() => {
              addressFocused.current = false;
            }}
            onMouseUp={(e) => {
              if (clickFocusing.current) e.preventDefault();
              clickFocusing.current = false;
            }}
            onKeyDown={(e) => {
              if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
              e.preventDefault();
              setDraft(null);
            }}
            placeholder={t("검색하거나 주소 입력")}
            aria-label={t("브라우저 주소")}
            spellCheck={false}
          />
        </form>

        <div className="browser-pane__actions">
          {bridge && (
            <button
              type="button"
              className={`icon-button${activeControl ? " is-active" : ""}`}
              title={
                activeControl
                  ? t("에이전트 제어 권한 회수 (Take back)")
                  : t("에이전트 브라우저 제어 허용 (Scoped CDP)")
              }
              aria-label={
                activeControl
                  ? t("에이전트 제어 권한 회수")
                  : t("에이전트 브라우저 제어 허용")
              }
              aria-pressed={Boolean(activeControl)}
              onClick={() => void handleToggleAgentControl()}
            >
              <Bot size={14} />
            </button>
          )}
          {bridge && (
            <button
              type="button"
              className={`icon-button${findOpen ? " is-active" : ""}`}
              title={t("페이지 내 찾기")}
              aria-label={t("페이지 내 찾기")}
              aria-pressed={findOpen}
              onClick={handleToggleFind}
            >
              <Search size={14} />
            </button>
          )}
          {state.url && /^https?:\/\//u.test(state.url) && (
            <button
              type="button"
              className="icon-button"
              title={t("외부 브라우저로 열기")}
              aria-label={t("외부 브라우저로 열기")}
              onClick={() => window.open(state.url, "_blank", "noopener,noreferrer")}
            >
              <ExternalLink size={14} />
            </button>
          )}
          {onBack && <PanelListButton onClick={onBack} />}
          <button
            type="button"
            className="icon-button"
            title={t("브라우저 닫기")}
            aria-label={t("브라우저 닫기")}
            onClick={handleClose}
          >
            <X size={16} />
          </button>
        </div>
      </header>

      {activeControl && (
        <div className="browser-pane__agent-bar" role="status">
          <div className="browser-pane__agent-info">
            <Bot size={13} aria-hidden="true" />
            <span>
              <strong>{t("에이전트 제어 허용됨")}</strong> · <code>127.0.0.1:{activeControl.port}</code>
              {activeControl.connectedClients > 0
                ? ` (${t`${activeControl.connectedClients} 연결됨`})`
                : ""}
            </span>
          </div>
          <div className="browser-pane__agent-actions">
            {control === "agent" && (
              <button
                type="button"
                className="browser-pane__agent-btn"
                onClick={() => void handleTakeControl()}
                title={t("에이전트의 연결을 끊고 이 페이지를 직접 다룹니다. 돌려주면 에이전트가 다시 붙습니다.")}
              >
                <Hand size={12} />
                <span>{t("제어하기")}</span>
              </button>
            )}
            {issuedGrant && (
              <button
                type="button"
                className="browser-pane__agent-btn"
                onClick={() => void handleCopyGrant()}
                title={t("에이전트용 CDP 포트 및 시크릿 복사")}
              >
                {copiedGrant ? <Check size={12} /> : <Copy size={12} />}
                <span>{copiedGrant ? t("복사됨") : t("CDP 정보 복사")}</span>
              </button>
            )}
            <button
              type="button"
              className="browser-pane__agent-btn browser-pane__agent-btn--revoke"
              onClick={() => void handleToggleAgentControl()}
              title={t("모든 에이전트 연결을 즉시 끊고 디버거를 분리합니다")}
            >
              <ShieldOff size={12} />
              <span>{t("권한 회수")}</span>
            </button>
          </div>
        </div>
      )}
      {activeControl && (
        <BrowserHandoffCard
          control={control}
          request={helpRequest}
          showResult={showResult}
          onTake={() => void handleTakeControl()}
          onDecline={handleDeclineHelp}
          onHandBack={handleHandBack}
          onDismissResult={dismissResult}
        />
      )}

      {findOpen && (
        <form className="browser-pane__find-bar" onSubmit={(e) => handleFindSubmit(e, true)}>
          <input
            ref={findInputRef}
            type="text"
            value={findQuery}
            onChange={(e) => {
              const next = e.target.value;
              setFindQuery(next);
              if (bridge) {
                void bridge.command(
                  paneId,
                  next ? { kind: "find", text: next, forward: true, next: false } : { kind: "find-stop" },
                );
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                handleToggleFind();
              } else if (e.key === "Enter" && e.shiftKey) {
                handleFindSubmit(e, false);
              }
            }}
            placeholder={t("페이지에서 찾기…")}
            aria-label={t("페이지에서 찾기")}
          />
          {state.found && findQuery && (
            <span className="browser-pane__find-count">
              {state.found.active}/{state.found.total}
            </span>
          )}
          <button
            type="button"
            className="icon-button"
            title={t("닫기")}
            aria-label={t("찾기 닫기")}
            onClick={handleToggleFind}
          >
            <X size={13} />
          </button>
        </form>
      )}

      {(state.error || grantError) && (
        <div className="browser-pane__error">{grantError ?? state.error}</div>
      )}

      <div className="browser-pane__viewport" ref={hostRef}>
        {!bridge && (
          <p className="settings-empty">{t("내장 브라우저는 데스크톱 앱에서만 사용할 수 있습니다.")}</p>
        )}
      </div>
    </aside>
  );
}
