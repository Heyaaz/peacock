/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/desktop/src/main/pane-cdp.ts
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import type { BrowserHelpRequestView, BrowserPaneControl } from "../../shared/mesh-ipc.js";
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
} from "./pane-cdp-handoff.js";
import { CdpError, notFound } from "./pane-cdp-policy.js";
import { PaneCdpSession, type PaneCdpControl, type PaneDebugger } from "./pane-cdp-session.js";

/** The hello must arrive this soon after a connection opens, or the connection is closed. */
export const HELLO_MS = 5_000;
const HELLO_BYTES = 4096;
/** The largest message an agent may send; screenshots and snapshots come the other way. */
const FRAME_BYTES = 16 * 1024 * 1024;
const NUL = 0;

export interface PaneContents {
  readonly debugger: PaneDebugger & {
    attach(protocolVersion?: string): void;
    detach(): void;
    isAttached(): boolean;
    once(event: "detach", listener: () => void): void;
  };
  getURL(): string;
  getTitle(): string;
  isDestroyed(): boolean;
}

export interface PaneGrantSummary {
  readonly active: true;
  readonly driver: string;
  readonly port: number;
  readonly grantedAt: string;
  readonly connectedClients: number;
  readonly control: BrowserPaneControl;
  readonly request?: BrowserHelpRequestView;
}

export interface IssuedPaneGrant extends PaneGrantSummary {
  readonly secret: string;
  readonly keyHash: string;
}

interface Grant {
  readonly key: Buffer;
  readonly driver: string;
  readonly grantedAt: string;
  readonly sockets: Set<Socket>;
  /** The connected clients' sessions, told when control changes. */
  readonly clients: Set<PaneCdpSession>;
  /** Replies held by `waitMs`, checked on every change and let go (`true`) when the grant ends. */
  readonly waiters: Set<(ended: boolean) => void>;
  attached: boolean;
  /** Who drives the pane, and the request for help; it lives as long as the grant (#242). */
  handoff: Handoff;
  expiry: ReturnType<typeof setTimeout> | undefined;
}

export interface PaneCdpGatewayOptions {
  /** How long an unanswered request waits, and the cooldown after a decline. */
  readonly timing?: Partial<HandoffTiming>;
  readonly now?: () => number;
  /** A new request for help on pane `id` waits on the person (not one that joined an open request). */
  readonly onHelpRequested?: (id: string, request: BrowserHelpRequestView) => void;
  /** Where a failing `onChange` or `onHelpRequested` is reported; the transition stands. */
  readonly log?: (message: string) => void;
}

export const keyOf = (secret: string): string => createHash("sha256").update(secret).digest("hex");

const sameKey = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

/**
 * Agents' scoped CDP gateway to granted browser panes, listening on 127.0.0.1 and only while at least
 * one grant exists. A grant stores the SHA-256 of a secret only the requesting agent holds.
 * A connection's first NUL-terminated frame is `{ "secret": "..." }`; after it, CDP messages travel
 * both ways in NUL-delimited JSON framing (matching Chromium `--remote-debugging-pipe` and Doriterm).
 * Revoking a grant ("Take back", DevTools attach, or pane close) immediately closes its connections
 * and detaches the debugger: to an agent, a closed connection means the grant is gone.
 *
 * A grant also carries who drives the pane (#242): an agent may ask the person for help with
 * `Peacock.requestHelp`, and the person may take the page, with or without a request, and hand it
 * back. From the moment the agent asks, and while the person holds the page, every agent session on
 * it is let go and refused (-32010).
 */
export class PaneCdpGateway {
  readonly #contents: (id: string) => PaneContents | undefined;
  readonly #onChange: (id: string) => void;
  readonly #grants = new Map<string, Grant>();
  readonly #timing: HandoffTiming;
  readonly #now: () => number;
  readonly #onHelpRequested: ((id: string, request: BrowserHelpRequestView) => void) | undefined;
  readonly #log: (message: string) => void;
  #server: Server | undefined;
  #listenGen = 0;
  #listening: Promise<number> | undefined;
  #port = 0;

