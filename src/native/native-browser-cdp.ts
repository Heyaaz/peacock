import type {
  BrowserHelpRequestView,
  BrowserPaneAgentControl,
  BrowserPaneAgentControlEntry,
  BrowserPaneIssuedGrant,
} from "../../shared/mesh-ipc";
import {
  DEFAULT_HANDOFF_TIMING,
  INITIAL_HANDOFF,
  cleanReason,
  cleanTitle,
  controlEvent,
  decline,
  expire,
  expiryDelay,
  handBack,
  helpKindOf,
  helpReply,
  holds,
  movedOn,
  personInput,
  phaseOf,
  requestHelp,
  requestView,
  takeControl,
  waitOf,
  type Handoff,
  type HandoffTiming,
  type PageInfo,
} from "../../electron/mesh/pane-cdp-handoff.js";
import { CdpError, notFound } from "../../electron/mesh/pane-cdp-policy.js";
import {
  PaneCdpSession,
  type PaneCdpControl,
  type PaneDebugger,
} from "../../electron/mesh/pane-cdp-session.js";

export interface NativeCdpBackend {
  grant(id: string, keyHash: string): Promise<number>;
  revoke(id: string): Promise<void>;
  write(connectionId: number, message: Record<string, unknown>): Promise<void>;
}

export interface NativePaneBinding {
  debugger: PaneDebugger;
  getURL(): string;
  getTitle(): string;
}

export interface NativePaneCdpOptions {
  backend: NativeCdpBackend;
  pane(id: string): NativePaneBinding | undefined;
  onChange?(id: string): void;
  onHelpRequested?(id: string, request: BrowserHelpRequestView): void;
  timing?: Partial<HandoffTiming>;
  now?: () => number;
  log?: (message: string) => void;
  newSecret?: () => string;
  newRequestId?: () => string;
}

interface Grant {
  keyHash: string;
  driver: string;
  port: number;
  grantedAt: string;
  clients: Map<number, PaneCdpSession>;
  waiters: Set<(ended: boolean) => void>;
  handoff: Handoff;
  expiry: ReturnType<typeof setTimeout> | undefined;
}

interface Connection {
  id: string;
  session: PaneCdpSession;
}

