import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type {
  BrowserPaneAgentControlEntry,
  BrowserPaneBounds,
  BrowserPaneCommand,
  BrowserPaneDesktopBridge,
  BrowserPaneIssuedGrant,
  BrowserPaneState,
} from "../../shared/mesh-ipc";
import type { HandoffTiming } from "../../core/mesh/pane-cdp-handoff.js";
import { CdpError } from "../../core/mesh/pane-cdp-policy.js";
import type { DebuggerListener, PaneDebugger } from "../../core/mesh/pane-cdp-session.js";
import { parseNativeError } from "./native-bridge";
import { NativePaneCdpGateway, type NativePaneBinding } from "./native-browser-cdp";
import { PageEventSynthesizer, type PageEvent } from "./native-browser-page-events";
import { browserHelpNotice, sendNotice, type DesktopNotice } from "./native-notifications";

const BROWSER_STATE_EVENT = "native:browser-state";
const BROWSER_CDP_EVENT = "native:browser-cdp-event";
const BROWSER_PERSON_INPUT_EVENT = "native:browser-person-input";
const NATIVE_SESSION_PREFIX = "native-session-";

export interface TauriBrowserOptions {
  invokeNative?: typeof invoke;
  listenNative?: (handler: (payload: unknown) => void) => Promise<UnlistenFn>;
  listenCdpEvents?: (handler: (payload: unknown) => void) => Promise<UnlistenFn>;
  listenPersonInput?: (handler: (payload: unknown) => void) => Promise<UnlistenFn>;
  notify?: (notice: DesktopNotice) => Promise<string | void>;
  withdraw?: (identifiers: string[]) => Promise<void>;
  windowFocused?: () => Promise<boolean>;
  timing?: Partial<HandoffTiming>;
  now?: () => number;
  newSecret?: () => string;
  newRequestId?: () => string;
  log?: (message: string) => void;
}

function defaultListen(handler: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>(BROWSER_STATE_EVENT, (event) => handler(event.payload));
}

function defaultCdpListen(handler: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>(BROWSER_CDP_EVENT, (event) => handler(event.payload));
}

function defaultPersonInputListen(handler: (payload: unknown) => void): Promise<UnlistenFn> {
  return listen<unknown>(BROWSER_PERSON_INPUT_EVENT, (event) => handler(event.payload));
}

