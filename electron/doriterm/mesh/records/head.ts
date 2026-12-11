import { base64urlEncode } from "../../crypto/index.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hashOf } from "./codec.js";
import type { Signed } from "./types.js";

/**
 * A record set's version, the same on every device that holds the same set (#3271): how many records, and the SHA-256 of
 * their hashes in sorted order, so the order a device stored them in does not matter. The set only grows, so two devices
 * whose heads differ hold different records, and one that holds fewer is behind.
 */
export interface RecordsHead {
  readonly count: number;
  readonly digest: string;
}

const encoder = new TextEncoder();

export function recordsHead(records: readonly Signed[]): RecordsHead {
  const hashes = records.map(hashOf).toSorted();
  return { count: records.length, digest: base64urlEncode(sha256(encoder.encode(hashes.join("\n")))) };
}
