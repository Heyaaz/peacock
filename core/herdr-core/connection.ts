/*
 * Adapted from Ovis (https://github.com/devswha/ovis), MIT License, Copyright (c) 2026 devswha
 * (server/herdr-core/connection.ts). Bun's web ReadableStream transport became a Node
 * AsyncIterable (a child's stdout or a net.Socket), and Promise.withResolvers a local helper.
 */

import type { HcMethod, HcMethods } from "./hc-api.generated.js";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export type HcStreamMethod = "terminal.attach" | "events.subscribe";

export const HC_GENERATION = 1;
const DEFAULT_TIMEOUT_MS = 10_000;
const HELLO_TIMEOUT_MS = 10_000;
const HEADER_BYTES = 9;
const MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

export const FRAME_DATA = 0;
export const FRAME_CREDIT = 1;
export const FRAME_CLOSE = 2;
export const FRAME_RESIZE = 3;
export const FRAME_FOCUS = 4;
export const FRAME_FACTS = 5;
export const FRAME_AUTOMATIC_INPUT = 6;
export const AUTOMATIC_INPUT_FEATURE = "automatic_input";

export class HcError extends Error {
  readonly kind: string;

  constructor(kind: string, message: string) {
    super(message);
    this.name = "HcError";
    this.kind = kind;
  }
}

export class HcReplyError extends HcError {}

export function encodeFrame(channel: number, kind: number, payload: Uint8Array | string): Uint8Array {
  const body = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
  const frame = new Uint8Array(HEADER_BYTES + body.length);
  const view = new DataView(frame.buffer);
  view.setUint32(0, channel, true);
  frame[4] = kind;
  view.setUint32(5, body.length, true);
  frame.set(body, HEADER_BYTES);
  return frame;
}

export interface Frame { channel: number; kind: number; payload: Uint8Array }

export function makeFrameReader(onFrame: (frame: Frame) => void, onInvalid: (reason: string) => void): (chunk: Uint8Array) => void {
  let pending = new Uint8Array(0);
  let failed = false;
  return (chunk) => {
    if (failed) return;
    let buffer: Uint8Array;
    if (pending.length === 0) buffer = chunk;
    else {
      buffer = new Uint8Array(pending.length + chunk.length);
      buffer.set(pending);
      buffer.set(chunk, pending.length);
    }
    let offset = 0;
    while (buffer.length - offset >= HEADER_BYTES) {
      const view = new DataView(buffer.buffer, buffer.byteOffset + offset, HEADER_BYTES);
      const length = view.getUint32(5, true);
      if (length > MAX_PAYLOAD_BYTES) {
        failed = true;
        onInvalid(`a ${length}-byte frame is over hc's ${MAX_PAYLOAD_BYTES}-byte limit`);
        return;
      }
      if (buffer.length - offset < HEADER_BYTES + length) break;
      const payload = buffer.slice(offset + HEADER_BYTES, offset + HEADER_BYTES + length);
      onFrame({ channel: view.getUint32(0, true), kind: buffer[offset + 4]!, payload });
      offset += HEADER_BYTES + length;
    }
    pending = buffer.slice(offset);
  };
}

export interface ChannelHandlers {
  onData: (payload: Uint8Array) => void;
  onClose: (reason: Record<string, unknown> | null) => void;
  credit?: "auto" | "manual";
}

export interface Channel {
  readonly id: number;
  readonly automaticInput: boolean;
  write: (payload: Uint8Array | string) => void;
  writeAutomatic: (payload: Uint8Array | string) => void;
  resize: (cols: number, rows: number) => void;
  credit: (bytes: number) => void;
  focus: (focused: boolean) => void;
  facts: (display: Record<string, unknown>) => void;
  close: () => Promise<void>;
}

interface PendingCall {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  channel?: ChannelHandlers;
}

interface OpenChannel {
  handlers: ChannelHandlers;
  closing?: () => void;
}

export interface HcTransport {
  readable: AsyncIterable<Uint8Array>;
  write: (bytes: Uint8Array) => void;
  exited: Promise<unknown>;
  kill: () => void;
}

