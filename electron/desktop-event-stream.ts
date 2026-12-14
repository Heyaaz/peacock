import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AgentEvent } from "../shared/agent-contract.js";
import type { GjcEventStreamDescriptor } from "../shared/gjc-ipc.js";


export const EVENT_BUFFER_LIMIT = 1000;
const STREAM_HEARTBEAT_MS = 15_000;
const MAX_STREAM_BUFFER_BYTES = 1024 * 1024;
const STALLED_STREAM_MS = 30_000;
const AUTHORIZATION_SCHEME = "Bearer";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Authorization",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

interface BufferedFrame {
  seq: number;
  event: AgentEvent;
}

interface StreamClient {
  id: number;
  response: ServerResponse;
  cursor: number;
  blockedSince?: number;
}

export class DesktopEventStream {
  private readonly token = randomBytes(32).toString("base64url");
  private readonly log: (message: string) => void;
  private readonly clients = new Map<number, StreamClient>();
  private readonly cursors = new Map<string, number>();
  private server?: Server;
  private starting?: Promise<GjcEventStreamDescriptor>;
  private owner?: string;
  private port?: number;
  private sequence = 0;
  private buffer: BufferedFrame[] = [];
  private nextClientId = 1;
  private heartbeat?: ReturnType<typeof setInterval>;
  private readonly stalledStreamMs: number;

  constructor(
    log: (message: string) => void = () => undefined,
    options: { stalledStreamMs?: number } = {},
  ) {
    this.log = log;
    this.stalledStreamMs = options.stalledStreamMs ?? STALLED_STREAM_MS;
  }

  get descriptor(): { port: number; token: string } | undefined {
    if (this.port === undefined) return undefined;
    return { port: this.port, token: this.token };
  }

  get clientCount(): number {
    return this.clients.size;
  }

  get bufferedFrameCount(): number {
    return this.buffer.length;
  }