function randomSecret(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function randomId(): string {
  if (typeof globalThis.crypto.randomUUID === "function") return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function cdpKeyOf(secret: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(secret),
  );
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class NativePaneCdpGateway {
  readonly #backend: NativeCdpBackend;
  readonly #pane: (id: string) => NativePaneBinding | undefined;
  readonly #onChange: (id: string) => void;
  readonly #onHelpRequested: ((id: string, request: BrowserHelpRequestView) => void) | undefined;
  readonly #timing: HandoffTiming;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #newSecret: () => string;
  readonly #newRequestId: () => string;
  readonly #grants = new Map<string, Grant>();
  readonly #connections = new Map<number, Connection>();
  readonly #pending = new Map<number, { id: string; messages: unknown[] }>();

  constructor(options: NativePaneCdpOptions) {
    this.#backend = options.backend;
    this.#pane = options.pane;
    this.#onChange = options.onChange ?? (() => undefined);
    this.#onHelpRequested = options.onHelpRequested;
    this.#timing = { ...DEFAULT_HANDOFF_TIMING, ...options.timing };
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((message) => console.error(message));
    this.#newSecret = options.newSecret ?? randomSecret;
    this.#newRequestId = options.newRequestId ?? randomId;
  }

  granted(id: string): boolean {
    return this.#grants.has(id);
  }

  grantInfo(id: string): BrowserPaneAgentControl | undefined {
    const grant = this.#grants.get(id);
    if (!grant) return undefined;
    return {
      active: true,
      driver: grant.driver,
      port: grant.port,
      grantedAt: grant.grantedAt,
      connectedClients: grant.clients.size,
      control: grant.handoff.control,
      ...(grant.handoff.request ? { request: requestView(grant.handoff) } : {}),
    };
  }

  agentControls(): BrowserPaneAgentControlEntry[] {
    return [...this.#grants.keys()].flatMap((id) => {
      const agentControl = this.grantInfo(id);
      return agentControl ? [{ id, agentControl }] : [];
    });
  }

  async grant(
    id: string,
    keyHash: string,
    driver = "Coding agent",
  ): Promise<{ port: number }> {
    const normalized = keyHash.toLowerCase();
    if (!/^[0-9a-f]{64}$/u.test(normalized)) throw new Error("a grant key is a SHA-256 in hex");
    if (!this.#pane(id)) throw new Error("no browser pane with that id");
    const port = await this.#backend.grant(id, normalized);
    if (!this.#pane(id)) {
      await this.#backend.revoke(id).catch(() => undefined);
      throw new Error("no browser pane with that id");
    }
    this.#end(id, false);
    this.#grants.set(id, {
      keyHash: normalized,
      driver: driver.trim() || "Coding agent",
      port,
      grantedAt: new Date().toISOString(),
      clients: new Map(),
      waiters: new Set(),
      handoff: INITIAL_HANDOFF,
      expiry: undefined,
    });
    this.#onChange(id);
    return { port };
  }

  async issueGrant(id: string, driver = "Coding agent"): Promise<BrowserPaneIssuedGrant> {
    const secret = this.#newSecret();
    const keyHash = await cdpKeyOf(secret);
    const { port } = await this.grant(id, keyHash, driver);
    const info = this.grantInfo(id);
    if (!info) throw new Error("grant ended before it became active");
    return { ...info, port, secret, keyHash };
  }

  async revoke(id: string): Promise<void> {
    const existed = this.#end(id, false);
    if (existed) await this.#backend.revoke(id);
    if (existed) this.#onChange(id);
  }

  #end(id: string, notify: boolean): boolean {
    const grant = this.#grants.get(id);
    if (!grant) return false;
    this.#grants.delete(id);
    clearTimeout(grant.expiry);
    for (const release of [...grant.waiters]) release(true);
    for (const [connectionId, session] of grant.clients) {
      this.#connections.delete(connectionId);
      void session.close().catch(() => undefined);
    }
    grant.clients.clear();
    if (notify) this.#onChange(id);
    return true;
  }

  takeControl(id: string): boolean {
    return this.#transition(id, (handoff, page, now) => takeControl(handoff, page, now));
  }

  personInput(id: string): boolean {
    if (this.#grants.get(id)?.handoff.control !== "help_requested") return false;
    return this.#transition(id, (handoff, page, now) => personInput(handoff, page, now));
  }

  declineHelp(id: string): boolean {
    return this.#transition(id, (handoff, page, now) => decline(handoff, page, now, this.#timing));
  }

  handBack(id: string): boolean {
    return this.#transition(id, (handoff, page, now) => handBack(handoff, page, now));
  }

  #transition(
    id: string,
    step: (handoff: Handoff, page: PageInfo, now: number) => Handoff,
  ): boolean {
    const grant = this.#grants.get(id);
    if (!grant) return false;
    const before = grant.handoff;
    this.#apply(id, grant, step(before, this.#livePage(id), this.#now()));
    return grant.handoff !== before;
  }

  #livePage(id: string): PageInfo {
    const pane = this.#pane(id);
    return pane ? { url: pane.getURL(), title: pane.getTitle() } : { url: "", title: "" };
  }

  #schedule(id: string, grant: Grant): void {
    clearTimeout(grant.expiry);
    grant.expiry = undefined;
    const delay = expiryDelay(grant.handoff, this.#now(), this.#timing);
    if (delay === undefined) return;
    grant.expiry = setTimeout(() => {
      grant.expiry = undefined;
      if (this.#grants.get(id) !== grant) return;
      const next = expire(grant.handoff, this.#livePage(id), this.#now(), this.#timing);
      if (next === grant.handoff) this.#schedule(id, grant);
      else this.#apply(id, grant, next);
    }, delay);
  }

  #tell(what: string, call: () => void): void {
    try {
      call();
    } catch (error) {
      this.#log(
        `native browser CDP: ${what} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #apply(id: string, grant: Grant, next: Handoff): void {
    const before = grant.handoff;
    if (next === before || this.#grants.get(id) !== grant) return;
    grant.handoff = next;
    const now = this.#now();
    this.#schedule(id, grant);
    if (!holds(before.control) && holds(next.control)) {
      for (const client of grant.clients.values()) void client.yieldToPerson();
    }
    this.#tell("onChange", () => this.#onChange(id));
    const event = controlEvent(before, next, this.#livePage(id), now, this.#timing);
    for (const client of grant.clients.values()) client.notify("Peacock.controlChanged", event);
    for (const check of [...grant.waiters]) check(false);
    const request = next.request;
    if (
      request !== undefined &&
      request.id !== before.request?.id &&
      phaseOf(request) === "pending"
    ) {
      const view = requestView(next);
      const announce = this.#onHelpRequested;
      if (view && announce) this.#tell("onHelpRequested", () => announce(id, view));
    }
  }

  async #peacock(
    id: string,
    grant: Grant,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (this.#grants.get(id) !== grant) throw new CdpError(-32000, "The grant has ended");
    this.#apply(id, grant, expire(grant.handoff, this.#livePage(id), this.#now(), this.#timing));
    let requestId: string;
    if (method === "Peacock.requestHelp") {
      const page = this.#livePage(id);
      const ask = {
        id: this.#newRequestId(),
        reason: cleanReason(params["reason"]),
        kind: helpKindOf(params["kind"]),
        url: page.url,
        title: cleanTitle(page.title),
      };
      this.#apply(id, grant, requestHelp(grant.handoff, ask, page, this.#now(), this.#timing));
      requestId = grant.handoff.request?.id ?? ask.id;
    } else if (method === "Peacock.helpStatus") {
      const asked = params["requestId"];
      if (typeof asked !== "string" || grant.handoff.request?.id !== asked) {
        throw new CdpError(-32602, "No help request with that id on this grant");
      }
      requestId = asked;
    } else {
      throw notFound(method);
    }
    await this.#settle(grant, requestId, waitOf(params["waitMs"]));
    const reply = helpReply(grant.handoff, requestId, this.#now(), this.#timing);
    if (reply === undefined) throw new CdpError(-32602, "The help request was replaced");
    return reply;
  }

  #settle(grant: Grant, requestId: string, waitMs: number): Promise<void> {
    const request = grant.handoff.request;
    if (waitMs <= 0 || request === undefined || request.id !== requestId) return Promise.resolve();
    const phase = phaseOf(request);
    if (phase === "ended") return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        grant.waiters.delete(check);
        resolve();
      };
      const check = (ended: boolean): void => {
        if (ended || movedOn(grant.handoff, requestId, phase)) done();
      };
      const timer = setTimeout(done, waitMs);
      grant.waiters.add(check);
    });
  }

  openConnection(id: string, connectionId: number): void {
    const grant = this.#grants.get(id);
    const pane = this.#pane(id);
    if (!grant || !pane) return;
    const control: PaneCdpControl = {
      epoch: () => grant.handoff.epoch,
      held: () => holds(grant.handoff.control),
      peacock: (method, params) => this.#peacock(id, grant, method, params),
    };
    const session = new PaneCdpSession(
      pane.debugger,
      {
        url: () => grant.handoff.frozen?.url ?? pane.getURL(),
        title: () => grant.handoff.frozen?.title ?? pane.getTitle(),
      },
      (message) => {
        void this.#backend.write(connectionId, message).catch(() => undefined);
      },
      control,
    );
    grant.clients.set(connectionId, session);
    this.#connections.set(connectionId, { id, session });
    this.#onChange(id);
    const pending = this.#pending.get(connectionId);
    this.#pending.delete(connectionId);
    for (const message of pending?.messages ?? []) void this.#dispatch(connectionId, session, message);
  }

  receiveMessage(id: string, connectionId: number, message: unknown): void {
    const live = this.#connections.get(connectionId);
    if (live) {
      void this.#dispatch(connectionId, live.session, message);
      return;
    }
    if (!this.#grants.has(id)) return;
    const queued = this.#pending.get(connectionId) ?? { id, messages: [] };
    if (queued.messages.length < 32) queued.messages.push(message);
    this.#pending.set(connectionId, queued);
  }

  async #dispatch(connectionId: number, session: PaneCdpSession, message: unknown): Promise<void> {
    const reply = await session.handle(message);
    await this.#backend.write(connectionId, reply).catch(() => undefined);
  }

  closeConnection(connectionId: number): void {
    this.#pending.delete(connectionId);
    const live = this.#connections.get(connectionId);
    if (!live) return;
    this.#connections.delete(connectionId);
    const grant = this.#grants.get(live.id);
    if (grant?.clients.delete(connectionId)) this.#onChange(live.id);
    void live.session.close().catch(() => undefined);
  }
}
