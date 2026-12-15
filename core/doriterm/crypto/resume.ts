import { blake2s } from "@noble/hashes/blake2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { bytesEqual, concatBytes, utf8 } from "./encoding.js";
import { noiseHkdf } from "./noise/symmetric-state.js";

export const RESUME_KIND = 0x04;
export const RESUME_ID_LENGTH = 16;
const MAC_LENGTH = 32;
const COUNTER_LENGTH = 4;
export const RESUME_REQUEST_LENGTH = 1 + RESUME_ID_LENGTH + 3 * COUNTER_LENGTH + MAC_LENGTH;
export const RESUME_ANSWER_LENGTH = 1 + 2 * COUNTER_LENGTH + MAC_LENGTH;
export const RESUME_ANSWER_TIMEOUT_MS = 10_000;

export interface ResumeKeys {
  readonly id: Uint8Array;
  readonly mac: Uint8Array;
}

export interface RecordCounters {
  readonly sent: number;
  readonly received: number;
}

export interface ResumeRequest extends RecordCounters {
  readonly generation: number;
}

const INFO = utf8("doriface-resume-v2");
const REQUEST_LABEL = utf8("resume-request");
const ANSWER_LABEL = utf8("resume-answer");

export function resumeKeys(sessionSecret: Uint8Array): ResumeKeys {
  const [id, mac] = noiseHkdf(sessionSecret, INFO, 2);
  if (id === undefined || mac === undefined) throw new Error("HKDF returned too few outputs");
  return { id: id.slice(0, RESUME_ID_LENGTH), mac };
}

function u32(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffff_ffff) throw new RangeError(`not a u32: ${value}`);
  const bytes = new Uint8Array(COUNTER_LENGTH);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

const readU32 = (bytes: Uint8Array, at: number): number =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(at, true);

const counterBytes = (counters: RecordCounters): Uint8Array => concatBytes(u32(counters.sent), u32(counters.received));

const requestBytes = (request: ResumeRequest): Uint8Array =>
  concatBytes(u32(request.generation), counterBytes(request));

const requestMac = (keys: ResumeKeys, request: ResumeRequest): Uint8Array =>
  hmac(blake2s, keys.mac, concatBytes(REQUEST_LABEL, keys.id, requestBytes(request)));

const answerMac = (keys: ResumeKeys, request: ResumeRequest, answer: RecordCounters): Uint8Array =>
  hmac(blake2s, keys.mac, concatBytes(ANSWER_LABEL, keys.id, requestBytes(request), counterBytes(answer)));

export const isResumeRequest = (bytes: Uint8Array): boolean =>
  bytes.byteLength === RESUME_REQUEST_LENGTH && bytes[0] === RESUME_KIND;

export function resumeRequestId(bytes: Uint8Array): Uint8Array | undefined {
  return isResumeRequest(bytes) ? bytes.slice(1, 1 + RESUME_ID_LENGTH) : undefined;
}

export function encodeResumeRequest(keys: ResumeKeys, request: ResumeRequest): Uint8Array {
  return concatBytes(Uint8Array.of(RESUME_KIND), keys.id, requestBytes(request), requestMac(keys, request));
}

export function decodeResumeRequest(keys: ResumeKeys, bytes: Uint8Array): ResumeRequest | undefined {
  if (!isResumeRequest(bytes)) return undefined;
  if (!bytesEqual(bytes.subarray(1, 1 + RESUME_ID_LENGTH), keys.id)) return undefined;
  const at = 1 + RESUME_ID_LENGTH;
  const request = {
    generation: readU32(bytes, at),
    sent: readU32(bytes, at + COUNTER_LENGTH),
    received: readU32(bytes, at + 2 * COUNTER_LENGTH),
  };
  const mac = bytes.subarray(at + 3 * COUNTER_LENGTH);
  return bytesEqual(mac, requestMac(keys, request)) ? request : undefined;
}

export function encodeResumeAnswer(keys: ResumeKeys, request: ResumeRequest, answer: RecordCounters): Uint8Array {
  return concatBytes(Uint8Array.of(RESUME_KIND), counterBytes(answer), answerMac(keys, request, answer));
}

export function decodeResumeAnswer(
  keys: ResumeKeys,
  request: ResumeRequest,
  bytes: Uint8Array,
): RecordCounters | undefined {
  if (bytes.byteLength !== RESUME_ANSWER_LENGTH || bytes[0] !== RESUME_KIND) return undefined;
  const answer = { sent: readU32(bytes, 1), received: readU32(bytes, 1 + COUNTER_LENGTH) };
  const mac = bytes.subarray(1 + 2 * COUNTER_LENGTH);
  return bytesEqual(mac, answerMac(keys, request, answer)) ? answer : undefined;
}
