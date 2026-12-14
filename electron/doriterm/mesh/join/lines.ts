import { CloseCode, type Unsubscribe } from "../../crypto/index.js";
import type { Signed } from "../records/types.js";
import { parseLine } from "./line-parse.js";

export const MAX_LINE_BYTES = 256 * 1024;
export const MAX_QUEUED_LINES = 256;
export const MAX_QUEUED_BYTES = 4 * 1024 * 1024;

export type MeshLine =
  | {
      readonly t: "hello";
      readonly v: 2;
      readonly mesh: string;
      readonly heads: readonly string[];
      readonly n: Readonly<Record<string, number>>;
      readonly reads?: readonly number[] | undefined;
    }
  | { readonly t: "want"; readonly hashes: readonly string[] }
  | {
      readonly t: "offer";
      readonly mesh: string;
      readonly inviter: string;
      readonly nonce: string;
      readonly commit?: string | undefined;
    }
  | { readonly t: "card"; readonly body: string; readonly sig: string; readonly sas?: string | undefined }
  | { readonly t: "reveal"; readonly Ni: string }
  | { readonly t: "confirm" }
  | { readonly t: "abort" }
  | { readonly t: "resume"; readonly nonce: string }
  | { readonly t: "leave"; readonly card: Signed }
  | { readonly t: "records"; readonly records: readonly Signed[] }
  | { readonly t: "done"; readonly mesh: string }
  | { readonly t: "refused"; readonly reason: string };

export type LineType = MeshLine["t"];

export const INVITER_EXPECTS: readonly LineType[] = ["card", "refused"];
export const JOINER_EXPECTS: readonly LineType[] = ["offer", "refused"];
export const ROSTER_EXPECTS: readonly LineType[] = ["card", "leave", "resume", "refused"];
export const SYNC_EXPECTS: readonly LineType[] = ["hello", "want", "records", "done", "refused"];

export interface LineLink {
  send(bytes: Uint8Array): void;
  onData(listener: (bytes: Uint8Array) => void): Unsubscribe;
  onClose(listener: (error: Error | undefined) => void): Unsubscribe;
  close(code?: number, reason?: string): void;
}

const encoder = new TextEncoder();

export class MeshProtocolError extends Error {}

export function recordLines(records: readonly Signed[], maxBytes = MAX_LINE_BYTES): MeshLine[] {
  const frame = encoder.encode(`${JSON.stringify({ t: "records", records: [] })}\n`).byteLength;
  const lines: MeshLine[] = [];
  let batch: Signed[] = [];
  let bytes = frame;
  for (const record of records) {
    const recordBytes = encoder.encode(JSON.stringify(record)).byteLength;
    if (batch.length > 0 && bytes + 1 + recordBytes > maxBytes) {
      lines.push({ t: "records", records: batch });
      batch = [];
      bytes = frame;
    }
    bytes += (batch.length > 0 ? 1 : 0) + recordBytes;
    batch.push(record);
  }
  if (batch.length > 0) lines.push({ t: "records", records: batch });
  return lines;
}

export class MeshLines {
  readonly ended: Promise<Error>;
  readonly #link: LineLink;
  readonly #queue: { readonly line: MeshLine; readonly bytes: number }[] = [];
  readonly #waiters: PromiseWithResolvers<MeshLine>[] = [];
  readonly #ended = Promise.withResolvers<Error>();
  readonly #unsubscribe: readonly Unsubscribe[];
  #expected: ReadonlySet<LineType>;
  #queuedBytes = 0;
  #buffer = "";
  #closed: Error | undefined;

  constructor(link: LineLink, expected: readonly LineType[]) {
    this.ended = this.#ended.promise;
    this.#link = link;
    this.#expected = new Set(expected);
    const decoder = new TextDecoder();
    this.#unsubscribe = [
      link.onData((bytes) => this.#receive(decoder.decode(bytes, { stream: true }))),
      link.onClose((error) => this.#end(error ?? new Error("the session closed"))),
    ];
  }

  get closed(): Error | undefined {
    return this.#closed;
  }

  expect(...types: LineType[]): void {
    this.#expected = new Set(types);
    const stray = this.#queue.find(({ line }) => !this.#expected.has(line.t));
    if (stray !== undefined) this.#unexpected(stray.line.t);
  }

  send(line: MeshLine): void {
    const bytes = encoder.encode(`${JSON.stringify(line)}\n`);
    if (bytes.byteLength > MAX_LINE_BYTES) throw new Error("a mesh line exceeds 256 KiB");
    this.#link.send(bytes);
  }

  next(): Promise<MeshLine> {
    const queued = this.#queue.shift();
    if (queued !== undefined) {
      this.#queuedBytes -= queued.bytes;
      return Promise.resolve(queued.line);
    }
    if (this.#closed !== undefined) return Promise.reject(this.#closed);
    const waiter = Promise.withResolvers<MeshLine>();
    this.#waiters.push(waiter);
    return waiter.promise;
  }

  refuse(code: number, reason: string): void {
    if (this.#closed === undefined) this.send({ t: "refused", reason });
    this.close(code, reason);
  }

  close(code: number, reason: string): void {
    this.#end(code === CloseCode.CryptoFailure ? new MeshProtocolError(reason) : new Error(reason));
    this.#link.close(code, reason);
  }

  detach(): void {
    for (const unsubscribe of this.#unsubscribe) unsubscribe();
    this.#end(new Error("the join is over"));
  }

  #receive(text: string): void {
    if (this.#closed !== undefined) return;
    this.#buffer += text;
    let start = 0;
    for (let end = this.#buffer.indexOf("\n"); end !== -1; end = this.#buffer.indexOf("\n", start)) {
      const raw = this.#buffer.slice(start, end);
      start = end + 1;
      const bytes = encoder.encode(raw).byteLength;
      const line = bytes < MAX_LINE_BYTES ? parseLine(raw) : undefined;
      if (line === undefined) return this.close(CloseCode.CryptoFailure, "malformed mesh line");
      if (line !== "unknown" && !this.#deliver(line, bytes)) return;
    }
    this.#buffer = this.#buffer.slice(start);
    if (encoder.encode(this.#buffer).byteLength >= MAX_LINE_BYTES) {
      this.close(CloseCode.CryptoFailure, "a mesh line exceeds 256 KiB");
    }
  }

  #deliver(line: MeshLine, bytes: number): boolean {
    if (!this.#expected.has(line.t)) return this.#unexpected(line.t);
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      waiter.resolve(line);
      return true;
    }
    if (this.#queue.length >= MAX_QUEUED_LINES || this.#queuedBytes + bytes > MAX_QUEUED_BYTES) {
      this.close(CloseCode.CryptoFailure, "too many unread mesh lines");
      return false;
    }
    this.#queue.push({ line, bytes });
    this.#queuedBytes += bytes;
    return true;
  }

  #unexpected(type: LineType): false {
    this.#queue.length = 0;
    this.#queuedBytes = 0;
    this.close(CloseCode.CryptoFailure, `unexpected ${type} line`);
    return false;
  }

  #end(error: Error): void {
    if (this.#closed !== undefined) return;
    this.#closed = error;
    this.#ended.resolve(error);
    for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
  }
}
