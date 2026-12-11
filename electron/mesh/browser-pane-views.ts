import { session, WebContentsView, type BrowserWindow, type WebContents } from "electron";
import type {
  BrowserPaneAgentControl,
  BrowserPaneBounds,
  BrowserPaneCommand,
  BrowserPaneFoundState,
  BrowserPaneState,
} from "../../shared/mesh-ipc.js";
import { addressFromTyped } from "../../shared/browser-address.js";
import type { PaneContents } from "./pane-cdp.js";
import { isPersonInput } from "./pane-cdp-handoff.js";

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
 * Where the text typed in the address bar goes: the address it names, or a search for it (#274),
 * and null when that is not something the pane may load.
 *
 * `normalizeBrowsableUrl` is not this. It is the guard for what a page navigates to or opens on its
 * own, where text that is not an address has to be refused, not searched.
 */
export function browsableAddressFromTyped(typed: string): string | null {
  const address = addressFromTyped(typed);
  return address === null ? null : normalizeBrowsableUrl(address);
}

export interface BrowserPaneViewsOptions {
  /** Called whenever a pane view is destroyed so active agent grants end with it. */
  onClosed?: (id: string) => void;
  /** Returns active agent CDP grant metadata for pane `id`, if any. */
  getAgentControl?: (id: string) => BrowserPaneAgentControl | undefined;
  /** A person's key, click, wheel or touch reached pane `id` (#242): the gateway decides what it means. */
  onPersonInput?: (id: string) => void;
}

/**
 * Manages embedded Chromium WebContentsViews positioned over renderer placeholder boxes.
 * Adapted from Doriterm's browser-views design (AGPL-3.0) so renderer CSP stays strict,
 * supporting scoped agent CDP grants, page snapshots, persistent per-pane zoom, and in-page find.
 */
export class BrowserPaneViews {
  private readonly views = new Map<string, WebContentsView>();
  private readonly zoom = new Map<string, number>();
  private readonly found = new Map<string, BrowserPaneFoundState>();
  private locked = false;

  constructor(
    private readonly getWindow: () => BrowserWindow | undefined,
    private readonly onState: (state: BrowserPaneState) => void,
    private readonly options: BrowserPaneViewsOptions = {},
  ) {}

  /** Returns pane `id`'s isolated `WebContents` for the scoped CDP gateway; never the app window. */
  contents(id: string): PaneContents | undefined {
    const contents = this.views.get(id)?.webContents;
    if (!contents || contents.isDestroyed()) return undefined;
    return contents as unknown as PaneContents;
  }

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
      const target = browsableAddressFromTyped(url);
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

  /** Captures pane `id`'s currently visible page as a PNG data URL, or null if not mounted. */
  async snapshot(id: string): Promise<string | null> {
    const view = this.views.get(id);
    const window = this.getWindow();
    if (!view || !window || window.isDestroyed()) return null;
    if (!window.contentView.children.includes(view) || view.webContents.isDestroyed()) return null;
    const image = await view.webContents.capturePage();
    return image.isEmpty() ? null : image.toDataURL();
  }

  /**
   * Whether pane `id`'s page is on screen: its window is visible and the view is in it, not closed,
   * never opened, or stepped aside for a dialog.
   */
  isShowing(id: string): boolean {
    const view = this.views.get(id);
    const window = this.getWindow();
    if (!view || !window || window.isDestroyed()) return false;
    return window.isVisible() && !window.isMinimized() && window.contentView.children.includes(view);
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
    this.options.onClosed?.(id);
    this.views.delete(id);
    this.zoom.delete(id);
    this.found.delete(id);
    if (!view.webContents.isDestroyed()) {
      view.webContents.close();
    }
  }

  command(id: string, cmd: BrowserPaneCommand): void {
    if (cmd.kind === "zoom") {
      this.zoom.set(id, Math.min(3, Math.max(0.25, cmd.factor)));
    }
    const view = this.views.get(id);
    if (!view || view.webContents.isDestroyed()) return;
    const contents = view.webContents;
    const history = contents.navigationHistory;
    if (cmd.kind === "navigate") {
      const target = browsableAddressFromTyped(cmd.url);
      if (target) void contents.loadURL(target).catch(() => undefined);
    } else if (cmd.kind === "back" && history.canGoBack()) {
      history.goBack();
    } else if (cmd.kind === "forward" && history.canGoForward()) {
      history.goForward();
    } else if (cmd.kind === "reload") {
      contents.reload();
    } else if (cmd.kind === "hard-reload") {
      contents.reloadIgnoringCache();
    } else if (cmd.kind === "stop") {
      contents.stop();
    } else if (cmd.kind === "zoom") {
      contents.setZoomFactor(this.zoom.get(id) ?? 1);
    } else if (cmd.kind === "find" && cmd.text !== "") {
      contents.findInPage(cmd.text, { forward: cmd.forward ?? true, findNext: cmd.next === true });
      return;
    } else if (cmd.kind === "find" || cmd.kind === "find-stop") {
      this.found.delete(id);
      contents.stopFindInPage("keepSelection");
    } else if (cmd.kind === "focus" && cmd.on === "page") {
      contents.focus();
      return;
    } else if (cmd.kind === "focus") {
      this.getWindow()?.webContents.focus();
      return;
    }
    this.report(id);
  }

  /** Re-emits pane `id`'s state (e.g. when its agent CDP grant or connected client count changes). */
  notifyState(id: string): void {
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
        webviewTag: false,
        safeDialogs: true,
      },
    });
    this.views.set(id, view);
    const contents = view.webContents;
    this.harden(contents);

    // What the person does on the page: keys before the page sees them, and the mouse, wheel and touch
    // as they are sent to it.
    const input = (type: string): void => {
      if (isPersonInput(type)) this.options.onPersonInput?.(id);
    };
    contents.on("before-input-event", (_event, key) => input(key.type));
    contents.on("input-event", (_event, event) => input(event.type));

    const emit = (error?: string): void => this.report(id, error);
    const applyZoom = (): void => contents.setZoomFactor(this.zoom.get(id) ?? 1);
    contents.on("did-navigate", applyZoom);
    applyZoom();
    contents.on("did-start-loading", () => emit());
    contents.on("did-stop-loading", () => emit());
    contents.on("did-navigate", () => emit());
    contents.on("did-navigate-in-page", () => emit());
    contents.on("page-title-updated", () => emit());
    contents.on("found-in-page", (_event, result) => {
      this.found.set(id, { active: result.activeMatchOrdinal, total: result.matches });
      this.report(id);
    });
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
    const agentControl = this.options.getAgentControl?.(id);
    const found = this.found.get(id);
    this.onState({
      id,
      url: contents.getURL(),
      title: contents.getTitle() || contents.getURL(),
      loading: contents.isLoading(),
      canGoBack: history.canGoBack(),
      canGoForward: history.canGoForward(),
      ...(error ? { error } : {}),
      ...(agentControl ? { agentControl } : {}),
      ...(found ? { found } : {}),
    });
  }
}
