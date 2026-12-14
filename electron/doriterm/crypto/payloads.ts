import { concatBytes, utf8 } from "./encoding.js";
import { checkName } from "./machine-name.js";
import { SUITE_RECORD_MAX } from "./suite-record.js";

const MAX_LINE = 256;
const MAX_DEVICE_NAME = 64;
export const MAX_EARLY_BYTES = 4096;
const MAX_LAN_URLS = 8;
const LF = 0x0a;

export class PayloadError extends Error {
  override readonly name = "PayloadError";
}

const UNSAFE_NAME_CHARACTER = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

function deviceName(name: string): string {
  const trimmed = name.trim();
  if (trimmed === "" || trimmed.length > MAX_DEVICE_NAME) {
    throw new PayloadError(`a device name is 1-${MAX_DEVICE_NAME} characters`);
  }
  if (UNSAFE_NAME_CHARACTER.test(trimmed)) throw new PayloadError("a device name cannot contain control characters");
  if (!trimmed.isWellFormed()) throw new PayloadError("a device name cannot contain a lone surrogate");
  return trimmed;
}

function meshName(name: string): string {
  if (!checkName(name)) throw new PayloadError("a mesh name is 1-32 of a-z 0-9 . _ -, starting with a letter or digit");
  return name;
}

const line = (value: object): Uint8Array => utf8(`${JSON.stringify({ v: 1, ...value })}\n`);

function splitLine(payload: Uint8Array): {
  readonly fields: Readonly<Record<string, unknown>>;
  readonly rest: Uint8Array;
} {
  const end = payload.subarray(0, MAX_LINE).indexOf(LF);
  if (end === -1) throw new PayloadError(`a handshake payload starts with a JSON line of at most ${MAX_LINE} bytes`);
  let fields: unknown;
  try {
    fields = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(0, end)));
  } catch (error) {
    throw new PayloadError("the handshake payload line is not UTF-8 JSON", { cause: error });
  }
  if (typeof fields !== "object" || fields === null || Array.isArray(fields) || !("v" in fields) || fields.v !== 1) {
    throw new PayloadError("the handshake payload line must be a JSON object with v = 1");
  }
  return { fields: Object.fromEntries(Object.entries(fields)), rest: payload.subarray(end + 1) };
}

export type Stream = "hc" | "mesh" | "push" | "roster" | "mcp" | "attached" | "restore-owner";

const takesEarly = (stream: Stream | undefined): boolean => stream === undefined || stream === "hc";

const streamField = (stream: Stream | undefined): { readonly stream?: Stream } =>
  stream === undefined ? {} : { stream };

export const RECORD_BATCH_VERSION = 1;

export interface HandshakePayloadOptions {
  readonly recordBatching?: boolean | undefined;
  readonly pq?: boolean | undefined;
}

const batchField = (options?: HandshakePayloadOptions): { readonly batch?: typeof RECORD_BATCH_VERSION } =>
  options?.recordBatching === true ? { batch: RECORD_BATCH_VERSION } : {};

const pqField = (options?: HandshakePayloadOptions): { readonly pq?: 1 } => (options?.pq === true ? { pq: 1 } : {});

const lineFields = (options?: HandshakePayloadOptions): object => ({ ...batchField(options), ...pqField(options) });

export const encodePairingHello = (name: string, stream?: "mesh", options?: HandshakePayloadOptions): Uint8Array =>
  line({
    name: stream === "mesh" ? meshName(name) : deviceName(name),
    ...streamField(stream),
    ...lineFields(options),
  });

export function encodeSessionHello(
  early: Uint8Array = new Uint8Array(0),
  stream?: Stream,
  options?: HandshakePayloadOptions,
): Uint8Array {
  if (early.byteLength > MAX_EARLY_BYTES) throw new PayloadError(`at most ${MAX_EARLY_BYTES} early bytes`);
  if (!takesEarly(stream) && early.byteLength > 0)
    throw new PayloadError(`the ${stream} stream carries no early bytes`);
  return concatBytes(line({ ...streamField(stream), ...lineFields(options) }), early);
}

export type Hello =
  | {
      readonly kind: "pairing";
      readonly name: string;
      readonly stream: "mesh" | undefined;
      readonly recordBatching?: true;
      readonly pq?: true;
    }
  | {
      readonly kind: "session";
      readonly early: Uint8Array;
      readonly stream: Stream | undefined;
      readonly recordBatching?: true;
      readonly pq?: true;
    };

