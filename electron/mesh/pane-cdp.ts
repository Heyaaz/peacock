/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/desktop/src/main/pane-cdp.ts
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server, type Socket } from "node:net";
import { PaneCdpSession, type PaneDebugger } from "./pane-cdp-session.js";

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
  attached: boolean;
}

export const keyOf = (secret: string): string => createHash("sha256").update(secret).digest("hex");

const sameKey = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

/**
 * Agents' scoped CDP gateway to granted browser panes, listening on 127.0.0.1 and only while at least
 * one grant exists. A grant stores the SHA-256 of a secret only the requesting agent holds.
 * A connection's first NUL-terminated frame is `{ "secret": "..." }`; after it, CDP messages travel
 * both ways in NUL-delimited JSON framing (matching Chromium `--remote-debugging-pipe` and Doriterm).
 * Revoking a grant ("Take back", DevTools attach, or pane close) immediately closes its connections
 * and detaches the debugger.
 */
export class PaneCdpGateway {
  readonly #contents: (id: string) => PaneContents | undefined;
  readonly #onChange: (id: string) => void;
  readonly #grants = new Map<string, Grant>();
  #server: Server | undefined;
  #listenGen = 0;
  #listening: Promise<number> | undefined;
  #port = 0;

  constructor(contents: (id: string) => PaneContents | undefined, onChange: (id: string) => void = () => undefined) {
    this.#contents = contents;
    this.#onChange = onChange;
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
      attached: false,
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
    };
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
    grant.sockets.add(socket);
    this.#onChange(id);
    socket.once("close", () => {
      grant.sockets.delete(socket);
      if (this.#grants.get(id) === grant) this.#onChange(id);
    });
    return new PaneCdpSession(
      contents.debugger,
      { url: () => contents.getURL(), title: () => contents.getTitle() },
      send,
    );
  }
}
