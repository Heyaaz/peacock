import { admission, countSessions, type SessionCounts } from "./admission.js";
import { redialDelay } from "./backoff.js";
import { AckCounter, keepAlive, watchLiveness } from "./flow-control.js";
import { FrameBatcher } from "./frame-batcher.js";
import { rethrowAfter } from "./inbox.js";
import { LinkClosedError } from "./link.js";
import { PairSlotMalformedError, type PairSlotResult, PairSlotRequests } from "./pair-requests.js";
import type { RelayProofs } from "./pass-book.js";
import { UplinkPasses } from "./uplink-passes.js";
import { SessionLink } from "./session-link.js";
import type { WakeClock } from "./wake-watch.js";
import type { HostSigner } from "./signer.js";
import { closeSocket, type CreateSocket, defaultCreateSocket, isOpen, relaySocketUrl } from "./socket.js";
import {
  authMessage,
  BATCH_QUERY,
  CHALLENGE_BYTES,
  CloseCode,
  CREDIT_QUERY,
  decodeBatch,
  decodeMux,
  encodeAuthAnswer,
  encodeClose,
  encodePairSlotClear,
  encodePairSlotRequest,
  type MuxFrame,
  pairSlotStatement,
  hostIdOf,
  MAX_PENDING_SESSIONS,
  MuxError,
  MuxType,
  PING_INTERVAL_MS,
  PONG,
  relayOriginOf,
  TRAFFIC_QUERY,
  type TrafficClass,
} from "./wire/index.js";

export type UplinkState =
  | { readonly state: "connecting"; readonly attempt: number }
  | { readonly state: "answered" }
  | { readonly state: "waiting"; readonly code: number; readonly reason: string; readonly retryInMs: number }
  | { readonly state: "stopped"; readonly code: number; readonly reason: string };

export interface SessionRefusal {
  readonly sessionId: number;
  readonly reason: "pending_cap" | "active_cap";
}

export interface UplinkOptions {
  readonly relayUrl: string;
  readonly signer: HostSigner;
  readonly onSession: (session: SessionLink) => void;
  readonly onState?: (state: UplinkState) => void;
  readonly onRefused?: (refusal: SessionRefusal) => void;
  readonly onEvicted?: (sessionId: number) => void;
  readonly onUnsignedPairSlot?: (slot: string) => void;
  readonly createSocket?: CreateSocket;
  readonly random?: () => number;
  readonly pingIntervalMs?: number;
  readonly silenceMs?: number;
  readonly wakeClock?: WakeClock;
  readonly credit?: boolean;
  readonly proofs?: RelayProofs | undefined;
  readonly traffic?: TrafficClass | undefined;
  readonly batch?: boolean;
  readonly batchWindowMs?: number;
}

interface Wire {
  readonly ws: WebSocket;
  arrived(bytes: number): void;
  send(frame: Uint8Array<ArrayBuffer>): boolean;
}

const FINAL_CODES: ReadonlySet<number> = new Set([CloseCode.UplinkReplaced]);
const CONNECTING = 0;
export const PAIR_SLOT_REPLY_TIMEOUT_MS = 10_000;
const STABLE_MS = 30_000;
export const UPLINK_SILENCE_MS = 75_000;

export class Uplink {
  readonly hostId: string;
  readonly stopped: Promise<number>;
  readonly #options: UplinkOptions;
  readonly #url: string;
  readonly #relayOrigin: string;
  readonly #sessions = new Map<number, SessionLink>();
  readonly #stop = Promise.withResolvers<number>();
  readonly #pairSlots = new PairSlotRequests();
  readonly #passes: UplinkPasses | undefined;
  #socket: WebSocket | undefined;
  #batcher: FrameBatcher | undefined;
  #stopPings: (() => void) | undefined;
  #stopDeadline: (() => void) | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #attempt = 0;
  #step = 0;
  #answeredAt: number | undefined;
  #pairSlot: string | undefined;
  #toldUnsigned = false;
  #pairSlotQueue: Promise<void> = Promise.resolve();
  #done = false;