interface Line {
  transport: HcTransport;
  hello: Promise<HelloInfo>;
  pending: Map<number, PendingCall>;
  channels: Map<number, OpenChannel>;
  early: Map<number, Frame[]>;
  abandoned: Set<number>;
  heardAt: number;
  dead: boolean;
}

export interface HelloInfo { version: string; core: { id: string; name: string }; methods: string[]; features: string[] }

export interface HcConnectionOptions {
  timeoutMs?: number;
  onEnd?: (kind: string, message: string) => void;
}

export class HcConnection {
  private line: Line | null = null;
  private nextId = 1;
  private readonly spawn: () => HcTransport;
  private readonly timeoutMs: number;
  private readonly helloTimeoutMs: number;
  private readonly onEnd: ((kind: string, message: string) => void) | undefined;

  constructor(spawn: () => HcTransport, options: HcConnectionOptions = {}) {
    this.spawn = spawn;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.helloTimeoutMs = options.timeoutMs ?? HELLO_TIMEOUT_MS;
    this.onEnd = options.onEnd;
  }

  async hello(): Promise<HelloInfo> {
    return this.current().hello;
  }

  call<M extends HcMethod>(method: M, params: HcMethods[M]["params"], timeoutMs = this.timeoutMs): Promise<HcMethods[M]["result"]> {
    return this.request<HcMethods[M]["result"]>(method, { ...params }, timeoutMs);
  }

  async open<M extends HcStreamMethod>(method: M, params: HcMethods[M]["params"], handlers: ChannelHandlers, timeoutMs = this.timeoutMs): Promise<{ result: HcMethods[M]["result"]; channel: Channel }> {
    const line = this.current();
    const result = await this.request<HcMethods[M]["result"]>(method, { ...params }, timeoutMs, handlers, line);
    const id = result.channel as number;
    const live = () => !line.dead && line.channels.get(id)?.closing === undefined;
    const features = (await line.hello).features;
    const automaticInput = features.includes(AUTOMATIC_INPUT_FEATURE) && (result as { automatic_input?: unknown }).automatic_input === true;
    return {
      result,
      channel: {
        id,
        automaticInput,
        write: (payload) => {
          if (live()) line.transport.write(encodeFrame(id, FRAME_DATA, payload));
        },
        writeAutomatic: (payload) => {
          if (live()) line.transport.write(encodeFrame(id, automaticInput ? FRAME_AUTOMATIC_INPUT : FRAME_DATA, payload));
        },
        resize: (cols, rows) => {
          if (!live()) return;
          const grid = new Uint8Array(4);
          const view = new DataView(grid.buffer);
          view.setUint16(0, cols, true);
          view.setUint16(2, rows, true);
          line.transport.write(encodeFrame(id, FRAME_RESIZE, grid));
        },
        credit: (bytes) => {
          if (bytes > 0 && live()) line.transport.write(encodeFrame(id, FRAME_CREDIT, credit(bytes)));
        },
        focus: (focused) => {
          if (live()) line.transport.write(encodeFrame(id, FRAME_FOCUS, new Uint8Array([focused ? 1 : 0])));
        },
        facts: (display) => {
          if (live()) line.transport.write(encodeFrame(id, FRAME_FACTS, JSON.stringify(display)));
        },
        close: () => {
          const open = line.channels.get(id);
          if (line.dead || !open) return Promise.resolve();
          if (open.closing) {
            const { promise, resolve } = deferred<void>();
            const before = open.closing;
            open.closing = () => { before(); resolve(); };
            return promise;
          }
          const { promise, resolve } = deferred<void>();
          const timer = setTimeout(() => {
            if (line.channels.get(id) !== open) return;
            line.channels.delete(id);
            line.abandoned.add(id);
            open.closing?.();
          }, DEFAULT_TIMEOUT_MS);
          open.closing = () => { clearTimeout(timer); resolve(); };
          line.transport.write(encodeFrame(id, FRAME_CLOSE, new Uint8Array(0)));
          return promise;
        },
      },
    };
  }

  close(): void {
    const line = this.line;
    this.line = null;
    if (line) this.end(line, "closed", "the hc connection was closed");
  }

