import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  BrowserPaneAgentControlEntry,
  BrowserPaneBounds,
  BrowserPaneCommand,
  BrowserPaneDesktopBridge,
  BrowserPaneIssuedGrant,
  BrowserPaneState,
} from "../../shared/mesh-ipc";
import type { HandoffTiming } from "../../electron/mesh/pane-cdp-handoff.js";
import { CdpError } from "../../electron/mesh/pane-cdp-policy.js";
import type { DebuggerListener, PaneDebugger } from "../../electron/mesh/pane-cdp-session.js";
import { parseNativeError } from "./native-bridge";
import { NativePaneCdpGateway, type NativePaneBinding } from "./native-browser-cdp";

const BROWSER_STATE_EVENT = "native:browser-state";
const BROWSER_CDP_EVENT = "native:browser-cdp-event";

export interface TauriBrowserOptions {
  invokeNative?: typeof invoke;
  listenNative?: (handler: (payload: unknown) => void) => Promise<UnlistenFn>;
  listenCdpEvents?: (handler: (payload: unknown) => void) => Promise<UnlistenFn>;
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
  let cdpListening: Promise<void> | undefined;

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
      instance = new NativeBridgeDebugger(id, async (method, params) => {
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
      });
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
      emitCurrentState(id);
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

  return {
    async show(id: string, url: string, bounds: BrowserPaneBounds) {
      knownPanes.add(id);
      await call<void>("native_browser_show", { id, url, bounds });
    },
    async hide(id: string) {
      await call<void>("native_browser_hide", { id });
    },
    async close(id: string) {
      try {
        await gateway.revoke(id);
      } finally {
        knownPanes.delete(id);
        paneStates.delete(id);
        debuggers.delete(id);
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
      let active = true;
      let stop: UnlistenFn | undefined;
      void listenNative((payload) => {
        if (!active) return;
        const state = parseBrowserPaneState(payload);
        if (!state) return;
        knownPanes.add(state.id);
        paneStates.set(state.id, state);
        emitCurrentState(state.id);
      })
        .then((unlisten) => {
          if (active) stop = unlisten;
          else unlisten();
        })
        .catch(() => undefined);
      return () => {
        active = false;
        stateListeners.delete(listener);
        stop?.();
        stop = undefined;
      };
    },
  };
}

class NativeBridgeDebugger implements PaneDebugger {
  readonly #send: (method: string, params?: object) => Promise<unknown>;
  readonly #listeners = new Set<DebuggerListener>();

  constructor(_id: string, send: (method: string, params?: object) => Promise<unknown>) {
    this.#send = send;
  }

  sendCommand(method: string, params?: object, _sessionId?: string): Promise<unknown> {
    return this.#send(method, params);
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
