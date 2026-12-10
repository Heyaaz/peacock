/**
 * A self-hosted stand-in for the Doriterm E2EE relay (relay-doriface.omo.dev), meant for one tailnet: it implements the
 * relay side of the contract exactly as far as Peacock's host uplink (electron/mesh/host-uplink.ts) and its remote
 * machine client (electron/mesh/remote-machine-manager.ts) use it.
 *
 * - /v1/host/<hostId> (WebSocket): the host's uplink. The relay sends a 32-byte challenge, checks the host's answer
 *   (signPub that hashes to hostId, Ed25519 over "doriface-relay-v1" || relayOrigin || hostId || challenge), then
 *   multiplexes client sessions over it with mux frames (OPEN/DATA/CLOSE/CREDIT) and serves PAIR_SLOT registrations.
 *   A newer authenticated uplink for the same hostId replaces the older one (4409).
 * - /v1/client/<hostId>[?pair=<slot>] (WebSocket): one client session, relayed as opaque bytes. 4404 when the host is
 *   offline, 4410 for a pairing slot the host does not hold, 4429 over the contract caps.
 * - GET /v1/pair/<slot>: the typed-code lookup, JSON {hostId, noiseStaticPub, signPub[, expiresAt, slotSig]}.
 * - GET /healthz: counts, for a quick check that the relay is up.
 *
 * Not served: relay passes and proofs (v1.6; a proof in the query is ignored and the host never asks without a PASS),
 * the /v1/restore route, and sending BATCH frames (a host that dials ?batch=1 may still send them). State lives in
 * memory; after a restart hosts redial and re-register their pairing slot on their own.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { hostIdOf } from "../../electron/doriterm/crypto/identity.js";
import { verifyRelayAnswer } from "../../electron/doriterm/crypto/relay-auth.js";
import { PAIR_OFFER_TTL_MS, PAIR_SLOT_CLOCK_ALLOWANCE_MS } from "../../electron/doriterm/relay-client/pair-lookup.js";
import {
  AUTH_ANSWER_BYTES,
  CHALLENGE_BYTES,
  CloseCode,
  decodeBatch,
  decodeMux,
  decodePairSlotRequest,
  encodeClose,
  encodeCredit,
  encodeCreditText,
  encodeData,
  encodeOpen,
  encodePairSlotAck,
  HOST_ID_PATTERN,
  IDLE_TIMEOUT_MS,
  MAX_ACTIVE_SESSIONS,
  MAX_PENDING_SESSIONS,
  MAX_SESSION_SEND_BYTES,
  MAX_UNACKED_BYTES,
  MuxError,
  type MuxFrame,
  MuxType,
  PAIR_SLOT_PATTERN,
  PairSlotAckStatus,
  parseAck,
  PING,
  PONG,
  RELAY_MESSAGE_CAP,
  relayOriginOf,
  SIGN_PUB_BYTES,
  sendableCloseCode,
  slotOf,
  toBase64Url,
} from "../../electron/doriterm/relay-client/wire/index.js";

export const RELAY_VERSION = "tailnet-relay/1";

/** How long a host has to answer the challenge; a late answer is refused like a wrong one (4403). */
const ANSWER_TIMEOUT_MS = 10_000;
const SWEEP_INTERVAL_MS = 5_000;
/** A signed slot lives until the offer's expiry, but never longer than one offer TTL plus the clock allowance. */
const SLOT_MAX_LIFETIME_MS = PAIR_OFFER_TTL_MS + PAIR_SLOT_CLOCK_ALLOWANCE_MS;
/** Contract: at most 10 pairing sessions per slot per 10 minutes. */
const PAIR_SESSIONS_PER_SLOT = 10;
const PAIR_SESSION_WINDOW_MS = 10 * 60_000;
const LOOKUPS_PER_MINUTE = 60;
/** A session whose client stays more than MAX_UNACKED_BYTES behind for this long is closed (4408). */
const BACKLOG_GRACE_MS = 30_000;
const MAX_SOCKETS = 1024;
const OPEN = 1;

export interface TailnetRelayOptions {
  /** Address to bind; default 127.0.0.1. */
  readonly host?: string;
  /** Port to bind; 0 picks a free one. Default 8787. */
  readonly port?: number;
  /**
   * The relay URLs (or ws(s) origins) hosts dial, e.g. "http://100.109.60.67:8787". A host signs the origin it dialed,
   * so only these are accepted. Default: ws://<host>:<port> of the bound address, or any Host header when bound to a
   * wildcard address.
   */
  readonly origins?: readonly string[] | undefined;
  readonly log?: (line: string) => void;
  readonly answerTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}