  start(owner: string): Promise<GjcEventStreamDescriptor> {
    if (!this.cursors.has(owner)) this.cursors.set(owner, this.sequence);
    if (this.starting) return this.starting;
    if (this.server) {
      if (this.owner === owner)
        return Promise.reject(
          new Error(`The desktop event stream is already listening for ${owner}`),
        );
      return Promise.resolve(this.endpointFor(owner));
    }
    this.owner = owner;
    this.starting = new Promise<GjcEventStreamDescriptor>((resolve, reject) => {
      let settled = false;
      const server = createServer((request, response) =>
        this.handle(request, response),
      );
      server.on("clientError", (_error, socket) => socket.destroy());
      server.on("error", (error) => {
        if (settled) {
          this.log(`listener failed: ${describeError(error)}`);
          return;
        }
        settled = true;
        this.starting = undefined;
        this.owner = undefined;
        reject(error);
      });
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (settled) return;
        if (!address || typeof address !== "object") {
          settled = true;
          this.starting = undefined;
          this.owner = undefined;
          reject(new Error("The desktop event stream bound no TCP port"));
          return;
        }
        settled = true;
        this.port = address.port;
        this.server = server;
        this.heartbeat = setInterval(() => this.beat(), STREAM_HEARTBEAT_MS);
        this.heartbeat.unref?.();
        this.log(`listening on 127.0.0.1:${address.port}`);
        this.starting = undefined;
        resolve(this.endpointFor(owner));
      });
    });
    return this.starting;
  }

  async descriptorFor(owner: string): Promise<GjcEventStreamDescriptor> {
    if (this.starting) await this.starting;
    else if (!this.server) await this.start(owner);
    if (this.port === undefined)
      throw new Error("The desktop event stream is not listening");
    const pending = this.cursors.get(owner);
    this.cursors.delete(owner);
    return {
      port: this.port,
      token: this.token,
      seq: pending ?? this.sequence,
    };
  }

  publish(event: AgentEvent): void {
    this.sequence += 1;
    const frame: BufferedFrame = { seq: this.sequence, event };
    this.buffer.push(frame);
    if (this.buffer.length > EVENT_BUFFER_LIMIT)
      this.buffer.splice(0, this.buffer.length - EVENT_BUFFER_LIMIT);
    for (const client of [...this.clients.values()]) this.pump(client);
  }

  private pump(client: StreamClient): void {
    const { response } = client;
    if (client.blockedSince !== undefined) {
      if (Date.now() - client.blockedSince <= this.stalledStreamMs) return;
      this.drop(client);
      return;
    }
    while (client.cursor < this.sequence) {
      if (response.writableEnded || response.destroyed) {
        this.drop(client);
        return;
      }
      if (response.writableLength > MAX_STREAM_BUFFER_BYTES) {
        client.blockedSince = Date.now();
        response.once("drain", () => {
          client.blockedSince = undefined;
          if (this.clients.get(client.id) === client) this.pump(client);
        });
        return;
      }
      const oldest = this.buffer[0]?.seq ?? this.sequence + 1;
      try {
        if (client.cursor + 1 < oldest) {
          response.write(
            `id: ${this.sequence}\nevent: resync\ndata: ${JSON.stringify({
              seq: this.sequence,
              resync: true,
              reason: "the replay buffer no longer covers the requested position",
            })}\n\n`,
          );
          client.cursor = this.sequence;
          continue;
        }
        const frame = this.buffer[client.cursor + 1 - oldest]!;
        response.write(`id: ${frame.seq}\ndata: ${JSON.stringify(frame.event)}\n\n`);
        client.cursor = frame.seq;
      } catch {
        this.drop(client);
        return;
      }
    }
  }

  private drop(client: StreamClient): void {
    this.clients.delete(client.id);
    client.response.destroy();
  }

  async close(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    for (const client of [...this.clients.values()]) {
      this.clients.delete(client.id);
      client.response.end();
    }
    const server = this.server;
    this.server = undefined;
    this.starting = undefined;
    this.owner = undefined;
    this.port = undefined;
    this.cursors.clear();
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private endpointFor(owner: string): GjcEventStreamDescriptor {
    if (this.port === undefined)
      throw new Error("The desktop event stream is not listening");
    return {
      port: this.port,
      token: this.token,
      seq: this.cursors.get(owner) ?? this.sequence,
    };
  }

  private handle(request: IncomingMessage, response: ServerResponse): void {
    try {
      this.handleRequest(request, response);
    } catch (error) {
      this.log(`refused a malformed request: ${describeError(error)}`);
      this.sendJson(response, 400, {
        error: { code: "invalid", message: "Malformed request target" },
      });
    }
  }

  private handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): void {
    const method = request.method ?? "GET";
    if (!this.hostAllowed(request)) {
      this.sendJson(response, 403, {
        error: { code: "forbidden", message: "Unexpected host" },
      });
      return;
    }
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (method === "OPTIONS") {
      response.writeHead(204, { ...CORS_HEADERS, Allow: "GET, OPTIONS" });
      response.end();
      return;
    }
    if (method !== "GET") {
      this.sendJson(response, 405, {
        error: { code: "invalid", message: "Method is not supported" },
      });
      return;
    }
    if (!this.authorized(request)) {
      this.sendJson(response, 401, {
        error: { code: "unauthorized", message: "A stream token is required" },
      });
      return;
    }
    this.openStream(request, response, url);
  }

  private openStream(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): void {
    const since = Number.parseInt(url.searchParams.get("since") ?? "", 10);
    const wantsReplay = Number.isFinite(since) && since >= 0;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      ...CORS_HEADERS,
    });
    response.flushHeaders();
    const client: StreamClient = {
      id: this.nextClientId++,
      response,
      cursor: wantsReplay ? Math.min(since, this.sequence) : this.sequence,
    };
    this.clients.set(client.id, client);
    const cleanup = (): void => {
      this.clients.delete(client.id);
    };
    request.on("close", cleanup);
    response.on("close", cleanup);
    response.on("error", cleanup);
    this.pump(client);
  }

  private beat(): void {
    for (const client of [...this.clients.values()]) {
      try {
        if (client.blockedSince !== undefined) {
          this.pump(client);
          continue;
        }
        client.response.write(": ping\n\n");
      } catch {
        this.clients.delete(client.id);
        client.response.destroy();
      }
    }
  }

  private authorized(request: IncomingMessage): boolean {
    const header = request.headers.authorization;
    const expected = `${AUTHORIZATION_SCHEME} ${this.token}`;
    const provided = Buffer.from(typeof header === "string" ? header : "");
    const wanted = Buffer.from(expected);
    return provided.length === wanted.length && timingSafeEqual(provided, wanted);
  }

  private hostAllowed(request: IncomingMessage): boolean {
    const host = request.headers.host;
    if (typeof host !== "string" || !host) return false;
    const name = hostnameOf(host);
    return name === "127.0.0.1" || name === "localhost" || name === "::1";
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    body: unknown,
  ): void {
    if (response.writableEnded) return;
    const payload = `${JSON.stringify(body)}\n`;
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(payload),
      ...CORS_HEADERS,
    });
    response.end(payload);
  }
}

function hostnameOf(host: string): string {
  if (host.startsWith("[")) {
    const closing = host.indexOf("]");
    return closing === -1
      ? host.toLowerCase()
      : host.slice(1, closing).toLowerCase();
  }
  const separator = host.lastIndexOf(":");
  return (separator === -1 ? host : host.slice(0, separator)).toLowerCase();
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim() || "Unknown failure";
}