  private constructor(hostId: string, options: UplinkOptions) {
    this.hostId = hostId;
    this.#options = options;
    const params = new URLSearchParams();
    if (options.credit !== false) params.set(...CREDIT_QUERY);
    if (options.batch === true) params.set(...BATCH_QUERY);
    if (options.traffic !== undefined) params.set(TRAFFIC_QUERY, options.traffic);
    const query = params.size === 0 ? "" : `?${params.toString()}`;
    this.#url = relaySocketUrl(options.relayUrl, `/v1/host/${hostId}${query}`);
    this.#relayOrigin = relayOriginOf(this.#url);
    this.stopped = this.#stop.promise;
    const { proofs } = options;
    this.#passes =
      proofs === undefined
        ? undefined
        : new UplinkPasses(proofs, this.#relayOrigin, hostId, options.random ?? Math.random);
  }

  static async start(options: UplinkOptions): Promise<Uplink> {
    const uplink = new Uplink(await hostIdOf(options.signer.publicKey), options);
    uplink.#connect();
    return uplink;
  }

  registerPairSlot(slot: string, noiseStaticPub: Uint8Array, expiresAt: number): Promise<PairSlotResult> {
    return this.#onePairSlotRequest(async () => {
      const outcome = await this.#signedPairSlotRequest(slot, noiseStaticPub, expiresAt);
      if (outcome === "registered") this.#pairSlot = slot;
      return outcome;
    });
  }

  async #signedPairSlotRequest(slot: string, noiseStaticPub: Uint8Array, expiresAt: number): Promise<PairSlotResult> {
    const signature = await this.#options.signer.sign(pairSlotStatement(slot, noiseStaticPub, expiresAt));
    try {
      return await this.#pairSlotRequest(slot, encodePairSlotRequest(slot, noiseStaticPub, { expiresAt, signature }));
    } catch (error) {
      if (!(error instanceof PairSlotMalformedError)) throw error;
      if (!this.#toldUnsigned) {
        this.#toldUnsigned = true;
        this.#options.onUnsignedPairSlot?.(slot);
      }
      return this.#pairSlotRequest(slot, encodePairSlotRequest(slot, noiseStaticPub));
    }
  }

  clearPairSlot(slot: string | undefined = this.#pairSlot): Promise<void> {
    return this.#onePairSlotRequest(async () => {
      if (slot === undefined) return;
      await this.#pairSlotRequest(slot, encodePairSlotClear());
      this.#pairSlot = undefined;
    });
  }

  #onePairSlotRequest<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.#pairSlotQueue.then(operation);
    this.#pairSlotQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  #pairSlotRequest(slot: string, frame: Uint8Array<ArrayBuffer>): Promise<PairSlotResult> {
    const ws = this.#connected();
    const reply = this.#pairSlots.wait(slot, PAIR_SLOT_REPLY_TIMEOUT_MS);
    ws.send(frame);
    return reply;
  }

  #connected(): WebSocket {
    const ws = this.#socket;
    if (ws === undefined || !isOpen(ws) || this.#answeredAt === undefined) {
      throw new LinkClosedError("the uplink is not connected");
    }
    return ws;
  }

  stop(): void {
    this.#finish(CloseCode.Normal, "host stopping");
  }

  #connect(): void {
    this.#timer = undefined;
    this.#answeredAt = undefined;
    this.#options.onState?.({ state: "connecting", attempt: this.#attempt });
    const url = this.#passes?.attemptUrl(this.#url) ?? this.#url;
    const ws = (this.#options.createSocket ?? defaultCreateSocket)(url);
    ws.binaryType = "arraybuffer";
    this.#socket = ws;
    this.#passes?.attempting(ws);
    let challenged = false;
    const acks = new AckCounter();
    const batcher =
      this.#options.batch === true
        ? new FrameBatcher((message) => {
            if (isOpen(ws)) ws.send(message);
          }, this.#options.batchWindowMs)
        : undefined;
    this.#batcher = batcher;
    const wire: Wire = {
      ws,
      arrived: (bytes) => {
        const ack = acks.ackFor(bytes);
        if (ack !== undefined && isOpen(ws)) ws.send(ack);
      },
      send: (frame) => {
        if (!isOpen(ws)) return false;
        if (batcher === undefined) ws.send(frame);
        else batcher.push(frame);
        return true;
      },
    };
    this.#stopPings = keepAlive(ws, this.#options.pingIntervalMs ?? PING_INTERVAL_MS);
    const silenceMs = this.#options.silenceMs ?? UPLINK_SILENCE_MS;
    this.#stopDeadline = watchLiveness(ws, silenceMs, this.#options.wakeClock, (reason) => {
      this.#stopPings?.();
      closeSocket(ws, CloseCode.IdleTimeout, "no answer from the relay");
      this.#lost(ws, CloseCode.IdleTimeout, reason);
    });
    ws.addEventListener("message", (event: MessageEvent) => {
      if (event.data === PONG) return;
      if (!(event.data instanceof ArrayBuffer))
        return closeSocket(ws, CloseCode.UnsupportedData, "binary messages only");
      const bytes = new Uint8Array(event.data);
      if (challenged) return this.#message(wire, bytes);
      wire.arrived(bytes.byteLength);
      challenged = true;
      this.#passes?.challenged();
      this.#answer(ws, bytes).catch(() => closeSocket(ws, CloseCode.InternalError, "signing failed"));
    });
    ws.addEventListener("close", (event: CloseEvent) => this.#lost(ws, event.code, event.reason));
  }

  async #answer(ws: WebSocket, challenge: Uint8Array): Promise<void> {
    if (challenge.byteLength !== CHALLENGE_BYTES) return closeSocket(ws, CloseCode.ProtocolError, "bad challenge");
    const { signer } = this.#options;
    const signature = await signer.sign(authMessage(this.#relayOrigin, this.hostId, challenge));
    if (!isOpen(ws)) return;
    ws.send(encodeAuthAnswer(signer.publicKey, signature));
    this.#answeredAt = Date.now();
    this.#toldUnsigned = false;
    this.#options.onState?.({ state: "answered" });
  }

  #message(wire: Wire, bytes: Uint8Array): void {
    const { ws } = wire;
    let frames: MuxFrame[];
    try {
      const frame = decodeMux(bytes);
      if (frame.type !== MuxType.Batch) frames = [frame];
      else if (this.#options.batch !== true)
        return closeSocket(ws, CloseCode.RelayProtocolError, "BATCH on an uplink that did not dial ?batch=1");
      else frames = decodeBatch(frame.payload).map((inner) => decodeMux(inner));
    } catch (error) {
      if (error instanceof MuxError) return closeSocket(ws, CloseCode.ProtocolError, error.message);
      throw error;
    }
    wire.arrived(bytes.byteLength);
    for (const frame of frames) {
      if (!isOpen(ws)) return;
      this.#frame(wire, frame);
    }
  }

  #frame(wire: Wire, frame: MuxFrame): void {
    const { ws } = wire;
    if (frame.type === MuxType.Batch) return closeSocket(ws, CloseCode.ProtocolError, "a BATCH cannot carry a BATCH");
    if (frame.type === MuxType.Pass) {
      if (this.#passes?.frame(frame.payload) !== true) closeSocket(ws, CloseCode.RelayProtocolError, "bad PASS");
      return;
    }
    const session = this.#sessions.get(frame.sessionId);
    if (frame.type === MuxType.Data && session !== undefined) return session.deliver(frame.payload);
    if (frame.type === MuxType.PairSlotAck) {
      if (!this.#pairSlots.settle(frame.payload)) closeSocket(ws, CloseCode.RelayProtocolError, "bad PAIR_SLOT_ACK");
      return;
    }
    if (frame.type === MuxType.PairSlot)
      return closeSocket(ws, CloseCode.RelayProtocolError, "PAIR_SLOT is host to relay");
    if (frame.type === MuxType.Data) return;
    if (frame.type === MuxType.Credit) {
      if (session !== undefined && !session.credited(frame.bytes))
        closeSocket(ws, CloseCode.RelayProtocolError, `credit for unsent bytes on session ${frame.sessionId}`);
      return;
    }
    if (frame.type === MuxType.Close) return session?.ended(frame.code);
    if (session !== undefined)
      return closeSocket(ws, CloseCode.ProtocolError, `session ${frame.sessionId} is already open`);
    if (this.#sessions.size - this.#activeSessions().length >= MAX_PENDING_SESSIONS) {
      wire.send(encodeClose(frame.sessionId, CloseCode.RateLimited));
      return this.#options.onRefused?.({ sessionId: frame.sessionId, reason: "pending_cap" });
    }
    const link = new SessionLink(
      frame.sessionId,
      frame.pairSlot,
      {
        sendFrame: wire.send,
        release: (sessionId) => this.#sessions.delete(sessionId),
        answer: (sessionId, sessionClass) => {
          const verdict = admission(sessionClass, this.#activeSessions());
          if (verdict.kind === "evict") this.#evict(verdict.session);
          if (verdict.kind !== "refuse") return true;
          this.#options.onRefused?.({ sessionId, reason: "active_cap" });
          return false;
        },
      },
      frame.restore,
    );
    this.#sessions.set(frame.sessionId, link);
    this.#options.onSession(link);
  }

  sessionCounts(): SessionCounts {
    return countSessions(this.#activeSessions());
  }

  #activeSessions(): SessionLink[] {
    return [...this.#sessions.values()].filter((session) => session.answered);
  }

  #evict(session: SessionLink): void {
    session.close(CloseCode.RateLimited, "the host made room for a device");
    this.#options.onEvicted?.(session.sessionId);
  }

  #lost(ws: WebSocket, code: number, reason: string): void {
    if (ws !== this.#socket) return;
    this.#socket = undefined;
    this.#batcher?.drop();
    this.#batcher = undefined;
    this.#pairSlots.failAll(`the uplink closed with ${code} before the relay answered`);
    if (FINAL_CODES.has(code)) return this.#finish(code, reason);
    const stable =
      code !== CloseCode.RelayAuthFailed &&
      this.#answeredAt !== undefined &&
      Date.now() - this.#answeredAt >= STABLE_MS;
    if (stable) {
      this.#attempt = 0;
      this.#step = 0;
    }
    const rateLimited = code === CloseCode.RateLimited;
    const retryInMs =
      this.#passes?.reconnectDelay(code) ?? redialDelay(stable, rateLimited, this.#step, this.#options.random);
    this.#attempt += 1;
    if (!stable || rateLimited) this.#step += 1;
    this.#options.onState?.({ state: "waiting", code, reason, retryInMs });
    this.#timer = setTimeout(() => this.#connect(), retryInMs);
    this.#endSessions(code);
  }

  #endSessions(code: number): void {
    const sessions = [...this.#sessions.values()];
    this.#sessions.clear();
    const sessionCode = code === CloseCode.Normal ? CloseCode.GoingAway : code;
    rethrowAfter(sessions.map((session) => () => session.ended(sessionCode)));
  }

  #finish(code: number, reason: string): void {
    if (this.#done) return;
    this.#done = true;
    clearTimeout(this.#timer);
    this.#passes?.stop();
    const ws = this.#socket;
    this.#socket = undefined;
    this.#stopPings?.();
    this.#stopDeadline?.();
    this.#pairSlots.failAll("the uplink stopped");
    this.#batcher?.flush();
    this.#batcher = undefined;
    if (ws !== undefined && (ws.readyState === CONNECTING || isOpen(ws))) ws.close(CloseCode.Normal, "host stopping");
    this.#options.onState?.({ state: "stopped", code, reason });
    this.#stop.resolve(code);
    this.#endSessions(code);
  }
}
