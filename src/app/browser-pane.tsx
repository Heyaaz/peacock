import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, ExternalLink, Globe, RotateCw, X } from "lucide-react";
import type { BrowserPaneState } from "../../shared/mesh-ipc";

export interface BrowserPaneProps {
  paneId?: string;
  initialUrl: string;
  /** When set, `localhost` URLs are automatically tunneled to this paired remote machine via E2EE. */
  machineId?: string;
  onClose: () => void;
}

/**
 * Embedded Chromium WebContentsView browser pane positioned over its host box.
 * Uses Electron main-process WebContentsView (adapted from Doriterm) so Peacock's
 * strict renderer CSP stays completely untouched, and transparently tunnels remote
 * `localhost` URLs over the E2EE mesh when `machineId` is set.
 */
export function BrowserPane({
  paneId = "peacock-side-browser",
  initialUrl,
  machineId,
  onClose,
}: BrowserPaneProps) {
  const bridge = window.agentControlDesktop?.browserPane;
  const meshBridge = window.agentControlDesktop?.mesh;
  const hostRef = useRef<HTMLDivElement>(null);
  const [urlDraft, setUrlDraft] = useState(initialUrl);
  const [resolvedUrl, setResolvedUrl] = useState(initialUrl);
  const [remoteBadge, setRemoteBadge] = useState<string | undefined>(undefined);
  const [state, setState] = useState<BrowserPaneState>({
    id: paneId,
    url: initialUrl,
    title: initialUrl,
    loading: false,
    canGoBack: false,
    canGoForward: false,
  });

  // Resolve remote localhost URLs through E2EE loopback tunnel when machineId is present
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

  // Subscribe to main-process navigation state updates
  useEffect(() => {
    if (!bridge) return;
    return bridge.onState((next) => {
      if (next.id !== paneId) return;
      setState(next);
      if (next.url && !remoteBadge) setUrlDraft(next.url);
    });
  }, [bridge, paneId, remoteBadge]);

  // Navigate when resolvedUrl changes
  const lastNavigated = useRef(resolvedUrl);
  useEffect(() => {
    if (!bridge || resolvedUrl === lastNavigated.current) return;
    lastNavigated.current = resolvedUrl;
    void bridge.command(paneId, { kind: "navigate", url: resolvedUrl });
  }, [bridge, paneId, resolvedUrl]);

  // Sync WebContentsView bounds with the placeholder container
  useEffect(() => {
    const el = hostRef.current;
    if (!el || !bridge) return;

    const syncBounds = (): void => {
      const rect = el.getBoundingClientRect();
      if (rect.width < 10 || rect.height < 10) {
        void bridge.hide(paneId);
        return;
      }
      void bridge.show(paneId, resolvedUrl, {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      });
    };

    syncBounds();
    const observer = new ResizeObserver(syncBounds);
    observer.observe(el);
    window.addEventListener("resize", syncBounds);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", syncBounds);
      void bridge.hide(paneId);
    };
  }, [bridge, paneId, resolvedUrl]);

  const handleClose = (): void => {
    if (bridge) void bridge.close(paneId);
    onClose();
  };

  const handleNavigate = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (!bridge || !urlDraft.trim()) return;
    const raw = urlDraft.trim();
    if (machineId && meshBridge) {
      try {
        const res = await meshBridge.resolveBrowserUrl({ url: raw, machineId });
        setRemoteBadge(res.remoteLabel);
        setResolvedUrl(res.url);
        await bridge.command(paneId, { kind: "navigate", url: res.url });
        return;
      } catch {
        // fall through to direct navigation
      }
    }
    setRemoteBadge(undefined);
    await bridge.command(paneId, { kind: "navigate", url: raw });
  };

  return (
    <aside className="side-tool-pane side-tool-pane--browser" aria-label="내장 브라우저">
      <header className="side-tool-pane__head">
        <div className="browser-pane__nav">
          <button
            type="button"
            className="icon-button"
            title="뒤로"
            aria-label="뒤로"
            disabled={!state.canGoBack}
            onClick={() => void bridge?.command(paneId, { kind: "back" })}
          >
            <ArrowLeft size={15} />
          </button>
          <button
            type="button"
            className="icon-button"
            title="앞으로"
            aria-label="앞으로"
            disabled={!state.canGoForward}
            onClick={() => void bridge?.command(paneId, { kind: "forward" })}
          >
            <ArrowRight size={15} />
          </button>
          <button
            type="button"
            className="icon-button"
            title="새로고침"
            aria-label="새로고침"
            onClick={() => void bridge?.command(paneId, { kind: state.loading ? "stop" : "reload" })}
          >
            <RotateCw size={14} className={state.loading ? "is-spinning" : ""} />
          </button>
        </div>

        <form className="browser-pane__address" onSubmit={(e) => void handleNavigate(e)}>
          <Globe size={13} aria-hidden="true" />
          {remoteBadge && <span className="browser-pane__remote-badge">{remoteBadge}</span>}
          <input
            type="text"
            value={urlDraft}
            onChange={(e) => setUrlDraft(e.target.value)}
            placeholder="https:// 또는 localhost:5173"
            aria-label="브라우저 주소"
          />
        </form>

        <div className="browser-pane__actions">
          {state.url && /^https?:\/\//u.test(state.url) && (
            <button
              type="button"
              className="icon-button"
              title="외부 브라우저로 열기"
              aria-label="외부 브라우저로 열기"
              onClick={() => window.open(state.url, "_blank", "noopener,noreferrer")}
            >
              <ExternalLink size={14} />
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            title="브라우저 닫기"
            aria-label="브라우저 닫기"
            onClick={handleClose}
          >
            <X size={16} />
          </button>
        </div>
      </header>

      {state.error && <div className="browser-pane__error">{state.error}</div>}

      <div className="browser-pane__viewport" ref={hostRef}>
        {!bridge && (
          <p className="settings-empty">내장 브라우저는 데스크톱 앱에서만 사용할 수 있습니다.</p>
        )}
      </div>
    </aside>
  );
}
