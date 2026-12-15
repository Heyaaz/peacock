import { base64urlEncode } from "../../crypto/index.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hashOf } from "./codec.js";
import type { Signed } from "./types.js";

export interface RecordsHead {
  readonly count: number;
  readonly digest: string;
}

const encoder = new TextEncoder();

export function recordsHead(records: readonly Signed[]): RecordsHead {
  const hashes = records.map(hashOf).toSorted();
  return { count: records.length, digest: base64urlEncode(sha256(encoder.encode(hashes.join("\n")))) };
}