async function defaultWindowFocused(): Promise<boolean> {
  try {
    return await getCurrentWindow().isFocused();
  } catch {
    return typeof document !== "undefined" && document.hasFocus();
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function parseBrowserPaneState(value: unknown): BrowserPaneState | undefined {
  const raw = record(value);
  if (!raw) return undefined;
  if (typeof raw.id !== "string" || raw.id.length === 0) return undefined;
  if (typeof raw.url !== "string" || typeof raw.title !== "string") return undefined;
  if (
    typeof raw.loading !== "boolean" ||
    typeof raw.canGoBack !== "boolean" ||
    typeof raw.canGoForward !== "boolean"
  ) {
    return undefined;
  }
  const state: BrowserPaneState = {
    id: raw.id,
    url: raw.url,
    title: raw.title,
    loading: raw.loading,
    canGoBack: raw.canGoBack,
    canGoForward: raw.canGoForward,
  };
  if (typeof raw.error === "string" && raw.error.length > 0) state.error = raw.error;
  const found = record(raw.found);
  if (
    found &&
    typeof found.active === "number" &&
    Number.isFinite(found.active) &&
    typeof found.total === "number" &&
    Number.isFinite(found.total)
  ) {
    state.found = { active: found.active, total: found.total };
  }
  return state;
}

export function createTauriBrowserBridge(
  options: TauriBrowserOptions = {},
): BrowserPaneDesktopBridge {
  const invokeNative = options.invokeNative ?? invoke;
  const listenNative = options.listenNative ?? defaultListen;
  const listenCdp = options.listenCdpEvents ?? defaultCdpListen;
  const paneStates = new Map<string, BrowserPaneState>();
  const knownPanes = new Set<string>();
  const debuggers = new Map<string, NativeBridgeDebugger>();
  const stateListeners = new Set<(state: BrowserPaneState) => void>();
  const notify = options.notify ?? ((notice: DesktopNotice) => sendNotice(notice));
  const withdraw =
    options.withdraw ??
    (async (identifiers: string[]): Promise<void> => {
      await call<void>("native_notify_withdraw", { identifiers });
    });
  const windowFocused = options.windowFocused ?? defaultWindowFocused;
  const listenPersonInput = options.listenPersonInput ?? defaultPersonInputListen;
  const clock = options.now ?? Date.now;
  const report = (message: string): void => (options.log ?? console.error)(message);
  const shownPanes = new Set<string>();
  const helpNotices = new Map<string, { requestId: string; identifier: string }>();
  const inputWatching = new Set<string>();
  const synthesizers = new Map<string, PageEventSynthesizer>();
  let inputChain: Promise<void> = Promise.resolve();
  let personInputListening: Promise<void> | undefined;
  let cdpListening: Promise<void> | undefined;
  let stateListening: Promise<void> | undefined;
  let stateStop: UnlistenFn | undefined;

  const call = async <T>(
    command: string,
    args: Record<string, unknown> = {},
  ): Promise<T> => {
    try {
      return await invokeNative<T>(command, args);
    } catch (error) {
      throw parseNativeError(error);
    }
  };

  const debuggerFor = (id: string): NativeBridgeDebugger => {
    let instance = debuggers.get(id);
    if (!instance) {
      instance = new NativeBridgeDebugger(
        id,
        async (method, params) => {
          const raw = await call<unknown>("native_browser_cdp_command", {
            id,
            method,
            params: params ?? {},
          });
          const response = record(raw);
          if (!response) throw new CdpError(-32000, "native browser returned an invalid response");
          if (response.ok === true) return response.value ?? {};
          const code = typeof response.code === "number" ? response.code : -32000;
          const message =
            typeof response.message === "string" ? response.message : "native browser command failed";
          throw new CdpError(code, message);
        },
        () => paneStates.get(id)?.url ?? "",
      );
      debuggers.set(id, instance);
    }
    return instance;
  };

  const bindingFor = (id: string): NativePaneBinding | undefined => {
    if (!knownPanes.has(id)) return undefined;
    return {
      debugger: debuggerFor(id),
      getURL: () => paneStates.get(id)?.url ?? "",
      getTitle: () => paneStates.get(id)?.title ?? "",
    };
  };

  const emitCurrentState = (id: string): void => {
    const base = paneStates.get(id);
    if (!base) return;
    const state: BrowserPaneState = { ...base };
    const control = gateway.grantInfo(id);
    if (control) state.agentControl = control;
    else delete state.agentControl;
    for (const listener of [...stateListeners]) listener(state);
  };

  const withdrawNotices = async (identifiers: string[]): Promise<void> => {
    if (identifiers.length === 0) return;
    try {
      await withdraw(identifiers);
    } catch (error) {
      report(
        `native browser: help notification withdraw failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const settleHelpNotice = (id: string): void => {
    const shown = helpNotices.get(id);
    if (!shown) return;
    const request = gateway.grantInfo(id)?.request;
    if (request?.state === "pending" && request.id === shown.requestId) return;
    helpNotices.delete(id);
    void withdrawNotices([shown.identifier]);
  };

  const announceHelp = async (id: string, requestId: string, reason: string): Promise<void> => {
    try {
      if (shownPanes.has(id) && (await windowFocused())) return;
      const identifier = await notify(browserHelpNotice(reason));
      if (typeof identifier !== "string" || identifier.length === 0) return;
      helpNotices.set(id, { requestId, identifier });
      settleHelpNotice(id);
    } catch (error) {
      report(
        `native browser: help notification failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  const ensurePersonInputListener = (): Promise<void> => {
    if (personInputListening) return personInputListening;
    const pending = listenPersonInput((payload) => {
      const event = record(payload);
      if (!event || typeof event.id !== "string") return;
      inputWatching.delete(event.id);
      gateway.personInput(event.id);
    }).then(() => undefined);
    personInputListening = pending;
    pending.catch(() => {
      if (personInputListening === pending) personInputListening = undefined;
    });
    return pending;
  };

  const setInputWatch = (id: string, on: boolean): void => {
    if (on === inputWatching.has(id)) return;
    if (on) inputWatching.add(id);
    else inputWatching.delete(id);
    inputChain = inputChain.then(async () => {
      try {
        if (on) await ensurePersonInputListener();
        await call<void>("native_browser_watch_input", { id, on });
      } catch (error) {
        if (on) inputWatching.delete(id);
        report(
          `native browser: person input watch failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
  };

  const gateway = new NativePaneCdpGateway({
    backend: {
      async grant(id, keyHash) {
        const port = await call<number>("native_browser_cdp_grant", { id, keyHash });
        return typeof port === "number" && Number.isFinite(port) ? port : 0;
      },
      async revoke(id) {
        await call<void>("native_browser_cdp_revoke", { id });
      },
      async write(connectionId, message) {
        await call<void>("native_browser_cdp_write", { connectionId, message });
      },
    },
    pane: bindingFor,
    onChange(id) {
      const info = gateway.grantInfo(id);
      if (!info || info.connectedClients === 0) debuggers.get(id)?.resetDomains();
      setInputWatch(id, info?.control === "help_requested");
      settleHelpNotice(id);
      emitCurrentState(id);
    },
    onHelpRequested(id, request) {
      void announceHelp(id, request.id, request.reason);
    },
    ...(options.timing ? { timing: options.timing } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.newSecret ? { newSecret: options.newSecret } : {}),
    ...(options.newRequestId ? { newRequestId: options.newRequestId } : {}),
    ...(options.log ? { log: options.log } : {}),
  });

  const ensureCdpListener = (): Promise<void> => {
    if (cdpListening) return cdpListening;
    const pending = listenCdp((payload) => {
      const event = record(payload);
      if (!event) return;
      if (typeof event.id !== "string" || typeof event.connectionId !== "number") return;
      if (event.kind === "open") {
        gateway.openConnection(event.id, event.connectionId);
      } else if (event.kind === "message") {
        gateway.receiveMessage(event.id, event.connectionId, event.message);
      } else if (event.kind === "close") {
        gateway.closeConnection(event.connectionId);
      }
    })
      .then(() => undefined)
      .catch(() => undefined);
    cdpListening = pending;
    return pending;
  };

  const handleNativeState = (payload: unknown): void => {
    const state = parseBrowserPaneState(payload);
    if (!state) return;
    knownPanes.add(state.id);
    let synthesizer = synthesizers.get(state.id);
    if (!synthesizer) {
      synthesizer = new PageEventSynthesizer(clock);
      synthesizers.set(state.id, synthesizer);
    }
    const pageEvents = synthesizer.update(state);
    paneStates.set(state.id, state);
    const target = debuggers.get(state.id);
    if (target) {
      for (const event of pageEvents) {
        target.emitPage(event);
        if (event.method === "Page.frameNavigated") {
          const frame = record(event.params.frame);
          const frameUrl = typeof frame?.url === "string" ? frame.url : state.url;
          target.emitExecutionContext(frameUrl);
        }
      }
    }
    emitCurrentState(state.id);
  };

  const ensureStateListener = (): void => {
    if (stateListening) return;
    let pending: Promise<void>;
    pending = listenNative(handleNativeState)
      .then((unlisten) => {
        if (stateListening === pending) stateStop = unlisten;
        else unlisten();
      })
      .catch(() => {
        if (stateListening === pending) stateListening = undefined;
      });
    stateListening = pending;
  };

  ensureStateListener();

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", () => {
      for (const id of [...knownPanes]) {
        void call<void>("native_browser_close", { id }).catch(() => undefined);
        void gateway.revoke(id).catch(() => undefined);
      }
      stateStop?.();
      stateStop = undefined;
      stateListening = undefined;
      knownPanes.clear();
      shownPanes.clear();
      paneStates.clear();
      helpNotices.clear();
      debuggers.clear();
      synthesizers.clear();
      inputWatching.clear();
    });
  }

  return {
    async show(id: string, url: string, bounds: BrowserPaneBounds) {
      knownPanes.add(id);
      await call<void>("native_browser_show", { id, url, bounds });
      shownPanes.add(id);
    },
    async hide(id: string) {
      shownPanes.delete(id);
      await call<void>("native_browser_hide", { id });
    },
    async close(id: string) {
      try {
        await gateway.revoke(id);
      } finally {
        knownPanes.delete(id);
        shownPanes.delete(id);
        paneStates.delete(id);
        debuggers.delete(id);
        synthesizers.delete(id);
        setInputWatch(id, false);
        await call<void>("native_browser_close", { id });
      }
    },
    async command(id: string, command: BrowserPaneCommand) {
      await call<void>("native_browser_command", { id, command });
    },
    async grant(id: string, keyHash: string, driver?: string): Promise<{ port: number }> {
      await ensureCdpListener();
      return gateway.grant(id, keyHash, driver);
    },
    async issueGrant(id: string, driver?: string): Promise<BrowserPaneIssuedGrant> {
      await ensureCdpListener();
      return gateway.issueGrant(id, driver);
    },
    async revoke(id: string) {
      await gateway.revoke(id);
    },
    async snapshot(id: string): Promise<string | null> {
      const result = await call<unknown>("native_browser_snapshot", { id });
      return typeof result === "string" ? result : null;
    },
    async takeControl(id: string) {
      gateway.takeControl(id);
    },
    async declineHelp(id: string) {
      gateway.declineHelp(id);
    },
    async handBack(id: string) {
      gateway.handBack(id);
    },
    async agentControls(): Promise<BrowserPaneAgentControlEntry[]> {
      return gateway.agentControls();
    },
    onState(listener: (state: BrowserPaneState) => void) {
      stateListeners.add(listener);
      ensureStateListener();
      return () => {
        stateListeners.delete(listener);
      };
    },
  };
}

class NativeBridgeDebugger implements PaneDebugger {
  readonly #send: (method: string, params?: object) => Promise<unknown>;
  readonly #listeners = new Set<DebuggerListener>();
  readonly #sessionId: string;
  readonly #getURL: () => string;
  #pageEnabled = false;
  #runtimeEnabled = false;
  #contextId = 1;

  constructor(
    id: string,
    send: (method: string, params?: object) => Promise<unknown>,
    getURL: () => string = () => "",
  ) {
    this.#send = send;
    this.#sessionId = `${NATIVE_SESSION_PREFIX}${id}`;
    this.#getURL = getURL;
  }

  async sendCommand(method: string, params?: object, _sessionId?: string): Promise<unknown> {
    const result = await this.#send(method, params);
    if (method === "Page.enable") this.#pageEnabled = true;
    if (method === "Page.disable") this.#pageEnabled = false;
    if (method === "Runtime.enable") {
      this.#runtimeEnabled = true;
      this.#contextId = 1;
      this.emitExecutionContext(this.#getURL());
    }
    if (method === "Runtime.disable") this.#runtimeEnabled = false;
    return result;
  }

  resetDomains(): void {
    this.#pageEnabled = false;
    this.#runtimeEnabled = false;
    this.#contextId = 1;
  }

  emitPage(event: PageEvent): void {
    if (this.#pageEnabled) this.emit(event.method, event.params, this.#sessionId);
  }

  emitExecutionContext(url: string): void {
    if (!this.#runtimeEnabled) return;
    let origin = "";
    try {
      const parsed = new URL(url);
      origin = parsed.origin === "null" ? "" : parsed.origin;
    } catch {
      origin = "";
    }
    if (this.#contextId > 1) {
      this.emit(
        "Runtime.executionContextDestroyed",
        { executionContextId: this.#contextId - 1 },
        this.#sessionId,
      );
    }
    this.emit(
      "Runtime.executionContextCreated",
      {
        context: {
          id: this.#contextId,
          origin,
          name: "",
          uniqueId: `native-context-${this.#contextId}`,
          auxData: { isDefault: true, type: "default", frameId: "main" },
        },
      },
      this.#sessionId,
    );
    this.#contextId += 1;
  }

  on(_event: "message", listener: DebuggerListener): void {
    this.#listeners.add(listener);
  }

  off(_event: "message", listener: DebuggerListener): void {
    this.#listeners.delete(listener);
  }

  emit(method: string, params: Record<string, unknown>, sessionId = ""): void {
    for (const listener of [...this.#listeners]) {
      listener(undefined, method, params, sessionId);
    }
  }
}
