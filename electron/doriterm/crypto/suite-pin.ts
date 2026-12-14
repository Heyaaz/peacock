import type { ClientSuite } from "./client-flight.js";
import { bytesEqual } from "./encoding.js";
import { CloseCode, SecureLinkError } from "./link.js";
import { readSuiteRecord, usableForSessionPq } from "./suite-record.js";

export class PqHandshakeRefusedError extends Error {
  override readonly name = "PqHandshakeRefusedError";
  readonly code = "PQ_HANDSHAKE_REFUSED";
}

export function suiteFor(
  pinned: Uint8Array | undefined,
  hostId: string,
  now: number,
  options: { readonly staleKey?: boolean } = {},
): ClientSuite {
  if (pinned === undefined) return { kind: "opt-in" };
  const read = readSuiteRecord(pinned, { hostId });
  if (!read.ok) return { kind: "hybrid" };
  if (!read.record.suites.hybrid) return { kind: "opt-in" };
  if (options.staleKey === true || !usableForSessionPq(read.record, now)) return { kind: "hybrid" };
  return { kind: "hybrid", kemKey: read.record.kemKey };
}

export const earlyAllowed = (suite: ClientSuite): boolean => suite.kind !== "hybrid" || suite.kemKey !== undefined;

export function pinAfter(
  pinned: Uint8Array | undefined,
  received: Uint8Array | undefined,
  hostId: string,
): { readonly record: Uint8Array | undefined; readonly changed: boolean } {
  const unchanged = { record: pinned, changed: false };
  if (received === undefined) return unchanged;
  const current = pinned === undefined ? undefined : readSuiteRecord(pinned, { hostId });
  const read = readSuiteRecord(received, { hostId, minSeq: current?.ok === true ? current.record.seq : undefined });
  if (!read.ok) return unchanged;
  if (!read.record.suites.hybrid) return { record: undefined, changed: pinned !== undefined };
  if (pinned !== undefined && bytesEqual(pinned, received)) return unchanged;
  return { record: received.slice(), changed: true };
}

const stale = (error: unknown): boolean =>
  error instanceof SecureLinkError && error.code === CloseCode.StaleSuiteRecord;

export async function dialWithSuite<T>(
  pinned: Uint8Array | undefined,
  hostId: string,
  now: number,
  attempt: (suite: ClientSuite) => Promise<T>,
): Promise<T> {
  try {
    return await attempt(suiteFor(pinned, hostId, now));
  } catch (error) {
    if (!stale(error)) throw error;
  }
  try {
    return await attempt(suiteFor(pinned, hostId, now, { staleKey: true }));
  } catch (error) {
    if (stale(error))
      throw new PqHandshakeRefusedError("the host refused the hybrid key exchange twice", { cause: error });
    throw error;
  }
}
