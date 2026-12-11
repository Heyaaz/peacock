import { randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import path from "node:path";
import { eventSessionId, type AgentEvent, type TranscriptItem } from "../../shared/agent-contract.js";
import {
  REMOTE_API,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_TERMINAL_SCREEN_MAX_LINES,
  isRemoteOperationId,
  toRemoteEvent,
  permissionAllows,
  type RemoteDeviceIdentity,
  type RemoteErrorCode,
  type RemoteOperationName,
  type RemoteOperationOutcome,
  type RemotePermission,
  type RemoteResyncFrame,
} from "../../shared/remote-protocol.js";
import type { DeviceStore } from "./devices.js";
import type {
  RemoteOperationReceipt,
  RemoteOperationReceipts,
} from "./operation-receipts.js";
import { requiredId, requiredString } from "../gjc-input-validation.js";
import { REMOTE_PUSH_API, REMOTE_PUSH_PREFIX } from "../../shared/remote-push.js";
import type { RemotePushRegistry } from "./push.js";
import {
  runRemoteOperation,
  type RemoteOperationContext,
  type RemoteOperationParams,
  type RemoteOperationsHost,
  type RemoteTranscriptContext,
} from "./operations.js";
import { RemoteCreationLimiter, RemoteSessionConfigs } from "./session-control.js";
import { readQueryParams, takesReadQuery, type RemoteSearchSource } from "./remote-search.js";
import {
  isTerminalRouteId,
  remoteTerminalRow,
  terminalAccessAllowed,
  terminalDeviceAllowed,
} from "./terminal-access.js";
import {
  TerminalGoneError,
  TerminalNotOpenError,
  TerminalResizedError,
  goneOr,
  type RemoteTerminalAttachment,
  type RemoteTerminalEnd,
  type RemoteTerminalRelay,
} from "./terminal-relay.js";
import type { TerminalSessionRecord } from "../../shared/terminal-ipc.js";

/**
 * The host-side remote access server.
 *
 * It binds to loopback only; Tailscale Serve publishes it to the tailnet over
 * HTTPS. Three rules shape every request path here:
 *
 * 1. A request is authenticated before it can see or change anything, and the
 *    device's permission is checked per operation rather than per session.
 * 2. Revocation is immediate: the token stops resolving and every live stream of
 *    that device is closed.
 * 3. A control request carries an operation ID, and a repeat replays the stored
 *    outcome instead of running the instruction again. A dropped connection must
 *    never become a second execution.
 */

const MAX_BODY_BYTES = 16 * 1024 * 1024;
const EVENT_BUFFER_LIMIT = 1000;
const OPERATION_LOG_LIMIT = 256;
const OPERATION_LOG_TTL_MS = 10 * 60 * 1000;
const STREAM_HEARTBEAT_MS = 15_000;
const STREAM_RETRY_MS = 3000;

export interface RemoteServerOptions {
  /** Directory holding the built web client. */
  webRoot: string;
  version: string;
  workspace: string;
  devices: DeviceStore;
  host: RemoteOperationsHost;
  port: number;
  /** Hostnames, without port, that may address this server. */
  allowedHosts: () => string[];
  /** Exact `scheme://host` origins the web client is served from. */
  allowedOrigins: () => string[];
  /**
   * The login that owns this machine's Tailscale node, or undefined when Tailscale
   * cannot name one. Read per request so a daemon that stops answering closes
   * identity access instead of leaving it open.
   */
  identity?: () => Promise<{ login: string } | undefined>;
  now?: () => number;
  log?: (message: string) => void;
  /**
   * Where completed control outcomes outlive the process. Absent keeps them in
   * memory, which is enough for tests but lets a restart forget what it ran.
   */
  receipts?: RemoteOperationReceipts;
  /** How long a device stream may stay blocked on a full queue before it is dropped. */
  stalledStreamMs?: number;
  /**
   * The project root a local workspace belongs to, for the folders a phone may start a session in
   * (design M5). Absent keeps each session's own folder as its root.
   */
  projectRoot?: (workspace: string) => Promise<string>;
  /** The desktop's conversation search, which a phone's search reads through (design M6). */
  search?: () => RemoteSearchSource | undefined;
  /**
   * Each session's last published configuration, kept by whoever outlives this listener (design M5).
   * Absent, the server keeps its own from what it publishes, which a listener started later misses.
   */
  sessionConfigs?: RemoteSessionConfigs;
  /** Web Push subscriptions (#305). Absent answers the push routes with 404. */
  push?: RemotePushRegistry;
  /**
   * Another computer's terminals (mobile design M3/M4), read per request: the mesh is created after this
   * server, and absent means the routes answer as if no device had terminal access.
   */
  terminals?: () => RemoteTerminalRelay | undefined;
  /** The other computers the owner allowed terminals from, read per request so turning one off applies at once. */
  terminalMachines?: () => readonly string[];
}

export interface RemoteServerAddress {
  port: number;
}

/**
 * What one request is allowed to do.
 *
 * A paired device carries the permission the owner granted it. The owner's own
 * tailnet device is admitted by identity and is never view-only: the owner is the
 * one who decides what other devices may do.
 */
interface RemoteAccess {
  id: string;
  name: string;
  permission: RemotePermission;
  identity: boolean;
}

interface StreamClient {
  id: number;
  deviceId: string;
  response: ServerResponse;
  /** The newest event sequence written to this device. */
  cursor: number;
  /** When delivery began waiting for this device's queue to drain. */
  blockedSince?: number;
  /** The hello still owed once the replay has been written. */
  hello?: RemoteAccess;
}

interface OperationLogEntry {
  outcome: RemoteOperationOutcome;
  at: number;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/vnd.microsoft.icon",
  ".txt": "text/plain; charset=utf-8",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

export class RemoteOperationLog {
  private readonly entries = new Map<string, OperationLogEntry>();

  constructor(
    private readonly limit = OPERATION_LOG_LIMIT,
    private readonly ttlMs = OPERATION_LOG_TTL_MS,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get(key: string): RemoteOperationOutcome | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (this.now() - entry.at > this.ttlMs) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.outcome;
  }

  /** Records one completed outcome and returns what a restart would have to read back. */
  set(key: string, outcome: RemoteOperationOutcome): RemoteOperationReceipt {
    const at = this.now();
    this.entries.delete(key);
    this.entries.set(key, { outcome, at });
    this.trim();
    return { key, outcome, at };
  }

  /** Seeds the log from disk, in the order the outcomes were recorded. */
  restore(receipts: readonly RemoteOperationReceipt[]): void {
    const at = this.now();
    for (const receipt of [...receipts].sort((left, right) => left.at - right.at)) {
      if (at - receipt.at > this.ttlMs) continue;
      this.entries.delete(receipt.key);
      this.entries.set(receipt.key, { outcome: receipt.outcome, at: receipt.at });
    }
    this.trim();
  }

  /** The outcomes still inside the TTL, oldest first: what compaction keeps. */
  snapshot(): RemoteOperationReceipt[] {
    const at = this.now();
    for (const [key, entry] of this.entries)
      if (at - entry.at > this.ttlMs) this.entries.delete(key);
    return [...this.entries].map(([key, entry]) => ({
      key,
      outcome: entry.outcome,
      at: entry.at,
    }));
  }

  private trim(): void {
    while (this.entries.size > this.limit) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}

export class RemoteServer {
  private readonly options: RemoteServerOptions;
  private readonly now: () => number;
  private readonly stalledStreamMs: number;
  private readonly log: (message: string) => void;
  private readonly operationLog = new RemoteOperationLog();
  /** Reads the log written by an earlier process once, before the port opens. */
  private restored?: Promise<void>;
  /** Appends since the last compaction; the file is rewritten when it reaches the limit. */
  private receiptAppends = 0;
  /** Serializes receipt writes so a compaction and an append never interleave. */
  private receiptQueue: Promise<void> = Promise.resolve();
  /**
   * Control operations currently running, keyed by device + operation ID.
   *
   * The operation log only has completed outcomes, so two concurrent retries used
   * to both miss it and both instruct the host. The first request now reserves the
   * ID; a duplicate waits for that same outcome instead of running again.
   */
  private readonly inFlightOperations = new Map<string, Promise<RemoteOperationOutcome>>();
  private server?: Server;
  private port: number;
  private sequence = 0;
  /** Identifies this process's event log, so clients can tell a restart from a gap. */
  private readonly instance = randomUUID();
  /** One serialized SSE data payload per frame, shared by every device. */
  private buffer: Array<{ seq: number; data: string }> = [];
  /**
   * The transcript each device received last.
   *
   * The controller's cache is shared with the desktop and moves on its own, so a
   * diff against it can be empty for a device that missed the row. Keeping the
   * last body sent to this device is what makes the delta relative to the device.
   */
  private readonly transcriptBaselines = new Map<
    string,
    { sessionId: string; items: TranscriptItem[] }
  >();
  private streams = new Map<number, StreamClient>();
  private nextStreamId = 1;
  private heartbeat?: ReturnType<typeof setInterval>;
  private starting?: Promise<RemoteServerAddress>;
  private readonly unsubscribeDevices: () => void;
  /** Each session's last published configuration (design M5); see `RemoteServerOptions.sessionConfigs`. */
  private readonly sessionConfigs: RemoteSessionConfigs;
  /** Whether this server keeps `sessionConfigs` itself, from what it publishes. */
  private readonly ownsSessionConfigs: boolean;
  private readonly creationLimiter: RemoteCreationLimiter;
  private readonly operationContext: RemoteOperationContext;

  constructor(options: RemoteServerOptions) {
    this.options = options;
    this.port = options.port;
    this.now = options.now ?? (() => Date.now());
    this.stalledStreamMs = options.stalledStreamMs ?? STALLED_STREAM_MS;
    this.log = options.log ?? (() => undefined);
    this.creationLimiter = new RemoteCreationLimiter(undefined, undefined, this.now);
    this.ownsSessionConfigs = !options.sessionConfigs;
    this.sessionConfigs = options.sessionConfigs ?? new RemoteSessionConfigs();
    this.operationContext = {
      ...(options.projectRoot ? { projectRoot: options.projectRoot } : {}),
      configOptions: (sessionId) => this.sessionConfigs.get(sessionId),
      ...(options.search ? { search: options.search } : {}),
    };
    // Streams belong to this server, so revocation closes them here: a device
    // whose access was removed must lose the live connection, not just the
    // ability to make new requests.
    this.unsubscribeDevices = options.devices.subscribe((change) => {
      if (change.type === "revoked" || change.type === "removed")
        this.closeDeviceStreams(change.deviceId);
      // a device's terminal access moved: its live terminal views close at once if they no longer pass the
      // gate, and it rereads its terminal list now rather than at its next poll
      if (change.type === "terminal" || change.type === "permission" || change.type === "revoked" || change.type === "removed")
        this.revalidateTerminalStreams(change.deviceId);
      if (change.type === "terminal" || change.type === "permission")
        this.notifyTerminalsChanged(change.deviceId);
    });
  }

  get address(): RemoteServerAddress {
    return { port: this.port };
  }

  get running(): boolean {
    return Boolean(this.server?.listening);
  }

  /** Attached event streams; exposed so tests can observe a stalled client leaving. */
  get streamCount(): number {
    return this.streams.size;
  }

  start(): Promise<RemoteServerAddress> {
    if (this.starting) return this.starting;
    this.starting = this.restoreReceipts().then(() => new Promise<RemoteServerAddress>((resolve, reject) => {
      const server = createServer((request, response) => {
        void this.handle(request, response).catch((error: unknown) => {
          this.log(`remote request failed: ${describeError(error)}`);
          if (!response.headersSent) this.sendError(response, 500, "internal", "Request failed");
          else response.end();
        });
      });
      server.on("upgrade", (_request, socket) => {
        // Only the SSE channel is realtime here; anything else is not ours.
        socket.destroy();
      });
      server.on("clientError", (_error, socket) => socket.destroy());
      server.on("error", (error) => {
        this.starting = undefined;
        reject(error);
      });
      server.listen(this.options.port, "127.0.0.1", () => {
        const address = server.address();
        if (address && typeof address === "object") this.port = address.port;
        this.server = server;
        this.heartbeat = setInterval(() => this.beat(), STREAM_HEARTBEAT_MS);
        if (typeof this.heartbeat.unref === "function") this.heartbeat.unref();
        resolve({ port: this.port });
      });
    }));
    return this.starting;
  }

  /**
   * Reads the outcomes a previous process recorded, before any request can be
   * answered: a duplicate that arrives right after a restart must find them.
   */
  private restoreReceipts(): Promise<void> {
    this.restored ??= (async () => {
      const receipts = this.options.receipts;
      if (!receipts) return;
      try {
        this.operationLog.restore(await receipts.load());
      } catch (error) {
        this.log(`remote operation receipts could not be read: ${describeError(error)}`);
      }
    })();
    return this.restored;
  }

  async stop(): Promise<void> {
    this.unsubscribeDevices();
    for (const stream of [...this.terminalStreams.values()]) this.closeTerminalStream(stream, "server-stopped");
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    for (const client of this.streams.values()) client.response.end();
    this.streams.clear();
    const server = this.server;
    this.server = undefined;
    this.starting = undefined;
    this.buffer = [];
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** True when the stream belonged to the device and was closed. */
  closeDeviceStreams(deviceId: string): boolean {
    let closed = false;
    for (const client of [...this.streams.values()]) {
      if (client.deviceId !== deviceId) continue;
      this.writeFrame(client.response, "revoked", {
        seq: this.sequence,
        revoked: true,
        reason: "device-revoked",
      });
      client.response.end();
      this.streams.delete(client.id);
      closed = true;
    }
    return closed;
  }

  /** Fans one runtime event out to every connected remote device. */
  publish(event: AgentEvent): void {
    // a shell's events stay on the desktop, as its row does
    const sessionId = eventSessionId(event);
    if (sessionId !== undefined && this.options.host.hiddenFromRemote?.(sessionId)) return;
    if (this.ownsSessionConfigs) this.sessionConfigs.remember(event);
    this.sequence += 1;
    const seq = this.sequence;
    this.buffer.push({ seq, data: JSON.stringify({ seq, event: toRemoteEvent(event) }) });
    if (this.buffer.length > EVENT_BUFFER_LIMIT)
      this.buffer = this.buffer.slice(-EVENT_BUFFER_LIMIT);
    for (const client of [...this.streams.values()]) this.pump(client);
  }

  /**
   * Writes the events a device has not received yet, in order, while its queue has room.
   *
   * The queue is checked before a write, so a single event larger than the cap -- a
   * whole-history sync of a long session -- is still delivered. Checking after the write
   * dropped the device on that event, and its reconnect replayed the same event and was
   * dropped again, so the device stopped receiving anything. A full queue now pauses the
   * device until the socket drains; a device that stays blocked is released.
   */
  private pump(client: StreamClient): void {
    const { response } = client;
    if (client.blockedSince !== undefined) {
      if (this.now() - client.blockedSince <= this.stalledStreamMs) return;
      this.dropStream(client);
      return;
    }
    while (client.cursor < this.sequence || client.hello) {
      if (response.writableEnded || response.destroyed) {
        this.dropStream(client);
        return;
      }
      if (response.writableLength > MAX_STREAM_BUFFER_BYTES) {
        client.blockedSince = this.now();
        response.once("drain", () => {
          client.blockedSince = undefined;
          if (this.streams.get(client.id) === client) this.pump(client);
        });
        return;
      }
      try {
        if (client.cursor >= this.sequence) {
          // The replay is written, so the hello's position is the one this device
          // has really reached.
          const access = client.hello!;
          client.hello = undefined;
          this.sendHello(response, access);
          continue;
        }
        const frame =
          this.buffer[client.cursor + 1 - (this.buffer[0]?.seq ?? 0)]!;
        response.write(
          `id: ${frame.seq}\nevent: agent\ndata: ${frame.data}\n\n`,
        );
        client.cursor = frame.seq;
      } catch {
        this.dropStream(client);
        return;
      }
    }
  }

  private dropStream(client: StreamClient): void {
    this.streams.delete(client.id);
    client.response.destroy();
  }

  private beat(): void {
    this.beatTerminalStreams();
    for (const client of [...this.streams.values()]) {
      try {
        // A blocked stream is not pinged: the pump decides when it is stalled.
        if (client.blockedSince !== undefined) {
          this.pump(client);
          continue;
        }
        client.response.write(": ping\n\n");
      } catch {
        this.streams.delete(client.id);
        client.response.destroy();
      }
    }
  }

  private writeFrame(response: ServerResponse, name: string, payload: unknown): boolean {
    try {
      if (response.writableEnded || response.destroyed) return false;
      if (response.writableLength > MAX_STREAM_BUFFER_BYTES) return false;
      const body = JSON.stringify(payload);
      response.write(`id: ${this.sequence}\nevent: ${name}\ndata: ${body}\n\n`);
      return response.writableLength <= MAX_STREAM_BUFFER_BYTES;
    } catch {
      return false;
    }
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    this.applySecurityHeaders(response);
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "127.0.0.1"}`);
    if (!this.hostAllowed(request)) {
      this.sendError(response, 421, "invalid", "Unexpected host");
      return;
    }
    if (!this.originAllowed(request, method)) {
      this.sendError(response, 403, "forbidden", "Unexpected origin");
      return;
    }
    if (!url.pathname.startsWith("/api/")) {
      this.serveStatic(request, response, url.pathname, method);
      return;
    }
    if (method === "OPTIONS") {
      this.sendJson(response, 204, undefined, { Allow: "GET, HEAD, POST" });
      return;
    }
    if (url.pathname === REMOTE_API.pair) {
      await this.handlePair(request, response, method);
      return;
    }
    const access = await this.authorize(request, response);
    if (!access) return;
    if (url.pathname.startsWith(REMOTE_PUSH_PREFIX)) {
      await this.handlePush(request, response, method, url.pathname, access);
      return;
    }
    if (url.pathname === REMOTE_API.terminals || url.pathname.startsWith(`${REMOTE_API.terminals}/`)) {
      await this.handleTerminal(request, response, method, url, access);
      return;
    }
    if (url.pathname === REMOTE_API.state && (method === "GET" || method === "HEAD")) {
      await this.handleState(response, access);
      return;
    }
    if (url.pathname === REMOTE_API.events && (method === "GET" || method === "HEAD")) {
      this.handleEvents(request, response, url, access);
      return;
    }
    const operationLookup = /^\/api\/operations\/([^/]+)$/u.exec(url.pathname);
    if (operationLookup && method === "GET") {
      this.handleOperationLookup(response, access, decodeURIComponent(operationLookup[1]));
      return;
    }
    const route = matchOperationRoute(url.pathname);
    if (!route) {
      this.sendError(response, 404, "not-found", "Unknown endpoint");
      return;
    }
    let params = route.params;
    if (route.operation === "transcript-page") {
      try {
        params = { ...params, ...transcriptPageQuery(url.searchParams) };
      } catch (error) {
        this.sendError(response, 400, "invalid", describeError(error));
        return;
      }
    }
    // Files and search (design M6): a path or a search travels in the query string.
    if (takesReadQuery(route.operation)) {
      try {
        params = { ...params, ...readQueryParams(route.operation, url.searchParams) };
      } catch (error) {
        this.sendError(response, 400, "invalid", describeError(error));
        return;
      }
    }
    if (!permissionAllows(access.permission, route.operation)) {
      this.sendError(response, 403, "forbidden", "This device is view-only");
      return;
    }
    const readOnly = method === "GET" || method === "HEAD";
    if (readOnly !== isReadOperation(route.operation)) {
      this.sendError(response, 405, "invalid", "Method is not supported for this endpoint");
      return;
    }
    if (readOnly) {
      await this.runRead(response, access, route.operation, params);
      return;
    }
    await this.runControl(request, response, access, route.operation, params);
  }

  // ---- Another computer's terminals (mobile design M3/M4) -------------------------------------------------
  //
  // Their own route family, behind one gate: nothing here goes through the operation table, the shared state
  // snapshot or the shared event buffer, which keep every shell off remote devices as before.

  /** Tells devices with terminal access to reread their terminal list; the frame says nothing of what changed. */
  notifyTerminalsChanged(deviceId?: string): void {
    // a session that went (deleted on the desktop) takes its live views with it
    if (deviceId === undefined) this.revalidateTerminalStreams();
    for (const client of [...this.streams.values()]) {
      // Named, the device hears it whatever its access now is: one that just lost access drops its rows at
      // once instead of at its next poll. Unnamed, only devices that may list terminals are told.
      if (deviceId !== undefined ? client.deviceId !== deviceId : !this.terminalDevice(client.deviceId)) continue;
      this.writeFrame(client.response, "terminals", { changed: true });
    }
  }

  /** The device may use terminals at all: a paired control device the owner gave terminal access. */
  private terminalDevice(deviceId: string, identity = false): boolean {
    return terminalDeviceAllowed({
      identity,
      device: this.options.devices.get(deviceId),
      allowedMachines: this.options.terminalMachines?.() ?? [],
    });
  }

  /** The record behind `sessionId` when this device may open it, else undefined; every terminal route asks this. */
  private terminalAccess(access: RemoteAccess, sessionId: string): TerminalSessionRecord | undefined {
    const record = this.options.terminals?.()?.get(sessionId);
    const allowed = terminalAccessAllowed({
      identity: access.identity,
      device: access.identity ? undefined : this.options.devices.get(access.id),
      ...(record ? { record } : {}),
      allowedMachines: this.options.terminalMachines?.() ?? [],
    });
    return allowed ? record : undefined;
  }

  private async handleTerminal(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    url: URL,
    access: RemoteAccess,
  ): Promise<void> {
    const readOnly = method === "GET" || method === "HEAD";
    const relay = this.options.terminals?.();
    const allowedMachines = this.options.terminalMachines?.() ?? [];
    if (url.pathname === REMOTE_API.terminals) {
      if (!readOnly) {
        this.sendError(response, 405, "invalid", "Method is not supported for this endpoint");
        return;
      }
      if (!relay || !this.terminalDevice(access.id, access.identity)) {
        this.sendError(response, 403, "forbidden", "This device has no terminal access");
        return;
      }
      const device = this.options.devices.get(access.id);
      const sessions = relay
        .list()
        .filter((record) => terminalAccessAllowed({ identity: false, device, record, allowedMachines }))
        .map(remoteTerminalRow);
      this.sendJson(response, 200, { sessions });
      return;
    }
    const match = /^\/api\/terminals\/([^/]+)\/(screen|stream|input)$/u.exec(url.pathname);
    const sessionId = match ? safeDecode(match[1]) : undefined;
    // Only an ID as the store mints it reaches the store: an encoded slash or dot stops here.
    if (!match || sessionId === undefined || !isTerminalRouteId(sessionId)) {
      this.sendError(response, 404, "not-found", "Unknown endpoint");
      return;
    }
    // One answer for "not yours" and "not there", so a device cannot probe which sessions exist.
    const record = this.terminalAccess(access, sessionId);
    if (!record || !relay) {
      this.sendError(response, 403, "forbidden", "This terminal is not available on this device");
      return;
    }
    const leaf = match[2];
    // a HEAD must neither open an attach nor read a screen over the mesh: the stream and the screen are GET
    // only, the input POST only
    const methodFits = leaf === "input" ? method === "POST" : method === "GET";
    if (!methodFits) {
      this.sendError(response, 405, "invalid", "Method is not supported for this endpoint");
      return;
    }
    if (leaf === "screen") await this.handleTerminalScreen(response, url, access, relay, record);
    else if (leaf === "stream") await this.handleTerminalStream(request, response, access, relay, record);
    else await this.handleTerminalInput(request, response, access, record);
  }

  /** Live terminal views (mobile M4), by attach ID. Each is one passive attach and one SSE response. */
  private readonly terminalStreams = new Map<string, TerminalStream>();
  /** What each device typed into each terminal in the current second: `deviceId\nsessionId` → window. */
  private readonly terminalInputRates = new Map<string, { windowStart: number; bytes: number; requests: number }>();

  /** Closes every live view whose device, session or computer no longer passes the gate. */
  revalidateTerminalStreams(deviceId?: string): void {
    for (const stream of [...this.terminalStreams.values()]) {
      if (deviceId !== undefined && stream.deviceId !== deviceId) continue;
      const access: RemoteAccess = { id: stream.deviceId, name: stream.deviceName, permission: "control", identity: false };
      if (!this.terminalAccess(access, stream.sessionId)) this.closeTerminalStream(stream, "access-removed");
    }
  }

  /** Live terminal views open now; exposed so tests can see one close. */
  get terminalStreamCount(): number {
    return this.terminalStreams.size;
  }

  /**
   * GET /api/terminals/:id/stream: one passive attach as an event stream. The first frame is `hello` with the
   * attach ID and the terminal's size; then `output`, and `exit` or `closed` at the end. Nothing is kept for a
   * reconnect: attaching again is a new attach, and hc replays the history itself.
   */
  private async handleTerminalStream(
    request: IncomingMessage,
    response: ServerResponse,
    access: RemoteAccess,
    relay: RemoteTerminalRelay,
    record: TerminalSessionRecord,
  ): Promise<void> {
    const mine = [...this.terminalStreams.values()].filter((stream) => stream.deviceId === access.id).length;
    if (mine >= TERMINAL_STREAMS_PER_DEVICE || this.terminalStreams.size >= TERMINAL_STREAMS_TOTAL) {
      this.sendError(response, 429, "rate-limited", "Too many live terminal views are open");
      return;
    }
    const stream: TerminalStream = {
      attachId: randomUUID(),
      deviceId: access.id,
      deviceName: access.name,
      sessionId: record.id,
      machineId: record.machineId ?? "",
      response,
      early: [],
      ready: false,
      lastSeq: 0,
      bytesIn: 0,
      bytesOut: 0,
      openedAt: this.now(),
      closed: false,
    };
    // the slot is taken before the attach is awaited, so two requests at once cannot both pass the limit
    this.terminalStreams.set(stream.attachId, stream);
    const leave = (): void => this.closeTerminalStream(stream, "client-closed");
    request.on("close", leave);
    response.on("close", leave);
    response.on("error", leave);
    let attachment: RemoteTerminalAttachment;
    try {
      attachment = await relay.attach(record, {
        onData: (data) => this.terminalOutput(stream, data),
        onExit: (end) => this.terminalExit(stream, end),
      });
    } catch (error) {
      stream.closed = true;
      this.terminalStreams.delete(stream.attachId);
      if (error instanceof TerminalNotOpenError) this.sendError(response, 409, "conflict", error.message);
      else if (error instanceof TerminalGoneError) this.sendError(response, 410, "gone", error.message);
      else {
        this.log(`remote terminal attach failed (${access.name}): ${describeError(error)}`);
        this.sendError(response, 502, "unavailable", "The other computer did not answer");
      }
      return;
    }
    // the phone left, or lost access, while the attach was being made
    if (stream.closed) {
      attachment.detach();
      return;
    }
    stream.attachment = attachment;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    this.writeTerminalFrame(stream, "hello", { attachId: stream.attachId, cols: attachment.cols, rows: attachment.rows });
    stream.ready = true;
    this.log(
      `remote terminal attach opened: ${stream.deviceName} (${stream.deviceId}) session ${stream.sessionId} on ${stream.machineId} at ${new Date(stream.openedAt).toISOString()}`,
    );
    for (const data of stream.early.splice(0)) this.terminalOutput(stream, data);
    if (stream.pendingExit) this.terminalExit(stream, stream.pendingExit);
  }

  private terminalOutput(stream: TerminalStream, data: string): void {
    if (stream.closed) return;
    if (!stream.ready) {
      stream.early.push(data);
      return;
    }
    stream.bytesOut += data.length;
    if (!this.writeTerminalFrame(stream, "output", { d: data })) {
      this.closeTerminalStream(stream, "write-failed");
      return;
    }
    // A terminal's bytes are never dropped (the screen would be wrong from then on): a full queue holds hc's
    // credit back until the socket drains, and a phone that stays blocked is let go by the heartbeat.
    const { response } = stream;
    if (stream.blockedSince === undefined && response.writableLength > MAX_STREAM_BUFFER_BYTES) {
      stream.blockedSince = this.now();
      stream.attachment?.pause();
      response.once("drain", () => {
        if (stream.closed) return;
        stream.blockedSince = undefined;
        stream.attachment?.resume();
      });
    }
  }

  private terminalExit(stream: TerminalStream, end: RemoteTerminalEnd): void {
    if (stream.closed) return;
    if (!stream.ready) {
      stream.pendingExit = end;
      return;
    }
    this.writeTerminalFrame(stream, "exit", end);
    this.closeTerminalStream(stream, end.disconnected ? "disconnected" : "exited");
  }

  private writeTerminalFrame(stream: TerminalStream, name: string, payload: unknown): boolean {
    const { response } = stream;
    try {
      if (response.writableEnded || response.destroyed) return false;
      response.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
      return true;
    } catch {
      return false;
    }
  }

  private closeTerminalStream(stream: TerminalStream, reason: string): void {
    if (stream.closed) return;
    stream.closed = true;
    this.terminalStreams.delete(stream.attachId);
    stream.attachment?.detach();
    const { response } = stream;
    if (response.headersSent) {
      this.writeTerminalFrame(stream, "closed", { reason });
      if (!response.writableEnded && !response.destroyed) response.end();
    } else if (reason === "access-removed") {
      this.sendError(response, 403, "forbidden", "This terminal is not available on this device");
    } else if (reason === "server-stopped") {
      this.sendError(response, 503, "unavailable", "The host is stopping");
    }
    // the audit trail: who watched which terminal, when and how much, never what was typed or shown
    if (stream.ready)
      this.log(
        `remote terminal attach closed: ${stream.deviceName} (${stream.deviceId}) session ${stream.sessionId} on ${stream.machineId}, ${reason}, in ${stream.bytesIn} chars, out ${stream.bytesOut} chars, ${Math.round((this.now() - stream.openedAt) / 1000)}s`,
      );
  }

  private beatTerminalStreams(): void {
    for (const stream of [...this.terminalStreams.values()]) {
      if (!stream.ready) continue;
      if (stream.blockedSince !== undefined) {
        if (this.now() - stream.blockedSince > this.stalledStreamMs) this.closeTerminalStream(stream, "stalled");
        continue;
      }
      try {
        stream.response.write(": ping\n\n");
      } catch {
        this.closeTerminalStream(stream, "write-failed");
      }
    }
  }

  /**
   * POST /api/terminals/:id/input `{attachId, seq, data}`: typing into a live view.
   *
   * No operation receipt (a key a second is not an instruction to replay); the attach's own sequence instead:
   * `seq` one past the last applied is typed, an older or equal one is answered as already done, and one that
   * skips ahead means something went missing, so the view closes and the phone attaches again. Nothing here
   * ever types a request twice, and the phone never sends an unanswered one again.
   */
  private async handleTerminalInput(
    request: IncomingMessage,
    response: ServerResponse,
    access: RemoteAccess,
    record: TerminalSessionRecord,
  ): Promise<void> {
    // handle() already refuses a write without an allowed Origin; said again where typing is at stake
    if (typeof request.headers.origin !== "string" || !request.headers.origin) {
      this.sendError(response, 403, "forbidden", "Unexpected origin");
      return;
    }
    const body = await this.readJsonBody(request, response, TERMINAL_INPUT_MAX_BODY_BYTES);
    if (body === undefined) return;
    const input = terminalInputBody(body);
    if (!input) {
      this.sendError(response, 400, "invalid", "An input needs attachId, seq and data");
      return;
    }
    const stream = this.terminalStreams.get(input.attachId);
    if (!stream || stream.closed || !stream.attachment || stream.deviceId !== access.id || stream.sessionId !== record.id) {
      this.sendError(response, 409, "conflict", "This live view has closed; attach again");
      return;
    }
    if (input.seq <= stream.lastSeq) {
      this.sendJson(response, 200, { applied: false, seq: stream.lastSeq });
      return;
    }
    if (stream.applying) {
      if (stream.applying.seq === input.seq) {
        const outcome = await stream.applying.done;
        this.sendJson(response, outcome.status, outcome.body);
      } else this.sendError(response, 429, "rate-limited", "One input at a time");
      return;
    }
    if (input.seq !== stream.lastSeq + 1) {
      this.closeTerminalStream(stream, "sequence-gap");
      this.sendError(response, 409, "conflict", "Input arrived out of order; attach again");
      return;
    }
    if (!this.takeInputBudget(stream, input.data.length)) {
      this.sendError(response, 429, "rate-limited", "Typing too fast for this terminal");
      return;
    }
    const attachment = stream.attachment;
    const done = (async (): Promise<{ status: number; body: unknown }> => {
      try {
        await attachment.write(input.data);
        stream.lastSeq = input.seq;
        stream.bytesIn += input.data.length;
        return { status: 200, body: { applied: true, seq: input.seq } };
      } catch (raw) {
        const error = goneOr(raw);
        if (error instanceof TerminalResizedError) {
          this.closeTerminalStream(stream, "resized");
          return { status: 409, body: { error: { code: "conflict", message: error.message } } };
        }
        if (error instanceof TerminalGoneError) {
          this.closeTerminalStream(stream, "exited");
          return { status: 410, body: { error: { code: "gone", message: error.message } } };
        }
        this.log(`remote terminal input failed (${access.name}): ${describeError(error)}`);
        this.closeTerminalStream(stream, "input-failed");
        return { status: 502, body: { error: { code: "unavailable", message: "The other computer did not answer" } } };
      }
    })();
    stream.applying = { seq: input.seq, done };
    const outcome = await done;
    stream.applying = undefined;
    this.sendJson(response, outcome.status, outcome.body);
  }

  /** Counts one input against what this device may type into this terminal per second; false when over. */
  private takeInputBudget(stream: TerminalStream, length: number): boolean {
    const key = `${stream.deviceId}\n${stream.sessionId}`;
    const now = this.now();
    let window = this.terminalInputRates.get(key);
    if (!window || now - window.windowStart >= 1000) {
      window = { windowStart: now, bytes: 0, requests: 0 };
      this.terminalInputRates.set(key, window);
      // windows of devices that stopped typing go with the next new one
      for (const [other, value] of this.terminalInputRates)
        if (now - value.windowStart >= 1000 && other !== key) this.terminalInputRates.delete(other);
    }
    if (window.requests + 1 > TERMINAL_INPUT_REQUESTS_PER_SECOND || window.bytes + length > TERMINAL_INPUT_CHARS_PER_SECOND)
      return false;
    window.requests += 1;
    window.bytes += length;
    return true;
  }

  /** One screen read at a time per device: a refresh button held down must not queue reads on the mesh link. */
  private readonly terminalReads = new Set<string>();

  private async handleTerminalScreen(
    response: ServerResponse,
    url: URL,
    access: RemoteAccess,
    relay: RemoteTerminalRelay,
    record: TerminalSessionRecord,
  ): Promise<void> {
    let lines = REMOTE_TERMINAL_SCREEN_DEFAULT_LINES;
    for (const [key, value] of url.searchParams) {
      const parsed = /^\d{1,4}$/u.test(value) ? Number(value) : Number.NaN;
      if (key !== "lines" || !Number.isInteger(parsed) || parsed < 0 || parsed > REMOTE_TERMINAL_SCREEN_MAX_LINES) {
        this.sendError(response, 400, "invalid", `lines must be 0 to ${REMOTE_TERMINAL_SCREEN_MAX_LINES}`);
        return;
      }
      lines = parsed;
    }
    if (this.terminalReads.has(access.id)) {
      this.sendError(response, 429, "rate-limited", "A screen read is already running");
      return;
    }
    this.terminalReads.add(access.id);
    try {
      const screen = await relay.readScreen(record, lines);
      // the read took a trip to the other computer; access taken away meanwhile (the device's terminal flag, its
      // permission, the computer's switch) must not still hand the screen over
      if (!this.terminalAccess(access, record.id)) {
        this.sendError(response, 403, "forbidden", "This terminal is not available on this device");
        return;
      }
      this.log(
        `remote terminal screen read: ${access.name} (${access.id}) session ${record.id} on ${record.machineId ?? "?"}, ${screen.text.length} chars`,
      );
      this.sendJson(response, 200, {
        screen: { text: screen.text, complete: screen.complete, at: new Date(this.now()).toISOString() },
      });
    } catch (error) {
      if (error instanceof TerminalNotOpenError) this.sendError(response, 409, "conflict", error.message);
      else if (error instanceof TerminalGoneError) this.sendError(response, 410, "gone", error.message);
      else {
        this.log(`remote terminal read failed (${access.name}): ${describeError(error)}`);
        this.sendError(response, 502, "unavailable", "The other computer did not answer");
      }
    } finally {
      this.terminalReads.delete(access.id);
    }
  }

  private applySecurityHeaders(response: ServerResponse): void {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "no-referrer");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    response.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    response.setHeader("Permissions-Policy", "geolocation=(), camera=(), microphone=()");
  }

  private hostAllowed(request: IncomingMessage): boolean {
    const host = request.headers.host;
    if (typeof host !== "string" || !host) return false;
    const name = hostnameOf(host);
    return this.options.allowedHosts().some((allowed) => allowed.toLowerCase() === name);
  }

  private originAllowed(request: IncomingMessage, method: string): boolean {
    const origin = request.headers.origin;
    if (typeof origin !== "string" || !origin) return method === "GET" || method === "HEAD";
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      return false;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const normalized = `${parsed.protocol}//${parsed.host}`;
    if (this.options.allowedOrigins().some((allowed) => allowed === normalized)) return true;
    return this.options.allowedHosts().some((allowed) => allowed === parsed.hostname.toLowerCase());
  }

  /**
   * Who is asking, and what they may do.
   *
   * A device token is the ordinary answer. Without one, the request may still be the
   * owner arriving from their own tailnet device: `tailscale serve` reaches this
   * loopback server on the peer's behalf and stamps what it knows about that peer on
   * the request. Everything else is refused.
   */
  private async authorize(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<RemoteAccess | undefined> {
    const header = request.headers.authorization;
    if (typeof header === "string" && header.startsWith("Bearer ")) {
      const token = header.slice("Bearer ".length).trim();
      const result = this.options.devices.authenticate(token, {
        address: reportedAddress(request),
      });
      if ("failure" in result) {
        // One message for every rejection: a wrong token and a revoked one are the
        // same answer, so a caller cannot probe which device IDs exist.
        this.sendError(response, 401, "revoked", "This device is not authorized; pair it again");
        return undefined;
      }
      return {
        id: result.device.id,
        name: result.device.name,
        permission: result.device.permission,
        identity: false,
      };
    }
    const owner = await this.ownerAccess(request);
    if (owner) return owner;
    this.sendError(response, 401, "unauthorized", "A device token is required");
    return undefined;
  }

  /**
   * The owner's own device, or undefined when the request does not prove it.
   *
   * Every condition is Serve's fingerprint rather than the caller's word: the
   * connection comes from the local tailscaled, Funnel is not in play, Serve's own
   * identity header names a login, the one address it replaced X-Forwarded-For with
   * is on the tailnet, and that login is this machine's own. A local process that
   * forges all four is already the owner.
   */
  private async ownerAccess(request: IncomingMessage): Promise<RemoteAccess | undefined> {
    // Cheap checks first: a stranger's request must not spawn `tailscale status`.
    if (!isLoopbackAddress(clientAddress(request))) return undefined;
    if (request.headers["tailscale-funnel-request"] !== undefined) return undefined;
    const login = headerText(request.headers["tailscale-user-login"]);
    if (!login) return undefined;
    const forwarded = singleForwardedAddress(request.headers["x-forwarded-for"]);
    if (!forwarded || !isTailnetAddress(forwarded)) return undefined;
    const identity = await this.options.identity?.().catch(() => undefined);
    if (!identity) return undefined;
    if (login.toLowerCase() !== identity.login.toLowerCase()) return undefined;
    return {
      id: `tailscale:${login.toLowerCase()}`,
      name: `${login} · Tailscale`,
      permission: "control",
      identity: true,
    };
  }

  private async handlePair(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
  ): Promise<void> {
    if (method !== "POST") {
      this.sendError(response, 405, "invalid", "Pairing uses POST");
      return;
    }
    const body = await this.readJsonBody(request, response);
    if (body === undefined) return;
    const address = reportedAddress(request);
    const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
    const name = typeof body === "object" && body !== null ? (body as { deviceName?: unknown }).deviceName : undefined;
    const consumed = this.options.devices.consumePairingCode(
      typeof code === "string" ? code : "",
      address,
    );
    if (!consumed.ok) {
      if (consumed.reason === "rate-limited") {
        this.sendError(response, 429, "rate-limited", "Too many pairing attempts; wait a moment");
        return;
      }
      this.sendError(response, 401, "unauthorized", "The pairing code is not valid or has expired");
      return;
    }
    if (typeof name !== "string" || !name.trim()) {
      this.sendError(response, 400, "invalid", "A device name is required");
      return;
    }
    try {
      const created = this.options.devices.add({
        name,
        permission: consumed.permission,
        clientAddress: address,
      });
      this.log(`remote device paired: ${created.device.name} (${created.device.permission})`);
      this.sendJson(response, 200, {
        deviceId: created.device.id,
        token: created.token,
        device: {
          id: created.device.id,
          name: created.device.name,
          permission: created.device.permission,
          via: "device",
        } satisfies RemoteDeviceIdentity,
        server: {
          version: this.options.version,
          workspace: this.options.workspace,
          protocol: REMOTE_PROTOCOL_VERSION,
        },
      });
    } catch (error) {
      this.sendError(response, 400, "invalid", describeError(error));
    }
  }

  private async handleState(response: ServerResponse, access: RemoteAccess): Promise<void> {
    const snapshot = (await runRemoteOperation(this.options.host, "state", {}, undefined)) as {
      connection: unknown;
      sessions: unknown;
    };
    this.sendJson(response, 200, {
      connection: snapshot.connection,
      sessions: snapshot.sessions,
      device: identityOf(access),
      server: {
        version: this.options.version,
        time: new Date(this.now()).toISOString(),
        workspace: this.options.workspace,
        protocol: REMOTE_PROTOCOL_VERSION,
      },
    });
  }

  private handleEvents(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    access: RemoteAccess,
  ): void {
    const since = Number.parseInt(url.searchParams.get("since") ?? "", 10);
    const wantsReplay = Number.isFinite(since) && since >= 0;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.write(`retry: ${STREAM_RETRY_MS}\n\n`);
    const client: StreamClient = {
      id: this.nextStreamId++,
      deviceId: access.id,
      response,
      cursor: this.sequence,
      hello: access,
    };
    this.streams.set(client.id, client);
    const cleanup = (): void => {
      this.streams.delete(client.id);
    };
    request.on("close", cleanup);
    response.on("close", cleanup);
    response.on("error", cleanup);
    if (wantsReplay) {
      const oldest = this.buffer[0]?.seq ?? this.sequence + 1;
      // A cursor beyond this process's head can only come from an earlier server
      // instance. Its event log is gone, so replay is impossible -- tell the client
      // to take a fresh snapshot instead of silently sending nothing.
      if (since > this.sequence || since + 1 < oldest) {
        const notice: RemoteResyncFrame = {
          seq: this.sequence,
          resync: true,
          reason: "the event buffer no longer covers the requested position",
        };
        if (!this.writeFrame(response, "resync", notice)) {
          this.dropStream(client);
          return;
        }
      } else {
        // The pump replays every buffered event after the cursor, then the hello.
        client.cursor = since;
      }
    }
    this.pump(client);
  }

  private sendHello(response: ServerResponse, access: RemoteAccess): void {
    const body = JSON.stringify({
      seq: this.sequence,
      instance: this.instance,
      device: identityOf(access),
      server: {
        version: this.options.version,
        workspace: this.options.workspace,
        protocol: REMOTE_PROTOCOL_VERSION,
        time: new Date(this.now()).toISOString(),
      },
    });
    response.write(`event: hello\ndata: ${body}\n\n`);
  }

  private handleOperationLookup(
    response: ServerResponse,
    access: RemoteAccess,
    operationId: string,
  ): void {
    if (!isRemoteOperationId(operationId)) {
      this.sendError(response, 400, "invalid", "Operation ID is invalid");
      return;
    }
    const outcome = this.operationLog.get(`${access.id}:${operationId}`);
    if (!outcome) {
      this.sendError(response, 404, "not-found", "No outcome recorded for that operation");
      return;
    }
    this.sendJson(response, 200, outcome);
  }

  /**
   * Baseline for one device's delta read.
   *
   * A different session (or a device the server has not served yet) starts from
   * `full`; only the session this device read last can be diffed.
   */
  private transcriptContext(
    access: RemoteAccess,
    sessionId: string,
  ): RemoteTranscriptContext {
    const baseline = this.transcriptBaselines.get(access.id);
    return {
      baseline:
        baseline?.sessionId === sessionId ? baseline.items : undefined,
      remember: (items) => {
        this.transcriptBaselines.delete(access.id);
        this.transcriptBaselines.set(access.id, {
          sessionId,
          items: [...items],
        });
        while (this.transcriptBaselines.size > MAX_TRANSCRIPT_BASELINES) {
          const oldest = this.transcriptBaselines.keys().next();
          if (oldest.done) break;
          this.transcriptBaselines.delete(oldest.value);
        }
      },
    };
  }

  private async runRead(
    response: ServerResponse,
    access: RemoteAccess,
    operation: RemoteOperationName,
    params: RemoteOperationParams,
  ): Promise<void> {
    try {
      validateRouteParams(params);
    } catch (error) {
      this.sendError(response, 400, "invalid", describeError(error));
      return;
    }
    try {
      const transcript =
        params.sessionId !== undefined &&
        (operation === "transcript" || operation === "transcript-changes")
          ? this.transcriptContext(access, params.sessionId)
          : undefined;
      const result = await runRemoteOperation(
        this.options.host,
        operation,
        params,
        undefined,
        transcript,
        this.operationContext,
      );
      this.sendJson(response, 200, { result });
    } catch (error) {
      // The request was well-formed; the host could not answer. Reporting that as
      // a success with an error field would let a client render stale state as if
      // it were live.
      this.log(`remote read failed (${access.name}): ${describeError(error)}`);
      this.sendError(response, 502, "unavailable", describeError(error));
    }
  }

  private async runControl(
    request: IncomingMessage,
    response: ServerResponse,
    access: RemoteAccess,
    operation: RemoteOperationName,
    params: RemoteOperationParams,
  ): Promise<void> {
    const body = await this.readJsonBody(request, response);
    if (body === undefined) return;
    const operationId =
      typeof body === "object" && body !== null ? (body as { operationId?: unknown }).operationId : undefined;
    if (!isRemoteOperationId(operationId)) {
      this.sendError(response, 400, "invalid", "A control request must carry an operation ID");
      return;
    }
    const key = `${access.id}:${operationId}`;
    const previous = this.operationLog.get(key);
    if (previous) {
      this.sendJson(response, 200, previous);
      return;
    }
    // An operation ID identifies one logical instruction for this device. A
    // concurrent request that reuses it joins the first run whatever its route or
    // payload says; the first request wins and the duplicate only receives its
    // outcome. Executing the second would apply an instruction whose ID the host
    // has already seen, which is the duplicate run this booking exists to prevent.
    const pending = this.inFlightOperations.get(key);
    if (pending) {
      this.sendJson(response, 200, await pending);
      return;
    }
    if (this.inFlightOperations.size >= OPERATION_LOG_LIMIT) {
      this.sendError(response, 503, "unavailable", "Too many control operations are in flight");
      return;
    }
    const running = this.executeControl(key, operationId, operation, params, body, access);
    this.inFlightOperations.set(key, running);
    try {
      this.sendJson(response, 200, await running);
    } finally {
      if (this.inFlightOperations.get(key) === running)
        this.inFlightOperations.delete(key);
    }
  }

  private async executeControl(
    key: string,
    operationId: string,
    operation: RemoteOperationName,
    params: RemoteOperationParams,
    body: unknown,
    access: RemoteAccess,
  ): Promise<RemoteOperationOutcome> {
    // A new session costs a process and model time: one device starts only so many a minute (design
    // M5). The start is booked once the host has checked the request, so a refused folder or a full
    // host costs nothing; a repeat of an ID already run was answered above and is not counted again.
    const context: RemoteOperationContext =
      operation === "create-session"
        ? { ...this.operationContext, admitCreation: () => this.creationLimiter.book(access.id) }
        : this.operationContext;
    let outcome: RemoteOperationOutcome;
    try {
      const result = await runRemoteOperation(
        this.options.host,
        operation,
        params,
        body,
        undefined,
        context,
      );
      outcome = {
        operationId,
        state: "completed",
        result: result ?? null,
        at: new Date(this.now()).toISOString(),
      };
    } catch (error) {
      outcome = {
        operationId,
        state: "failed",
        message: describeError(error),
        at: new Date(this.now()).toISOString(),
      };
    }
    const receipt = this.operationLog.set(key, outcome);
    await this.persistReceipt(receipt);
    return outcome;
  }

  /**
   * Writes the outcome where a restart can read it, before the response goes out.
   *
   * The write is awaited so a client that retries only after losing this answer
   * cannot outrun the receipt. A failed write is logged, not turned into a failed
   * operation: the command did run, and the user needs its outcome.
   */
  private async persistReceipt(receipt: RemoteOperationReceipt): Promise<void> {
    const written = this.receiptQueue.then(() => this.writeReceipt(receipt));
    // A failed write is already logged inside; the queue must keep moving.
    this.receiptQueue = written.catch(() => undefined);
    await written;
  }

  private async writeReceipt(receipt: RemoteOperationReceipt): Promise<void> {
    const receipts = this.options.receipts;
    if (!receipts) return;
    try {
      await receipts.append(receipt);
    } catch (error) {
      this.log(`remote operation receipt was not saved: ${describeError(error)}`);
      return;
    }
    this.receiptAppends += 1;
    if (this.receiptAppends < OPERATION_LOG_LIMIT) return;
    this.receiptAppends = 0;
    // Compacted from the same serialized queue, so an append cannot land in the
    // file this rewrite is replacing.
    await receipts
      .compact(this.operationLog.snapshot())
      .catch((error: unknown) => {
        this.log(
          `remote operation receipts could not be compacted: ${describeError(error)}`,
        );
      });
  }

  /**
   * Web Push registration (#305): the host's public key, and one device's
   * subscription added or dropped.
   *
   * Notices are a read, so a view-only device may subscribe. The owner's tailnet
   * identity may not: it stands for every device of that login, so it can be
   * neither revoked nor cleaned up as one, and a phone it let in would keep
   * receiving after the owner meant to shut it out. Pairing with a code fixes that.
   */
  private async handlePush(
    request: IncomingMessage,
    response: ServerResponse,
    method: string,
    pathname: string,
    access: RemoteAccess,
  ): Promise<void> {
    const push = this.options.push;
    if (!push || (pathname !== REMOTE_PUSH_API.publicKey && pathname !== REMOTE_PUSH_API.subscribe)) {
      this.sendError(response, 404, "not-found", "Unknown endpoint");
      return;
    }
    if (access.identity) {
      this.sendError(response, 403, "forbidden", "Pair this device with a code to receive notifications");
      return;
    }
    if (pathname === REMOTE_PUSH_API.publicKey) {
      if (method !== "GET" && method !== "HEAD") {
        this.sendError(response, 405, "invalid", "Method is not supported for this endpoint");
        return;
      }
      this.sendJson(response, 200, { publicKey: push.publicKey() });
      return;
    }
    if (method !== "POST" && method !== "DELETE") {
      this.sendError(response, 405, "invalid", "Method is not supported for this endpoint");
      return;
    }
    const body = await this.readJsonBody(request, response);
    if (body === undefined) return;
    // The body took time to arrive; a device revoked meanwhile must not leave a subscription behind.
    if (!this.options.devices.get(access.id)) {
      this.sendError(response, 401, "revoked", "This device is not authorized; pair it again");
      return;
    }
    try {
      if (method === "POST") push.subscribe(access.id, body);
      else push.unsubscribe(access.id, body);
    } catch (error) {
      // the store's own failure can name its file on this Mac: the reason goes to the log, a fixed answer to the phone
      this.log(`remote push ${method === "POST" ? "subscription" : "unsubscription"} refused (${access.name}): ${describeError(error)}`);
      this.sendError(
        response,
        400,
        "invalid",
        method === "POST" ? "This notification subscription was not accepted" : "This notification subscription could not be removed",
      );
      return;
    }
    this.sendJson(response, 204, undefined);
  }

  private async readJsonBody(
    request: IncomingMessage,
    response: ServerResponse,
    limit = MAX_BODY_BYTES,
  ): Promise<unknown | undefined> {
    const declared = Number.parseInt(String(request.headers["content-length"] ?? ""), 10);
    if (Number.isFinite(declared) && declared > limit) {
      this.sendError(response, 413, "invalid", "Request body is too large");
      return undefined;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for await (const chunk of request) {
        const buffer = chunk as Buffer;
        size += buffer.byteLength;
        if (size > limit) {
          this.sendError(response, 413, "invalid", "Request body is too large");
          request.destroy();
          return undefined;
        }
        chunks.push(buffer);
      }
    } catch {
      this.sendError(response, 400, "invalid", "Request body could not be read");
      return undefined;
    }
    if (!chunks.length) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      this.sendError(response, 400, "invalid", "Request body must be JSON");
      return undefined;
    }
  }

  private serveStatic(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    method: string,
  ): void {
    if (method !== "GET" && method !== "HEAD") {
      this.sendError(response, 405, "invalid", "Only GET is supported here");
      return;
    }
    const decoded = safeDecode(pathname);
    if (decoded === undefined) {
      this.sendError(response, 400, "invalid", "Bad path");
      return;
    }
    const root = path.resolve(this.options.webRoot);
    const candidate = path.resolve(root, `.${decoded}`);
    const insideRoot = candidate === root || candidate.startsWith(`${root}${path.sep}`);
    if (!insideRoot) {
      this.sendError(response, 404, "not-found", "Unknown path");
      return;
    }
    if (hasFileExtension(decoded)) {
      // A missing asset must not answer with the HTML shell: the browser would
      // then report the module it asked for as the wrong content type.
      if (!isFile(candidate)) {
        this.sendError(response, 404, "not-found", "Unknown asset");
        return;
      }
      this.sendFile(response, candidate, method);
      return;
    }
    const shell = path.join(root, "index.web.html");
    if (!isFile(shell)) {
      this.sendError(response, 404, "not-found", "The remote client is not built");
      return;
    }
    this.sendFile(response, shell, method);
  }

  private sendFile(response: ServerResponse, filePath: string, method: string): void {
    const extension = path.extname(filePath).toLowerCase();
    const name = path.basename(filePath);
    const immutable =
      path.basename(path.dirname(filePath)) === "assets" ||
      /-[A-Za-z0-9_]{8,}\./u.test(name);
    response.writeHead(200, {
      "Content-Type": CONTENT_TYPES[extension] ?? "application/octet-stream",
      "Content-Length": statSync(filePath).size,
      // Hashed app assets may be cached hard; the shell and the service worker
      // must be revalidated so a stale client cannot pin an old protocol.
      "Cache-Control": name === "index.web.html" ? "no-store" : immutable ? "public, max-age=31536000, immutable" : "no-cache",
    });
    if (method === "HEAD") {
      response.end();
      return;
    }
    const stream = createReadStream(filePath);
    stream.on("error", () => response.end());
    stream.pipe(response);
  }

  private sendJson(
    response: ServerResponse,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void {
    if (response.writableEnded) return;
    const payload = body === undefined ? "" : `${JSON.stringify(body)}\n`;
    response.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(payload),
      ...headers,
    });
    response.end(payload);
  }

  private sendError(
    response: ServerResponse,
    status: number,
    code: RemoteErrorCode,
    message: string,
  ): void {
    this.sendJson(response, status, { error: { code, message } });
  }
}

/** How much unwritten data one device stream queues before delivery waits for a drain. */
const MAX_STREAM_BUFFER_BYTES = 1024 * 1024;
/** How long a device may stay blocked on a full queue before its stream is dropped. */
const STALLED_STREAM_MS = 30_000;
/** A device only safety-nets the conversation it is showing; older baselines are dead weight. */
const MAX_TRANSCRIPT_BASELINES = 16;
/** The history a screen read brings when the phone names no length. */
const REMOTE_TERMINAL_SCREEN_DEFAULT_LINES = 200;
/** Live terminal views (mobile M4) one device may hold at once, and the host in all. */
const TERMINAL_STREAMS_PER_DEVICE = 2;
const TERMINAL_STREAMS_TOTAL = 8;
/** One input request's body; a paste larger than this is refused rather than split by the host. */
const TERMINAL_INPUT_MAX_BODY_BYTES = 64 * 1024;
/** What one device may type into one terminal per second. */
const TERMINAL_INPUT_CHARS_PER_SECOND = 64 * 1024;
const TERMINAL_INPUT_REQUESTS_PER_SECOND = 40;
const ATTACH_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** One live terminal view: a passive attach and the phone's event stream for it. */
interface TerminalStream {
  attachId: string;
  deviceId: string;
  deviceName: string;
  sessionId: string;
  machineId: string;
  response: ServerResponse;
  attachment?: RemoteTerminalAttachment;
  /** Output that came before the hello went out; written right after it. */
  early: string[];
  /** An end that came before the hello went out. */
  pendingExit?: RemoteTerminalEnd;
  ready: boolean;
  /** The last input sequence typed. */
  lastSeq: number;
  /** The input being typed now, so its repeat waits for the same answer. */
  applying?: { seq: number; done: Promise<{ status: number; body: unknown }> };
  bytesIn: number;
  bytesOut: number;
  openedAt: number;
  blockedSince?: number;
  closed: boolean;
}

function terminalInputBody(body: unknown): { attachId: string; seq: number; data: string } | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const { attachId, seq, data } = body as { attachId?: unknown; seq?: unknown; data?: unknown };
  if (typeof attachId !== "string" || !ATTACH_ID.test(attachId)) return undefined;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return undefined;
  if (typeof data !== "string" || data.length === 0 || data.length > TERMINAL_INPUT_MAX_BODY_BYTES) return undefined;
  return { attachId, seq, data };
}

const READ_OPERATIONS = new Set<RemoteOperationName>([
  "state",
  "history-sessions",
  "transcript",
  "transcript-page",
  "transcript-changes",
  "transcript-revision",
  "context",
  "queued",
  "goal",
  "subagents",
  "git-status",
  "diff",
  "artifact",
  "usage",
  "pending-questions",
  // Session management (design M5)
  "session-roots",
  "session-config",
  // Files and search (design M6); reading a file's contents is a GET that needs control.
  "workspace-files",
  "session-files",
  "session-file",
  "search",
]);

function isReadOperation(operation: RemoteOperationName): boolean {
  return READ_OPERATIONS.has(operation);
}

interface MatchedRoute {
  operation: RemoteOperationName;
  params: RemoteOperationParams;
}

const SESSION_ROUTES: Record<string, RemoteOperationName> = {
  transcript: "transcript",
  "transcript-page": "transcript-page",
  "transcript-changes": "transcript-changes",
  "transcript-revision": "transcript-revision",
  context: "context",
  queued: "queued",
  goal: "goal",
  subagents: "subagents",
  "git-status": "git-status",
  diff: "diff",
  messages: "send-message",
  steer: "steer",
  "follow-ups": "queue-follow-up",
  "follow-ups/flush": "flush-follow-ups",
  suggestion: "suggest-next-input",
  cancel: "cancel-run",
  read: "mark-read",
  // Session management (design M5)
  rename: "rename-session",
  "config-options": "session-config",
  config: "set-session-config",
  // Files and search (design M6)
  "workspace-files": "workspace-files",
  files: "session-files",
  file: "session-file",
};

function matchOperationRoute(pathname: string): MatchedRoute | undefined {
  if (pathname === REMOTE_API.historySessions) return { operation: "history-sessions", params: {} };
  if (pathname === REMOTE_API.usage) return { operation: "usage", params: {} };
  // Session management (design M5): a new session is a POST to the session collection.
  if (pathname === REMOTE_API.sessions) return { operation: "create-session", params: {} };
  if (pathname === REMOTE_API.sessionRoots) return { operation: "session-roots", params: {} };
  // Files and search (design M6)
  if (pathname === REMOTE_API.search) return { operation: "search", params: {} };
  const questionList = /^\/api\/sessions\/([^/]+)\/questions$/u.exec(pathname);
  if (questionList)
    return {
      operation: "pending-questions",
      params: { sessionId: decodeURIComponent(questionList[1]) },
    };
  const questionAnswer = /^\/api\/sessions\/([^/]+)\/questions\/([^/]+)\/answer$/u.exec(pathname);
  if (questionAnswer)
    return {
      operation: "answer-question",
      params: {
        sessionId: decodeURIComponent(questionAnswer[1]),
        gateId: decodeURIComponent(questionAnswer[2]),
      },
    };
  const artifact = /^\/api\/sessions\/([^/]+)\/artifacts\/([^/]+)$/u.exec(pathname);
  if (artifact)
    return {
      operation: "artifact",
      params: {
        sessionId: decodeURIComponent(artifact[1]),
        artifactId: decodeURIComponent(artifact[2]),
      },
    };
  const session = /^\/api\/sessions\/([^/]+)\/(.+)$/u.exec(pathname);
  if (session) {
    const leaf = session[2];
    const operation = SESSION_ROUTES[leaf];
    if (operation)
      return {
        operation,
        params: { sessionId: decodeURIComponent(session[1]) },
      };
    return undefined;
  }
  const toolCall = /^\/api\/tool-calls\/([^/]+)\/decision$/u.exec(pathname);
  if (toolCall)
    return { operation: "resolve-tool-call", params: { toolId: decodeURIComponent(toolCall[1]) } };
  return undefined;
}

function identityOf(access: RemoteAccess): RemoteDeviceIdentity {
  return {
    id: access.id,
    name: access.name,
    permission: access.permission,
    via: access.identity ? "tailscale" : "device",
  };
}

function validateRouteParams(params: RemoteOperationParams): void {
  if (params.sessionId !== undefined) requiredId(params.sessionId, "Session ID");
  if (params.toolId !== undefined) requiredId(params.toolId, "Tool call ID");
  if (params.artifactId !== undefined) requiredId(params.artifactId, "Artifact ID");
  if (params.gateId !== undefined) requiredId(params.gateId, "Question ID");
  if (params.beforeId !== undefined) validateTranscriptAnchor(params.beforeId, "beforeId");
  if (params.aroundId !== undefined) validateTranscriptAnchor(params.aroundId, "aroundId");
  if (params.beforeId !== undefined && params.aroundId !== undefined)
    throw new Error("beforeId and aroundId cannot be used together");
}

function transcriptPageQuery(
  searchParams: URLSearchParams,
): Pick<RemoteOperationParams, "beforeId" | "aroundId"> {
  const result: Pick<RemoteOperationParams, "beforeId" | "aroundId"> = {};
  for (const [key, value] of searchParams) {
    if (key !== "beforeId" && key !== "aroundId")
      throw new Error(`Unknown transcript page query parameter: ${key}`);
    if (key === "beforeId") {
      if (result.beforeId !== undefined) throw new Error("beforeId may only be specified once");
      result.beforeId = value;
    } else {
      if (result.aroundId !== undefined) throw new Error("aroundId may only be specified once");
      result.aroundId = value;
    }
  }
  if (result.beforeId !== undefined && result.aroundId !== undefined)
    throw new Error("beforeId and aroundId cannot be used together");
  return result;
}

function validateTranscriptAnchor(value: string, label: string): void {
  const anchor = requiredString(value, label);
  if (anchor !== value || value.length > 256) throw new Error(`${label} is invalid`);
}

function hostnameOf(host: string): string {
  if (host.startsWith("[")) {
    const closing = host.indexOf("]");
    return closing === -1 ? host.toLowerCase() : host.slice(1, closing).toLowerCase();
  }
  const separator = host.lastIndexOf(":");
  return (separator === -1 ? host : host.slice(0, separator)).toLowerCase();
}

function clientAddress(request: IncomingMessage): string {
  const address = request.socket.remoteAddress ?? "unknown";
  return address.startsWith("::ffff:") ? address.slice("::ffff:".length) : address;
}

/**
 * The address to report for a request.
 *
 * Everything a peer sends arrives from the local tailscaled, so the socket address
 * of a phone is loopback and says nothing. Serve replaces X-Forwarded-For with the
 * single address the peer really came from, which is the one worth recording.
 */
function reportedAddress(request: IncomingMessage): string {
  const forwarded = singleForwardedAddress(request.headers["x-forwarded-for"]);
  return forwarded && isTailnetAddress(forwarded) ? forwarded : clientAddress(request);
}

/** One address, with no proxy chain behind it, as Serve rewrites the header. */
function singleForwardedAddress(value: string | string[] | undefined): string | undefined {
  const text = headerText(value);
  if (!text || text.includes(",")) return undefined;
  return text;
}

function headerText(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value[0] : value;
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  return trimmed ? trimmed : undefined;
}

function isLoopbackAddress(address: string): boolean {
  return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
}

/** Tailscale hands out 100.64.0.0/10 and fd7a:115c:a1e0::/48, and nothing else. */
function isTailnetAddress(address: string): boolean {
  const [first, second] = address.split(".");
  if (first !== undefined && second !== undefined) {
    const a = Number(first);
    const b = Number(second);
    if (Number.isInteger(a) && Number.isInteger(b)) return a === 100 && b >= 64 && b <= 127;
  }
  const lowered = address.toLowerCase();
  return lowered === "fd7a:115c:a1e0::" || lowered.startsWith("fd7a:115c:a1e0:");
}

function hasFileExtension(filePath: string): boolean {
  return /\.[A-Za-z0-9]{1,8}$/u.test(path.basename(filePath));
}

function safeDecode(value: string): string | undefined {
  try {
    const decoded = decodeURIComponent(value);
    if (decoded.includes("\0")) return undefined;
    return decoded;
  } catch {
    return undefined;
  }
}

function isFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.trim() || "Unknown failure";
}

export type { RemotePermission };
