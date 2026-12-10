import { session, WebContentsView, type BrowserWindow, type WebContents } from "electron";
import type {
  BrowserPaneBounds,
  BrowserPaneCommand,
  BrowserPaneState,
} from "../../shared/mesh-ipc.js";

/**
 * Isolated in-memory session for Peacock's embedded browser panes.
 * Keeps app cookies, storage, preload, and CSP completely separated from web content.
 */
const PARTITION = "peacock-browser-pane";

export function normalizeBrowsableUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u.test(trimmed)
    ? trimmed
    : /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/u.test(trimmed)
      ? `http://${trimmed}`
      : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Manages embedded Chromium WebContentsViews positioned over renderer placeholder boxes.
 * Adapted from Doriterm's browser-views design (AGPL-3.0) so renderer CSP stays strict.
 */
export class BrowserPaneViews {
  private readonly views = new Map<string, WebContentsView>();
  private locked = false;

  constructor(
    private readonly getWindow: () => BrowserWindow | undefined,
    private readonly onState: (state: BrowserPaneState) => void,
  ) {}

  show(id: string, url: string, bounds: BrowserPaneBounds): void {
    const window = this.getWindow();
    if (!window || window.isDestroyed()) return;

    let view = this.views.get(id);
    if (!view) {
      if (!this.locked) {
        this.lockSession();
        this.locked = true;
      }
      view = this.createView(id);
      const target = normalizeBrowsableUrl(url);
      if (target) void view.webContents.loadURL(target).catch(() => undefined);
    } else {
      this.report(id);
    }

    if (!window.contentView.children.includes(view)) {
      window.contentView.addChildView(view);
    }
    view.setBounds({
      x: Math.max(0, Math.round(bounds.x)),
      y: Math.max(0, Math.round(bounds.y)),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    });
  }

  hide(id: string): void {
    const view = this.views.get(id);
    const window = this.getWindow();
    if (view && window && !window.isDestroyed()) {
      window.contentView.removeChildView(view);
    }
  }

  close(id: string): void {
    const view = this.views.get(id);
    if (!view) return;
    this.hide(id);
    this.views.delete(id);
    if (!view.webContents.isDestroyed()) {
      view.webContents.close();
    }
  }

  command(id: string, cmd: BrowserPaneCommand): void {
    const view = this.views.get(id);
    if (!view || view.webContents.isDestroyed()) return;
    const contents = view.webContents;
    const history = contents.navigationHistory;
    if (cmd.kind === "navigate") {
      const target = normalizeBrowsableUrl(cmd.url);
      if (target) void contents.loadURL(target).catch(() => undefined);
    } else if (cmd.kind === "back" && history.canGoBack()) {
      history.goBack();
    } else if (cmd.kind === "forward" && history.canGoForward()) {
      history.goForward();
    } else if (cmd.kind === "reload") {
      contents.reload();
    } else if (cmd.kind === "stop") {
      contents.stop();
    } else if (cmd.kind === "zoom") {
      contents.setZoomFactor(Math.min(3, Math.max(0.25, cmd.factor)));
    }
    this.report(id);
  }

  dispose(): void {
    for (const id of [...this.views.keys()]) {
      this.close(id);
    }
  }

  private lockSession(): void {
    const browsing = session.fromPartition(PARTITION);
    browsing.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    browsing.setPermissionCheckHandler(() => false);
    browsing.setDevicePermissionHandler(() => false);
  }

  private createView(id: string): WebContentsView {
    const view = new WebContentsView({
      webPreferences: {
        partition: PARTITION,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.views.set(id, view);
    const contents = view.webContents;
    this.harden(contents);

    const emit = (error?: string): void => this.report(id, error);
    contents.on("did-start-loading", () => emit());
    contents.on("did-stop-loading", () => emit());
    contents.on("did-navigate", () => emit());
    contents.on("did-navigate-in-page", () => emit());
    contents.on("page-title-updated", () => emit());
    contents.on("did-fail-load", (_event, code, desc, _url, isMainFrame) => {
      if (isMainFrame && code !== -3) emit(desc || `Load failed (${code})`);
    });
    return view;
  }

  private harden(contents: WebContents): void {
    const guard = (event: { preventDefault(): void }, url: string): void => {
      if (normalizeBrowsableUrl(url) === null) event.preventDefault();
    };
    contents.on("will-navigate", guard);
    contents.on("will-redirect", guard);
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.setWindowOpenHandler(({ url }) => {
      const target = normalizeBrowsableUrl(url);
      if (target) void contents.loadURL(target).catch(() => undefined);
      return { action: "deny" };
    });
  }

  private report(id: string, error?: string): void {
    const view = this.views.get(id);
    if (!view || view.webContents.isDestroyed()) return;
    const contents = view.webContents;
    const history = contents.navigationHistory;
    this.onState({
      id,
      url: contents.getURL(),
      title: contents.getTitle() || contents.getURL(),
      loading: contents.isLoading(),
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
      ...(error ? { error } : {}),
    });
  }
}