function streamOf(value: unknown, pairing: boolean): Stream | undefined {
  if (
    value === undefined ||
    value === "mesh" ||
    ((value === "hc" ||
      value === "push" ||
      value === "roster" ||
      value === "mcp" ||
      value === "attached" ||
      value === "restore-owner") &&
      !pairing)
  )
    return value;
  throw new PayloadError(`stream ${JSON.stringify(value)} is not valid on a ${pairing ? "pairing" : "session"}`);
}

export function decodeHello(
  pattern: "IK" | "IKpsk2",
  payload: Uint8Array,
  options: { readonly early?: boolean } = {},
): Hello {
  const { fields, rest } = splitLine(payload);
  const recordBatching = fields["batch"] === RECORD_BATCH_VERSION ? ({ recordBatching: true } as const) : {};
  const pq = fields["pq"] === 1 ? ({ pq: true } as const) : {};
  if (pattern === "IK") {
    const stream = streamOf(fields["stream"], false);
    if (rest.byteLength > MAX_EARLY_BYTES) throw new PayloadError(`at most ${MAX_EARLY_BYTES} early bytes`);
    if ((!takesEarly(stream) || options.early === false) && rest.byteLength > 0)
      throw new PayloadError(`the ${stream ?? "hc"} stream carries no early bytes on this kind`);
    return { kind: "session", early: rest.slice(), stream, ...recordBatching, ...pq };
  }
  const stream = streamOf(fields["stream"], true);
  const name = fields["name"];
  if (typeof name !== "string") throw new PayloadError('a pairing hello carries {"name": string}');
  if (rest.byteLength > 0) throw new PayloadError("a pairing hello carries nothing after its line");
  if (stream === "mesh") return { kind: "pairing", name: meshName(name), stream, ...recordBatching, ...pq };
  return { kind: "pairing", name: deviceName(name), stream: undefined, ...recordBatching, ...pq };
}

const LAN_URL = /^ws:\/\/(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9A-Fa-f:.]+\]):(\d{1,5})\/v1\/e2ee$/;

function lanUrl(value: unknown): string {
  const match = typeof value === "string" ? LAN_URL.exec(value) : null;
  const port = Number(match?.[1]);
  if (typeof value !== "string" || match === null || !URL.canParse(value) || port < 1 || port > 65_535) {
    throw new PayloadError(`not a LAN e2ee URL: ${String(value)}`);
  }
  return value;
}

export function fitLanUrls(lanUrls: readonly string[], options?: HandshakePayloadOptions): readonly string[] {
  const fitted: string[] = [];
  const extra = lineFields(options);
  for (const url of lanUrls.slice(0, MAX_LAN_URLS)) {
    if (line({ lan: [...fitted, lanUrl(url)], ...extra }).byteLength > MAX_LINE) break;
    fitted.push(url);
  }
  return fitted;
}

export function encodeReply(
  lanUrls: readonly string[],
  options?: HandshakePayloadOptions,
  record?: Uint8Array,
): Uint8Array {
  if (lanUrls.length > MAX_LAN_URLS) throw new PayloadError(`at most ${MAX_LAN_URLS} LAN URLs`);
  if (record !== undefined && record.byteLength > SUITE_RECORD_MAX)
    throw new PayloadError("the suite record is too long");
  const encoded = line({ lan: lanUrls.map(lanUrl), ...lineFields({ ...options, pq: record !== undefined }) });
  if (encoded.byteLength > MAX_LINE) throw new PayloadError(`the reply line exceeds ${MAX_LINE} bytes`);
  return record === undefined ? encoded : concatBytes(encoded, record);
}

export interface ReplyPayload {
  readonly lanUrls: readonly string[];
  readonly recordBatching: boolean;
  readonly record?: Uint8Array;
}

export function decodeReplyPayload(payload: Uint8Array, options: { readonly record?: boolean } = {}): ReplyPayload {
  const { fields, rest } = splitLine(payload);
  const lan = fields["lan"];
  if (!Array.isArray(lan) || lan.length > MAX_LAN_URLS) throw new PayloadError('a reply is {"v":1,"lan":[…]}');
  const reply = { lanUrls: lan.map(lanUrl), recordBatching: fields["batch"] === RECORD_BATCH_VERSION };
  if (rest.byteLength === 0) return reply;
  if (options.record !== true || fields["pq"] !== 1 || rest.byteLength > SUITE_RECORD_MAX) {
    throw new PayloadError("a reply carries nothing after its line but a suite record the client asked for");
  }
  return { ...reply, record: rest.slice() };
}

export function decodeReply(payload: Uint8Array): readonly string[] {
  return decodeReplyPayload(payload).lanUrls;
}