  private async request<T>(method: string, params: Record<string, unknown>, timeoutMs: number, channel?: ChannelHandlers, given?: Line): Promise<T> {
    const line = given ?? this.current();
    const id = this.nextId++;
    let sentAt = Number.POSITIVE_INFINITY;
    const { promise, resolve, reject } = deferred<T>();
    let waitingHello = true;
    const timer = setTimeout(() => {
      if (waitingHello) {
        this.end(line, "timeout", `hc hello timed out after ${timeoutMs}ms`);
        return;
      }
      line.pending.delete(id);
      reject(new HcError("timeout", `hc ${method} timed out after ${timeoutMs}ms`));
      if (line.heardAt < sentAt) this.end(line, "timeout", "hc stopped answering");
    }, timeoutMs);
    line.pending.set(id, { resolve: resolve as (result: unknown) => void, reject, timer, ...(channel ? { channel } : {}) });
    void line.hello.then(() => {
      waitingHello = false;
      if (line.dead || !line.pending.has(id)) return;
      sentAt = performance.now();
      line.transport.write(encodeFrame(0, FRAME_DATA, JSON.stringify({ jsonrpc: "2.0", id, method, params })));
    }).catch((error: unknown) => {
      line.pending.delete(id);
      clearTimeout(timer);
      reject(error);
    });
    return promise;
  }

  private current(): Line {
    if (this.line && !this.line.dead) return this.line;
    const transport = this.spawn();
    const { promise: hello, resolve: helloDone, reject: helloFailed } = deferred<HelloInfo>();
    hello.catch(() => {});
    const line: Line = { transport, hello, pending: new Map(), channels: new Map(), early: new Map(), abandoned: new Set(), heardAt: performance.now(), dead: false };
    this.line = line;
    const fail = (kind: string, message: string) => {
      helloFailed(new HcError(kind, message));
      this.end(line, kind, message);
    };
    const helloTimer = setTimeout(() => fail("timeout", `hc connect did not answer hello within ${this.helloTimeoutMs}ms`), this.helloTimeoutMs);
    void hello.then(() => clearTimeout(helloTimer), () => clearTimeout(helloTimer));
    const readFrame = makeFrameReader((frame) => this.onFrame(line, frame), (reason) => this.end(line, "bad_frame", `hc sent an invalid frame (${reason})`));
    void (async () => {
      const decoder = new TextDecoder();
      let plain = "";
      let framed = false;
      try {
        for await (const chunk of transport.readable) {
          const value = chunk;
          if (line.dead) break;
          line.heardAt = performance.now();
          if (framed) { readFrame(value); continue; }
          const end = value.indexOf(0x0a);
          plain += decoder.decode(end === -1 ? value : value.subarray(0, end), { stream: end === -1 });
          if (plain.length > MAX_PAYLOAD_BYTES) { fail("bad_hello", "hc's hello answer is over its size limit"); return; }
          if (end === -1) continue;
          framed = true;
          const info = parseHello(plain);
          if (typeof info === "string") { fail("bad_hello", info); return; }
          helloDone(info);
          if (end + 1 < value.length) readFrame(value.subarray(end + 1));
        }
      } catch {
      }
      fail("closed", "hc connect ended");
    })();
    void transport.exited.then(() => fail("closed", "hc connect ended"), () => {});
    transport.write(new TextEncoder().encode(`${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { generation: HC_GENERATION, framed: true } })}\n`));
    return line;
  }

  private onFrame(line: Line, frame: Frame): void {
    if (line.dead) return;
    if (frame.channel === 0) {
      if (frame.kind === FRAME_DATA) this.onMessage(line, frame.payload);
      return;
    }
    const open = line.channels.get(frame.channel);
    if (!open) {
      if (line.abandoned.has(frame.channel)) {
        if (frame.kind === FRAME_CLOSE) line.abandoned.delete(frame.channel);
        return;
      }
      line.early.set(frame.channel, [...(line.early.get(frame.channel) ?? []), frame]);
      return;
    }
    if (frame.kind === FRAME_DATA) {
      if (!open.closing) {
        if (open.handlers.credit !== "manual") line.transport.write(encodeFrame(frame.channel, FRAME_CREDIT, credit(frame.payload.length)));
        open.handlers.onData(frame.payload);
      }
    } else if (frame.kind === FRAME_CLOSE) {
      line.channels.delete(frame.channel);
      open.closing?.();
      open.handlers.onClose(parseReason(frame.payload));
    }
  }