  constructor(
    contents: (id: string) => PaneContents | undefined,
    onChange: (id: string) => void = () => undefined,
    options: PaneCdpGatewayOptions = {},
  ) {
    this.#contents = contents;
    this.#onChange = onChange;
    this.#timing = { ...DEFAULT_HANDOFF_TIMING, ...options.timing };
    this.#now = options.now ?? Date.now;
    this.#onHelpRequested = options.onHelpRequested;
    this.#log = options.log ?? ((message) => console.error(message));
  }

  /** Grants pane `id` to whoever holds the secret whose SHA-256 is `key` (hex); a new grant replaces the old one. */
  async grant(id: string, key: string, driver = "Coding agent"): Promise<{ readonly port: number }> {
    if (!/^[0-9a-f]{64}$/u.test(key)) throw new Error("a grant key is a SHA-256 in hex");
    if (this.#contents(id) === undefined) throw new Error("no browser pane with that id");
    this.#end(id, false);
    this.#grants.set(id, {
      key: Buffer.from(key, "hex"),
      driver: driver.trim() || "Coding agent",
      grantedAt: new Date().toISOString(),
      sockets: new Set(),
      clients: new Set(),
      waiters: new Set(),
      attached: false,
      handoff: INITIAL_HANDOFF,
      expiry: undefined,
    });
    const port = await this.#listen();
    this.#onChange(id);
    return { port };
  }

  /** Generates a fresh random secret, grants pane `id` against its SHA-256 hash, and returns connection details. */
  async issueGrant(id: string, driver = "Coding agent"): Promise<IssuedPaneGrant> {
    const secret = randomBytes(32).toString("base64url");
    const keyHash = keyOf(secret);
    const { port } = await this.grant(id, keyHash, driver);
    const info = this.grantInfo(id);
    if (!info) throw new Error("grant ended before it became active");
    return {
      ...info,
      port,
      secret,
      keyHash,
    };
  }

  /** Ends pane `id`'s grant: its connections close at once and the pane's debugger is detached. */
  revoke(id: string): void {
    const existed = this.#end(id, true);
    if (this.#grants.size === 0) void this.stop();
    else if (existed) this.#onChange(id);
  }

  #end(id: string, notify: boolean): boolean {
    const grant = this.#grants.get(id);
    if (grant === undefined) return false;
    this.#grants.delete(id);
    clearTimeout(grant.expiry);
    for (const release of [...grant.waiters]) release(true);
    for (const socket of grant.sockets) socket.destroy();
    const contents = this.#contents(id);
    if (grant.attached && contents !== undefined && !contents.isDestroyed() && contents.debugger.isAttached()) {
      contents.debugger.detach();
    }
    if (notify) this.#onChange(id);
    return true;
  }

  granted(id: string): boolean {
    return this.#grants.has(id);
  }

  grantInfo(id: string): PaneGrantSummary | undefined {
    const grant = this.#grants.get(id);
    if (!grant || this.#port === 0) return undefined;
    return {
      active: true,
      driver: grant.driver,
      port: this.#port,
      grantedAt: grant.grantedAt,
      connectedClients: grant.sockets.size,
      control: grant.handoff.control,
      ...(grant.handoff.request ? { request: requestView(grant.handoff) } : {}),
    };
  }

  /** Every granted pane's summary, for a window that loaded after the states were sent. */
  agentControls(): Array<{ readonly id: string; readonly agentControl: PaneGrantSummary }> {
    return [...this.#grants.keys()].flatMap((id) => {
      const agentControl = this.grantInfo(id);
      return agentControl ? [{ id, agentControl }] : [];
    });
  }

  /** The person takes pane `id`, asked for or not; false when it has no grant or they already hold it. */
  takeControl(id: string): boolean {
    return this.#transition(id, (handoff, page, now) => takeControl(handoff, page, now));
  }

  /**
   * A person's key, click, wheel or touch reached pane `id` (browser-pane-views.ts). While the agent
   * waits on them it makes the page theirs, as 제어하기 would; otherwise nothing happens.
   */
  personInput(id: string): boolean {
    if (this.#grants.get(id)?.handoff.control !== "help_requested") return false;
    return this.#transition(id, (handoff, page, now) => personInput(handoff, page, now));
  }

  /** The person declines the agent's open request on pane `id`. */
  declineHelp(id: string): boolean {
    return this.#transition(id, (handoff, page, now) => decline(handoff, page, now, this.#timing));
  }

  /** The person hands pane `id` back to the agent. */
  handBack(id: string): boolean {
    return this.#transition(id, (handoff, page, now) => handBack(handoff, page, now));
  }

  #transition(id: string, step: (handoff: Handoff, page: PageInfo, now: number) => Handoff): boolean {
    const grant = this.#grants.get(id);
    if (grant === undefined) return false;
    const before = grant.handoff;
    this.#apply(id, grant, step(before, this.#livePage(id), this.#now()));
    return grant.handoff !== before;
  }

  #livePage(id: string): PageInfo {
    const contents = this.#contents(id);
    if (contents === undefined || contents.isDestroyed()) return { url: "", title: "" };
    return { url: contents.getURL(), title: contents.getTitle() };
  }

  /**
   * Sets grant `id`'s timer for its unanswered request, if it has one. A timer can fire a little
   * before the clock says the deadline has passed (it runs on the event loop's time, cached at the
   * start of a busy turn); then it is set again for what is left. Dropping it instead left the request
   * waiting for good, and a reply held for it waiting out its whole `waitMs`.
   */
  #schedule(id: string, grant: Grant): void {
    clearTimeout(grant.expiry);
    grant.expiry = undefined;
    const delay = expiryDelay(grant.handoff, this.#now(), this.#timing);
    if (delay === undefined) return;
    grant.expiry = setTimeout(() => {
      grant.expiry = undefined;
      if (this.#grants.get(id) !== grant) return;
      const next = this.#expired(id, grant);
      if (next === grant.handoff) this.#schedule(id, grant);
      else this.#apply(id, grant, next);
    }, delay);
    grant.expiry.unref?.();
  }

  /** Pane `id`'s handoff after it times out, if it was due. */
  #expired(id: string, grant: Grant): Handoff {
    return expire(grant.handoff, this.#livePage(id), this.#now(), this.#timing);
  }

  /** Calls out of the gateway: one that throws is logged, and what the gateway was doing goes on. */
  #tell(what: string, call: () => void): void {
    try {
      call();
    } catch (error) {
      this.#log(`pane-cdp: ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Makes `next` grant `id`'s handoff and tells everyone who follows it. The agent is cut off the
   * page first, then the window hears of it, then the agent's clients and held replies, and last
   * whoever announces a new request.
   */
  #apply(id: string, grant: Grant, next: Handoff): void {
    const before = grant.handoff;
    if (next === before || this.#grants.get(id) !== grant) return;
    grant.handoff = next;
    const now = this.#now();
    this.#schedule(id, grant);
    if (!holds(before.control) && holds(next.control)) {
      for (const client of grant.clients) void client.yieldToPerson();
    }
    this.#tell("onChange", () => this.#onChange(id));
    const event = controlEvent(before, next, this.#livePage(id), now, this.#timing);
    for (const client of grant.clients) client.notify("Peacock.controlChanged", event);
    for (const check of [...grant.waiters]) check(false);
    const request = next.request;
    if (request !== undefined && request.id !== before.request?.id && phaseOf(request) === "pending") {
      const view = requestView(next);
      const announce = this.#onHelpRequested;
      if (view && announce) this.#tell("onHelpRequested", () => announce(id, view));
    }
  }

  /** `Peacock.requestHelp` and `Peacock.helpStatus`, for a client of grant `id`. */
  async #peacock(id: string, grant: Grant, method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.#grants.get(id) !== grant) throw new CdpError(-32000, "The grant has ended");
    this.#apply(id, grant, this.#expired(id, grant));
    let requestId: string;
    if (method === "Peacock.requestHelp") {
      const page = this.#livePage(id);
      const ask = {
        id: randomUUID(),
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

  /** Holds a reply up to `waitMs` until request `requestId` moves on from where it is now. */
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

  async stop(): Promise<void> {
    const ids = [...this.#grants.keys()];
    for (const id of ids) this.#end(id, false);
    this.#listenGen += 1;
    this.#listening = undefined;
    const server = this.#server;
    this.#server = undefined;
    this.#port = 0;
    if (server !== undefined) await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const id of ids) this.#onChange(id);
  }

  async #listen(): Promise<number> {
    if (this.#server !== undefined) return this.#port;
    if (this.#listening !== undefined) return this.#listening;
    const gen = ++this.#listenGen;
    const pending = (async (): Promise<number> => {
      const server = createServer((socket) => this.#accept(socket));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      if (this.#listenGen !== gen || this.#grants.size === 0) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw new Error("the pane's grant ended while the CDP listener was starting");
      }
      const address = server.address();
      this.#server = server;
      this.#port = typeof address === "object" && address !== null ? address.port : 0;
      return this.#port;
    })();
    this.#listening = pending;
    try {
      return await pending;
    } finally {
      if (this.#listenGen === gen) this.#listening = undefined;
    }
  }

  #find(secret: unknown): [string, Grant] | undefined {
    if (typeof secret !== "string" || secret === "") return undefined;
    const key = Buffer.from(keyOf(secret), "hex");
    return [...this.#grants].find(([, grant]) => sameKey(grant.key, key));
  }

  #accept(socket: Socket): void {
    socket.setNoDelay(true);
    let buffered = Buffer.alloc(0);
    let session: PaneCdpSession | undefined;
    const timer = setTimeout(() => socket.destroy(), HELLO_MS);
    const close = (): void => {
      clearTimeout(timer);
      socket.destroy();
      void session?.close();
      session = undefined;
    };
    const send = (message: Record<string, unknown>): void => {
      if (!socket.destroyed) socket.write(Buffer.concat([Buffer.from(JSON.stringify(message)), Buffer.of(NUL)]));
    };
    const frame = (bytes: Buffer): void => {
      let message: unknown;
      try {
        message = JSON.parse(bytes.toString("utf8"));
      } catch {
        close();
        return;
      }
      if (session !== undefined) {
        void session.handle(message).then(send);
        return;
      }
      clearTimeout(timer);
      const found = this.#find(typeof message === "object" && message !== null ? Reflect.get(message, "secret") : null);
      session = found === undefined ? undefined : this.#open(found[0], found[1], socket, send);
      if (session === undefined) close();
    };
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (let end = buffered.indexOf(NUL); end !== -1; end = buffered.indexOf(NUL)) {
        const bytes = buffered.subarray(0, end);
        buffered = buffered.subarray(end + 1);
        frame(bytes);
        if (socket.destroyed) return;
      }
      if (buffered.length > (session === undefined ? HELLO_BYTES : FRAME_BYTES)) close();
    });
    socket.on("close", close);
    socket.on("error", close);
  }

  #open(id: string, grant: Grant, socket: Socket, send: (message: Record<string, unknown>) => void) {
    const contents = this.#contents(id);
    if (contents === undefined || contents.isDestroyed()) return undefined;
    if (!contents.debugger.isAttached()) {
      try {
        contents.debugger.attach("1.3");
      } catch {
        return undefined;
      }
      grant.attached = true;
      // DevTools taking the page, or the page going away, ends what was granted on it.
      contents.debugger.once("detach", () => {
        if (this.#grants.get(id) === grant) this.revoke(id);
      });
    }
    const control: PaneCdpControl = {
      epoch: () => grant.handoff.epoch,
      held: () => holds(grant.handoff.control),
      peacock: (method, params) => this.#peacock(id, grant, method, params),
    };
    // While the page is held the agent's target list keeps the page as it was when the hold began.
    const session = new PaneCdpSession(
      contents.debugger,
      {
        url: () => grant.handoff.frozen?.url ?? contents.getURL(),
        title: () => grant.handoff.frozen?.title ?? contents.getTitle(),
      },
      send,
      control,
    );
    grant.sockets.add(socket);
    grant.clients.add(session);
    this.#onChange(id);
    socket.once("close", () => {
      grant.sockets.delete(socket);
      grant.clients.delete(session);
      if (this.#grants.get(id) === grant) this.#onChange(id);
    });
    return session;
  }
}