export interface RelayStats {
  readonly hosts: number;
  readonly sessions: number;
  readonly pendingSessions: number;
  readonly slots: number;
  readonly sockets: number;
}

export interface TailnetRelay {
  /** e.g. http://100.109.60.67:8787, what Peacock's relay setting takes. */
  readonly url: string;
  readonly origins: readonly string[] | "any";
  stats(): RelayStats;
  close(): Promise<void>;
}

interface HostConn {
  readonly hostId: string;
  readonly ws: WebSocket;
  readonly ip: string;
  /** Origins this host's answer may sign; checked in order. */
  readonly origins: readonly string[];
  readonly credit: boolean;
  readonly batch: boolean;
  readonly sessions: Map<number, ClientConn>;
  /** Clients paused because this uplink has more than MAX_UNACKED_BYTES unacked. */
  readonly pausedClients: Set<ClientConn>;
  /** Clients so far behind that this uplink is paused for them. */
  readonly blockers: Set<ClientConn>;
  challenge: Uint8Array | undefined;
  answerTimer: ReturnType<typeof setTimeout> | undefined;
  signPub: Uint8Array | undefined;
  authed: boolean;
  replaced: boolean;
  closed: boolean;
  /** Binary bytes sent to the host, and the host's running ack of them. */
  sent: number;
  acked: number;
  lastHeard: number;
  nextSessionId: number;
}

interface ClientConn {
  readonly ws: WebSocket;
  readonly ip: string;
  readonly host: HostConn;
  readonly sessionId: number;
  readonly pairSlot: string | undefined;
  /** Both ends dialed ?credit=1, so the relay carries session credit (contract v1.4). */
  readonly credit: boolean;
  /** The host has sent DATA on this session. */
  active: boolean;
  closed: boolean;
  /** Payload bytes sent to the client, and the client's running ack of them. */
  sent: number;
  acked: number;
  lastHeard: number;
  blockTimer: ReturnType<typeof setTimeout> | undefined;
}

interface SlotRecord {
  readonly hostId: string;
  readonly noiseStaticPub: Uint8Array;
  readonly signPub: Uint8Array;
  readonly expiresAt: number | undefined;
  readonly slotSig: Uint8Array | undefined;
  readonly deadline: number;
}

/** A message as a plain Uint8Array view (no copy), so `.slice` copies as it does for Uint8Array, not as Buffer's view. */
function bytesOf(data: RawData): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  const buffer = Array.isArray(data) ? Buffer.concat(data) : data;
  return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
}

function textOf(data: RawData): string {
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return (Array.isArray(data) ? Buffer.concat(data) : data).toString("utf8");
}