  private onMessage(line: Line, payload: Uint8Array): void {
    let message: unknown;
    try {
      message = JSON.parse(new TextDecoder().decode(payload));
    } catch {
      this.end(line, "bad_frame", "hc sent a message that is not JSON");
      return;
    }
    if (typeof message !== "object" || message === null || !("id" in message) || typeof message.id !== "number") return;
    const call = line.pending.get(message.id);
    const answered = "result" in message && typeof message.result === "object" && message.result !== null && "channel" in message.result ? message.result.channel : undefined;
    if (!call) {
      if (typeof answered === "number") {
        line.early.delete(answered);
        line.abandoned.add(answered);
        line.transport.write(encodeFrame(answered, FRAME_CLOSE, new Uint8Array(0)));
      }
      return;
    }
    line.pending.delete(message.id);
    clearTimeout(call.timer);
    if ("error" in message && typeof message.error === "object" && message.error !== null) {
      const error = message.error;
      const data = "data" in error && typeof error.data === "object" && error.data !== null ? error.data : null;
      const kind = data && "kind" in data && typeof data.kind === "string" ? data.kind : "error";
      call.reject(new HcReplyError(kind, "message" in error && typeof error.message === "string" ? error.message : "hc refused the call"));
      return;
    }
    const result = "result" in message ? message.result : null;
    const channel = typeof result === "object" && result !== null && "channel" in result ? result.channel : undefined;
    if (call.channel && typeof channel === "number") {
      line.channels.set(channel, { handlers: call.channel });
      const early = line.early.get(channel) ?? [];
      line.early.delete(channel);
      for (const frame of early) this.onFrame(line, frame);
    }
    call.resolve(result);
  }

  private end(line: Line, kind: string, message: string): void {
    if (line.dead) return;
    line.dead = true;
    this.onEnd?.(kind, message);
    if (this.line === line) this.line = null;
    for (const call of line.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new HcError(kind, message));
    }
    line.pending.clear();
    line.early.clear();
    line.abandoned.clear();
    const channels = [...line.channels.values()];
    line.channels.clear();
    for (const open of channels) {
      open.closing?.();
      open.handlers.onClose({ reason: "connection_lost" });
    }
    try { line.transport.kill(); } catch { }
  }
}

function credit(bytes: number): Uint8Array {
  const payload = new Uint8Array(4);
  new DataView(payload.buffer).setUint32(0, bytes, true);
  return payload;
}

function parseReason(payload: Uint8Array): Record<string, unknown> | null {
  if (payload.length === 0) return null;
  try {
    const reason: unknown = JSON.parse(new TextDecoder().decode(payload));
    return typeof reason === "object" && reason !== null && !Array.isArray(reason) ? reason as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export function parseHello(text: string): HelloInfo | string {
  let message: { result?: { generation?: unknown; framed?: unknown; version?: unknown; core?: { id?: unknown; name?: unknown }; methods?: unknown; features?: unknown }; error?: { message?: unknown } };
  try {
    message = JSON.parse(text);
  } catch {
    return "hc answered hello with something that is not JSON";
  }
  if (message.error) return `hc refused hello: ${typeof message.error.message === "string" ? message.error.message : "no reason given"}`;
  const result = message.result;
  if (result?.generation !== HC_GENERATION) return `hc speaks protocol generation ${String(result?.generation)}; Ovis speaks ${HC_GENERATION}`;
  if (result.framed !== true) return "hc did not switch the connection to framed mode";
  if (typeof result.version !== "string" || typeof result.core?.id !== "string" || typeof result.core.name !== "string") return "hc's hello is missing its version or core";
  const strings = (list: unknown): string[] => (Array.isArray(list) ? list.filter((item): item is string => typeof item === "string") : []);
  return { version: result.version, core: { id: result.core.id, name: result.core.name }, methods: strings(result.methods), features: strings(result.features) };
}