function field(value: string | number | boolean | undefined): string {
  if (value === undefined) return "-";
  const text = String(value);
  return text === "" || /[\s"=]/.test(text) ? JSON.stringify(text) : text;
}

function urlHost(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? "[" + host + "]" : host;
}

function isWildcard(host: string): boolean {
  return host === "" || host === "0.0.0.0" || host === "::" || host === "[::]";
}

/** A close code a client sent, as the host should hear it: 1000 and 3000-4999 pass, anything else is 1001. */
function clientCloseCode(code: number): number {
  return code === CloseCode.Normal || (code >= 3000 && code <= 4999) ? code : CloseCode.GoingAway;
}

function safeVerify(origin: string, hostId: string, challenge: Uint8Array, answer: Uint8Array): boolean {
  try {
    return verifyRelayAnswer(origin, hostId, challenge, answer);
  } catch {
    return false;
  }
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  socket.on("error", () => {});
  socket.end("HTTP/1.1 " + status + " " + text + "\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
}

class RelayCore {
  readonly #log: (line: string) => void;
  readonly #answerTimeoutMs: number;
  readonly #idleTimeoutMs: number;
  readonly #origins: readonly string[] | "any";
  /** Authenticated uplinks by hostId. */
  readonly #hosts = new Map<string, HostConn>();
  /** Every host socket, authenticated or not. */
  readonly #hostSockets = new Set<HostConn>();
  readonly #slots = new Map<string, SlotRecord>();
  /** The slot each host registered last; it stays after the registration expires, so a late clear is still acked. */
  readonly #slotOfHost = new Map<string, string>();
  /** The slot each host last named in a request, registered or not: a clear for it is acked too. */
  readonly #namedByHost = new Map<string, string>();
  readonly #pairDials = new Map<string, number[]>();
  readonly #lookups = new Map<string, number[]>();
  readonly #refused = new Set<WebSocket>();
  readonly #sweep: ReturnType<typeof setInterval>;

  constructor(origins: readonly string[] | "any", options: TailnetRelayOptions) {
    this.#origins = origins;
    this.#log = options.log ?? ((line) => process.stdout.write(line + "\n"));
    this.#answerTimeoutMs = options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
    this.#sweep = setInterval(() => this.#sweepNow(), SWEEP_INTERVAL_MS);
    this.#sweep.unref();
  }

  log(event: string, fields: Record<string, string | number | boolean | undefined> = {}): void {
    const parts = Object.entries(fields).map(([key, value]) => key + "=" + field(value));
    this.#log([new Date().toISOString(), event, ...parts].join(" "));
  }

  stats(): RelayStats {
    let sessions = 0;
    let pendingSessions = 0;
    for (const host of this.#hosts.values()) {
      sessions += host.sessions.size;
      for (const session of host.sessions.values()) if (!session.active) pendingSessions += 1;
    }
    const now = Date.now();
    let slots = 0;
    for (const record of this.#slots.values()) if (record.deadline > now) slots += 1;
    let sockets = this.#hostSockets.size + this.#refused.size;
    for (const host of this.#hostSockets) sockets += host.sessions.size;
    return { hosts: this.#hosts.size, sessions, pendingSessions, slots, sockets };
  }

  // ---- HTTP ------------------------------------------------------------------------------------------------------

  http(req: IncomingMessage, res: ServerResponse): void {
    try {
      this.#http(req, res);
    } catch (error) {
      this.log("internal-error", { where: "http", error: error instanceof Error ? error.message : String(error) });
      if (!res.headersSent) this.#json(res, 500, { error: "internal error" });
      else res.destroy();
    }
  }

  #http(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://relay.invalid");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") return this.#json(res, 405, { error: "method not allowed" });
    const pair = /^\/v1\/pair\/([^/]*)$/.exec(url.pathname);
    if (pair !== null) return this.#lookup(req, res, pair[1] ?? "");
    if (url.pathname === "/" || url.pathname === "/healthz") {
      return this.#json(res, 200, { ok: true, version: RELAY_VERSION, ...this.stats() });
    }
    this.#json(res, 404, { error: "not found" });
  }

  #json(res: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) });
    res.end(text);
  }

  #lookup(req: IncomingMessage, res: ServerResponse, slot: string): void {
    const ip = req.socket.remoteAddress ?? "?";
    if (!PAIR_SLOT_PATTERN.test(slot)) return this.#json(res, 400, { error: "a pairing slot is 3 Crockford characters" });
    if (!this.#budget(this.#lookups, ip, LOOKUPS_PER_MINUTE, 60_000)) {
      this.log("pair-lookup", { slot, result: "rate-limited", ip });
      return this.#json(res, 429, { error: "too many lookups" });
    }
    const record = this.#liveSlot(slot);
    if (record === undefined) {
      this.log("pair-lookup", { slot, result: "none", ip });
      return this.#json(res, 404, { error: "no host is pairing on this slot" });
    }
    this.log("pair-lookup", { slot, result: "found", host: record.hostId, ip });
    this.#json(res, 200, {
      hostId: record.hostId,
      noiseStaticPub: toBase64Url(record.noiseStaticPub),
      signPub: toBase64Url(record.signPub),
      ...(record.expiresAt !== undefined && record.slotSig !== undefined
        ? { expiresAt: record.expiresAt, slotSig: toBase64Url(record.slotSig) }
        : {}),
    });
  }

  // ---- upgrades --------------------------------------------------------------------------------------------------

  upgrade(wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    try {
      this.#upgrade(wss, req, socket, head);
    } catch (error) {
      this.log("internal-error", { where: "upgrade", error: error instanceof Error ? error.message : String(error) });
      socket.destroy();
    }
  }

  /** Runs one socket event; a fault in it closes that socket (1011) instead of taking the relay down. */
  #guard(ws: WebSocket, where: string, run: () => void): void {
    try {
      run();
    } catch (error) {
      this.log("internal-error", { where, error: error instanceof Error ? error.message : String(error) });
      this.#closeWs(ws, CloseCode.InternalError, "relay error");
    }
  }

  #upgrade(wss: WebSocketServer, req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? "/", "http://relay.invalid");
    const route = /^\/v1\/(host|client)\/([^/]*)$/.exec(url.pathname);
    if (route === null) return rejectUpgrade(socket, 404, "Not Found");
    const kind = route[1];
    const hostId = route[2] ?? "";
    if (!HOST_ID_PATTERN.test(hostId)) return rejectUpgrade(socket, 400, "Bad Request");
    if (this.stats().sockets >= MAX_SOCKETS) return rejectUpgrade(socket, 503, "Service Unavailable");
    wss.handleUpgrade(req, socket, head, (ws) =>
      this.#guard(ws, "upgrade", () => {
        if (kind === "host") this.#onHost(ws, req, hostId, url);
        else this.#onClient(ws, req, hostId, url);
      }),
    );
  }

  #closeWs(ws: WebSocket, code: number, reason: string): void {
    if (ws.readyState === OPEN || ws.readyState === 0) {
      try {
        ws.close(code, reason);
      } catch {
        ws.terminate();
      }
    }
  }

  #originsFor(req: IncomingMessage): readonly string[] {
    if (this.#origins !== "any") return this.#origins;
    const header = req.headers.host;
    if (header === undefined) return [];
    try {
      return [relayOriginOf("ws://" + header), relayOriginOf("wss://" + header)];
    } catch {
      return [];
    }
  }

  // ---- hosts -----------------------------------------------------------------------------------------------------

  #onHost(ws: WebSocket, req: IncomingMessage, hostId: string, url: URL): void {
    const conn: HostConn = {
      hostId,
      ws,
      ip: req.socket.remoteAddress ?? "?",
      origins: this.#originsFor(req),
      credit: url.searchParams.get("credit") === "1",
      batch: url.searchParams.get("batch") === "1",
      sessions: new Map(),
      pausedClients: new Set(),
      blockers: new Set(),
      challenge: new Uint8Array(randomBytes(CHALLENGE_BYTES)),
      answerTimer: undefined,
      signPub: undefined,
      authed: false,
      replaced: false,
      closed: false,
      sent: 0,
      acked: 0,
      lastHeard: Date.now(),
      nextSessionId: 1,
    };
    this.#hostSockets.add(conn);
    ws.on("message", (data, isBinary) => this.#guard(ws, "host", () => this.#hostMessage(conn, data, isBinary)));
    ws.on("close", (code, reason) => this.#hostClosed(conn, code, reason.toString()));
    ws.on("error", (error) => this.log("host-error", { host: hostId, error: error.message }));
    conn.answerTimer = setTimeout(() => this.#authFailed(conn, "answer too late"), this.#answerTimeoutMs);
    this.#sendHost(conn, conn.challenge ?? new Uint8Array(0));
  }

  #hostMessage(conn: HostConn, data: RawData, isBinary: boolean): void {
    // A replaced uplink is on its way out (4409); nothing it still sends counts.
    if (conn.closed || conn.replaced) return;
    conn.lastHeard = Date.now();
    if (!isBinary) {
      const text = textOf(data);
      if (text === PING) {
        if (conn.ws.readyState === OPEN) conn.ws.send(PONG);
        return;
      }
      const total = parseAck(text);
      if (total !== undefined) return this.#hostAck(conn, total);
      this.log("host-text-ignored", { host: conn.hostId, length: text.length });
      return;
    }
    const bytes = bytesOf(data);
    if (!conn.authed) return this.#hostAnswer(conn, bytes);
    let frames: MuxFrame[];
    try {
      const frame = decodeMux(bytes);
      if (frame.type !== MuxType.Batch) frames = [frame];
      else if (!conn.batch) return this.#hostProtocolError(conn, "BATCH on an uplink that did not dial ?batch=1");
      else frames = decodeBatch(frame.payload).map((inner) => decodeMux(inner));
    } catch (error) {
      if (error instanceof MuxError) return this.#hostProtocolError(conn, error.message);
      throw error;
    }
    for (const frame of frames) {
      if (conn.closed) return;
      this.#hostFrame(conn, frame);
    }
  }

  #hostAnswer(conn: HostConn, answer: Uint8Array): void {
    const challenge = conn.challenge;
    if (challenge === undefined) return;
    clearTimeout(conn.answerTimer);
    conn.answerTimer = undefined;
    if (answer.byteLength !== AUTH_ANSWER_BYTES) return this.#authFailed(conn, "answer is " + answer.byteLength + " bytes");
    const signPub = answer.slice(0, SIGN_PUB_BYTES);
    if (hostIdOf(signPub) !== conn.hostId) return this.#authFailed(conn, "key does not match hostId");
    const origin = conn.origins.find((candidate) => safeVerify(candidate, conn.hostId, challenge, answer));
    if (origin === undefined) {
      return this.#authFailed(conn, "signature does not cover " + (conn.origins.join("|") || "any known origin"));
    }
    conn.challenge = undefined;
    conn.signPub = signPub;
    conn.authed = true;
    const previous = this.#hosts.get(conn.hostId);
    this.#hosts.set(conn.hostId, conn);
    if (previous !== undefined && previous !== conn) {
      previous.replaced = true;
      this.log("host-replaced", { host: conn.hostId, oldIp: previous.ip, newIp: conn.ip });
      this.#endHostSessions(previous);
      this.#closeWs(previous.ws, CloseCode.UplinkReplaced, "uplink replaced");
    }
    this.log("host-online", { host: conn.hostId, ip: conn.ip, origin, credit: conn.credit, batch: conn.batch });
  }

  #authFailed(conn: HostConn, why: string): void {
    if (conn.closed || conn.authed) return;
    clearTimeout(conn.answerTimer);
    conn.answerTimer = undefined;
    conn.challenge = undefined;
    this.log("host-auth-failed", { host: conn.hostId, ip: conn.ip, why });
    this.#closeWs(conn.ws, CloseCode.RelayAuthFailed, "relay auth failed");
  }

  #hostProtocolError(conn: HostConn, why: string): void {
    this.log("host-protocol-error", { host: conn.hostId, why });
    this.#closeWs(conn.ws, CloseCode.RelayProtocolError, why.slice(0, 120));
  }

  #hostAck(conn: HostConn, total: number): void {
    if (total < conn.acked || total > conn.sent) return this.#hostProtocolError(conn, "ack for bytes never sent");
    conn.acked = total;
    if (conn.pausedClients.size === 0 || conn.sent - conn.acked > MAX_UNACKED_BYTES) return;
    for (const session of conn.pausedClients) session.ws.resume();
    conn.pausedClients.clear();
  }

  #sendHost(conn: HostConn, frame: Uint8Array): void {
    if (conn.closed || conn.ws.readyState !== OPEN) return;
    conn.ws.send(frame);
    conn.sent += frame.byteLength;
  }

  #hostFrame(conn: HostConn, frame: MuxFrame): void {
    switch (frame.type) {
      case MuxType.Data: {
        const session = conn.sessions.get(frame.sessionId);
        if (session === undefined) return;
        if (!session.active && !this.#activate(session)) return;
        return this.#sendClient(session, frame.payload);
      }
      case MuxType.Close: {
        const session = conn.sessions.get(frame.sessionId);
        if (session !== undefined) this.#endSession(session, sendableCloseCode(frame.code), "closed by host", "host");
        return;
      }
      case MuxType.Credit: {
        const session = conn.sessions.get(frame.sessionId);
        if (session?.credit === true && !session.closed && session.ws.readyState === OPEN) {
          session.ws.send(encodeCreditText(frame.bytes));
        }
        return;
      }
      case MuxType.PairSlot:
        return this.#pairSlot(conn, frame.payload);
      case MuxType.Pass:
        // A pass request; this relay serves no passes, and a host asks only after it was given one.
        return;
      default:
        return this.#hostProtocolError(conn, "frame type " + frame.type + " is relay to host");
    }
  }

  #activate(session: ClientConn): boolean {
    let active = 0;
    for (const other of session.host.sessions.values()) if (other.active) active += 1;
    if (active >= MAX_ACTIVE_SESSIONS) {
      this.#endSession(session, CloseCode.RateLimited, "too many sessions for this host", "relay");
      return false;
    }
    session.active = true;
    return true;
  }

  #endHostSessions(conn: HostConn): void {
    for (const session of [...conn.sessions.values()]) {
      this.#endSession(session, CloseCode.HostOffline, "host went offline", "uplink");
    }
  }

  #hostClosed(conn: HostConn, code: number, reason: string): void {
    if (conn.closed) return;
    conn.closed = true;
    clearTimeout(conn.answerTimer);
    this.#hostSockets.delete(conn);
    const current = this.#hosts.get(conn.hostId) === conn;
    if (current) this.#hosts.delete(conn.hostId);
    if (conn.authed && !conn.replaced) {
      this.log("host-offline", { host: conn.hostId, ip: conn.ip, code, reason, sessions: conn.sessions.size });
    } else if (!conn.authed) {
      this.log("host-closed", { host: conn.hostId, ip: conn.ip, code, reason, authed: false });
    }
    this.#endHostSessions(conn);
  }

  // ---- pairing slots ---------------------------------------------------------------------------------------------

  #liveSlot(slot: string): SlotRecord | undefined {
    const record = this.#slots.get(slot);
    return record !== undefined && record.deadline > Date.now() ? record : undefined;
  }

  #pairSlot(conn: HostConn, payload: Uint8Array): void {
    const ack = (slot: string, status: PairSlotAckStatus): void => this.#sendHost(conn, encodePairSlotAck(slot, status));
    if (payload.byteLength === 0) {
      // A clear names no slot, but the host waits for an ack naming the one it means: ack the slot it holds, and the
      // one it last asked for if that differs (taken, say), so neither wait runs into the host's reply timeout.
      const held = this.#slotOfHost.get(conn.hostId);
      const named = this.#namedByHost.get(conn.hostId);
      this.#slotOfHost.delete(conn.hostId);
      this.#namedByHost.delete(conn.hostId);
      if (held !== undefined && this.#slots.get(held)?.hostId === conn.hostId) this.#slots.delete(held);
      this.log("pair-slot-clear", { host: conn.hostId, slot: held ?? named });
      for (const slot of new Set([held, named])) if (slot !== undefined) ack(slot, PairSlotAckStatus.Registered);
      return;
    }
    const request = decodePairSlotRequest(payload);
    if (request === undefined) {
      const slot = slotOf(payload);
      this.log("pair-slot-malformed", { host: conn.hostId, slot, length: payload.byteLength });
      if (slot !== undefined) ack(slot, PairSlotAckStatus.Malformed);
      return;
    }
    const { slot } = request;
    this.#namedByHost.set(conn.hostId, slot);
    const holder = this.#liveSlot(slot);
    if (holder !== undefined && holder.hostId !== conn.hostId) {
      this.log("pair-slot-taken", { host: conn.hostId, slot });
      return ack(slot, PairSlotAckStatus.Taken);
    }
    const previous = this.#slotOfHost.get(conn.hostId);
    if (previous !== undefined && previous !== slot && this.#slots.get(previous)?.hostId === conn.hostId) {
      this.#slots.delete(previous);
    }
    const now = Date.now();
    const signed = request.signed;
    const deadline =
      signed === undefined ? now + PAIR_OFFER_TTL_MS : Math.min(signed.expiresAt, now + SLOT_MAX_LIFETIME_MS);
    this.#slots.set(slot, {
      hostId: conn.hostId,
      noiseStaticPub: request.noiseStaticPub,
      signPub: conn.signPub ?? new Uint8Array(0),
      expiresAt: signed?.expiresAt,
      slotSig: signed?.signature,
      deadline,
    });
    this.#slotOfHost.set(conn.hostId, slot);
    this.log("pair-slot-registered", {
      host: conn.hostId,
      slot,
      signed: signed !== undefined,
      ttlS: Math.max(0, Math.round((deadline - now) / 1000)),
    });
    ack(slot, PairSlotAckStatus.Registered);
  }

  /** Takes one use of a per-key budget of `limit` per `windowMs`; false when it is spent. */
  #budget(book: Map<string, number[]>, key: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const recent = (book.get(key) ?? []).filter((at) => at > now - windowMs);
    if (recent.length >= limit) {
      book.set(key, recent);
      return false;
    }
    recent.push(now);
    book.set(key, recent);
    return true;
  }

  // ---- clients ---------------------------------------------------------------------------------------------------

  #refuse(ws: WebSocket, hostId: string, ip: string, code: number, reason: string): void {
    this.log("session-refused", { host: hostId, ip, code, reason });
    this.#refused.add(ws);
    ws.on("error", () => {});
    ws.on("close", () => this.#refused.delete(ws));
    this.#closeWs(ws, code, reason);
  }

  #onClient(ws: WebSocket, req: IncomingMessage, hostId: string, url: URL): void {
    const ip = req.socket.remoteAddress ?? "?";
    const pairParam = url.searchParams.get("pair");
    const pairSlot = pairParam === null ? undefined : pairParam;
    const host = this.#hosts.get(hostId);
    if (host === undefined || host.closed) return this.#refuse(ws, hostId, ip, CloseCode.HostOffline, "host offline");
    if (pairSlot !== undefined) {
      if (!PAIR_SLOT_PATTERN.test(pairSlot)) {
        return this.#refuse(ws, hostId, ip, CloseCode.RelayProtocolError, "bad pairing slot");
      }
      if (this.#liveSlot(pairSlot)?.hostId !== hostId) {
        return this.#refuse(ws, hostId, ip, CloseCode.PairSlotUnknown, "pairing slot unknown");
      }
      if (!this.#budget(this.#pairDials, pairSlot, PAIR_SESSIONS_PER_SLOT, PAIR_SESSION_WINDOW_MS)) {
        return this.#refuse(ws, hostId, ip, CloseCode.RateLimited, "rate limited");
      }
    }
    let pending = 0;
    for (const session of host.sessions.values()) if (!session.active) pending += 1;
    if (pending >= MAX_PENDING_SESSIONS) {
      return this.#refuse(ws, hostId, ip, CloseCode.RateLimited, "too many pending sessions");
    }
    const session: ClientConn = {
      ws,
      ip,
      host,
      sessionId: this.#allocate(host),
      pairSlot,
      credit: host.credit && url.searchParams.get("credit") === "1",
      active: false,
      closed: false,
      sent: 0,
      acked: 0,
      lastHeard: Date.now(),
      blockTimer: undefined,
    };
    host.sessions.set(session.sessionId, session);
    ws.on("message", (data, isBinary) => this.#guard(ws, "client", () => this.#clientMessage(session, data, isBinary)));
    ws.on("close", (code) => this.#clientClosed(session, code));
    ws.on("error", (error) => this.log("session-error", { host: hostId, sid: session.sessionId, error: error.message }));
    this.#sendHost(host, encodeOpen(session.sessionId, pairSlot));
    if (session.credit) {
      this.#sendHost(host, encodeCredit(session.sessionId, 0));
      ws.send(encodeCreditText(0));
    }
    this.log("session-open", { host: hostId, sid: session.sessionId, pair: pairSlot, ip, credit: session.credit });
  }

  #allocate(host: HostConn): number {
    for (;;) {
      const id = host.nextSessionId;
      host.nextSessionId = id >= 0xffff_ffff ? 1 : id + 1;
      if (!host.sessions.has(id)) return id;
    }
  }

  #clientMessage(session: ClientConn, data: RawData, isBinary: boolean): void {
    if (session.closed) return;
    session.lastHeard = Date.now();
    if (!isBinary) {
      const text = textOf(data);
      if (text === PING) {
        if (session.ws.readyState === OPEN) session.ws.send(PONG);
        return;
      }
      const total = parseAck(text);
      if (total !== undefined) return this.#clientAck(session, total);
      return;
    }
    const bytes = bytesOf(data);
    if (bytes.byteLength > MAX_SESSION_SEND_BYTES) {
      return this.#endSession(session, CloseCode.MessageTooBig, "message too big", "relay");
    }
    const { host } = session;
    this.#sendHost(host, encodeData(session.sessionId, bytes));
    if (host.sent - host.acked > MAX_UNACKED_BYTES && !host.pausedClients.has(session)) {
      host.pausedClients.add(session);
      session.ws.pause();
    }
  }

  #clientAck(session: ClientConn, total: number): void {
    if (total < session.acked || total > session.sent) {
      return this.#endSession(session, CloseCode.RelayProtocolError, "ack for bytes never sent", "relay");
    }
    const delta = total - session.acked;
    session.acked = total;
    if (delta > 0 && session.credit) this.#sendHost(session.host, encodeCredit(session.sessionId, delta));
    if (session.blockTimer !== undefined && session.sent - session.acked <= MAX_UNACKED_BYTES) {
      this.log("session-backlog-cleared", { host: session.host.hostId, sid: session.sessionId });
      this.#unblock(session);
    }
  }

  #sendClient(session: ClientConn, payload: Uint8Array): void {
    if (session.closed || session.ws.readyState !== OPEN) return;
    session.ws.send(payload);
    session.sent += payload.byteLength;
    if (session.blockTimer === undefined && session.sent - session.acked > MAX_UNACKED_BYTES) {
      // Contract C3: no more than MAX_UNACKED_BYTES unacked on a socket. A client that ignores session credit stops
      // the uplink until it catches up, and loses its session if it does not within the grace.
      this.log("session-backlog", {
        host: session.host.hostId,
        sid: session.sessionId,
        unacked: session.sent - session.acked,
      });
      session.host.blockers.add(session);
      session.host.ws.pause();
      session.blockTimer = setTimeout(
        () => this.#endSession(session, CloseCode.IdleTimeout, "session too far behind", "relay"),
        BACKLOG_GRACE_MS,
      );
    }
  }

  #unblock(session: ClientConn): void {
    clearTimeout(session.blockTimer);
    session.blockTimer = undefined;
    const { host } = session;
    host.blockers.delete(session);
    if (host.blockers.size === 0 && !host.closed) host.ws.resume();
  }

  /** Ends a session the relay or the host closed: tells the other side, unless `by` is that side. */
  #endSession(session: ClientConn, code: number, reason: string, by: "host" | "relay" | "uplink"): void {
    if (session.closed) return;
    session.closed = true;
    if (session.blockTimer !== undefined) this.#unblock(session);
    const { host } = session;
    host.pausedClients.delete(session);
    host.sessions.delete(session.sessionId);
    if (by === "relay") this.#sendHost(host, encodeClose(session.sessionId, code));
    this.#closeWs(session.ws, code, reason);
    this.log("session-close", { host: host.hostId, sid: session.sessionId, code, by, reason });
  }

  #clientClosed(session: ClientConn, code: number): void {
    if (session.closed) return;
    session.closed = true;
    if (session.blockTimer !== undefined) this.#unblock(session);
    const { host } = session;
    host.pausedClients.delete(session);
    host.sessions.delete(session.sessionId);
    const hostCode = clientCloseCode(code);
    this.#sendHost(host, encodeClose(session.sessionId, hostCode));
    this.log("session-close", { host: host.hostId, sid: session.sessionId, code: hostCode, by: "client" });
  }

  // ---- housekeeping ----------------------------------------------------------------------------------------------

  #sweepNow(): void {
    const now = Date.now();
    for (const conn of this.#hostSockets) {
      if (now - conn.lastHeard > this.#idleTimeoutMs) {
        this.log("host-idle", { host: conn.hostId, ip: conn.ip });
        this.#closeWs(conn.ws, CloseCode.IdleTimeout, "idle");
        continue;
      }
      for (const session of [...conn.sessions.values()]) {
        if (now - session.lastHeard > this.#idleTimeoutMs) this.#endSession(session, CloseCode.IdleTimeout, "idle", "relay");
      }
    }
    for (const [slot, record] of this.#slots) {
      if (record.deadline > now) continue;
      this.#slots.delete(slot);
      this.log("pair-slot-expired", { host: record.hostId, slot });
    }
    for (const book of [this.#lookups, this.#pairDials]) {
      for (const [key, times] of book) if (times.every((at) => at <= now - PAIR_SESSION_WINDOW_MS)) book.delete(key);
    }
  }

  async close(): Promise<void> {
    clearInterval(this.#sweep);
    const sockets: WebSocket[] = [...this.#refused];
    for (const conn of this.#hostSockets) {
      sockets.push(conn.ws);
      for (const session of conn.sessions.values()) sockets.push(session.ws);
    }
    for (const ws of sockets) this.#closeWs(ws, CloseCode.GoingAway, "relay shutting down");
    const closed = (ws: WebSocket): Promise<void> =>
      ws.readyState === 3 ? Promise.resolve() : new Promise((resolve) => ws.once("close", () => resolve()));
    await Promise.race([Promise.all(sockets.map(closed)), new Promise((resolve) => setTimeout(resolve, 2_000))]);
    for (const ws of sockets) if (ws.readyState !== 3) ws.terminate();
  }
}

function normalizeOrigins(origins: readonly string[]): string[] {
  return [...new Set(origins.map((origin) => relayOriginOf(origin.trim())))];
}

/** Starts the relay and resolves once it listens. */
export async function startTailnetRelay(options: TailnetRelayOptions = {}): Promise<TailnetRelay> {
  const bindHost = options.host ?? "127.0.0.1";
  const configured = options.origins?.filter((origin) => origin.trim() !== "");
  // Origins are checked up front, so a typo fails the start instead of every host's auth.
  const explicit = configured !== undefined && configured.length > 0 ? normalizeOrigins(configured) : undefined;
  const wss = new WebSocketServer({ noServer: true, maxPayload: RELAY_MESSAGE_CAP, perMessageDeflate: false });
  let core: RelayCore | undefined;
  const server = createServer((req, res) => core?.http(req, res));
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (core === undefined) return rejectUpgrade(socket, 503, "Service Unavailable");
    core.upgrade(wss, req, socket, head);
  });
  server.on("clientError", (_error, socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 8787, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const url = "http://" + urlHost(bindHost) + ":" + port;
  const origins: readonly string[] | "any" =
    explicit ?? (isWildcard(bindHost) ? "any" : [relayOriginOf("ws://" + urlHost(bindHost) + ":" + port)]);
  const relay = new RelayCore(origins, options);
  core = relay;
  server.on("error", (error) => relay.log("server-error", { error: error.message }));
  relay.log("listening", {
    url,
    origins: origins === "any" ? "any" : origins.join(","),
    version: RELAY_VERSION,
    node: process.version,
  });
  let closing: Promise<void> | undefined;
  return {
    url,
    origins,
    stats: () => relay.stats(),
    close: () => {
      closing ??= (async () => {
        await relay.close();
        wss.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        relay.log("stopped");
      })();
      return closing;
    },
  };
}
