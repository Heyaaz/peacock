import type { ClientSuite } from "./client-flight.js";
import { bytesEqual } from "./encoding.js";
import { CloseCode, SecureLinkError } from "./link.js";
import { readSuiteRecord, usableForSessionPq } from "./suite-record.js";

/**
 * A pinned host refused the hybrid kinds twice (4414, then again): the client never falls back to X25519 for it, so the
 * connection fails with this name instead (contract v1.14 "Choosing a kind").
 */
export class PqHandshakeRefusedError extends Error {
  override readonly name = "PqHandshakeRefusedError";
  readonly code = "PQ_HANDSHAKE_REFUSED";
}

/**
 * What to offer a host, from the record this client pinned for it (raw bytes as received; undefined: not pinned). Not
 * pinned: an X25519 kind with the `"pq":1` opt-in. Pinned to a record that verifies and lists the hybrid suite:
 * session-pq with its key while it is unexpired and not known stale, else session-pq-eph. A pin that no longer
 * verifies is still a pin: session-pq-eph, never an X25519 kind.
 */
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

/** Whether a session offered `suite` may carry early stream bytes: every kind but session-pq-eph does. */
export const earlyAllowed = (suite: ClientSuite): boolean => suite.kind !== "hybrid" || suite.kemKey !== undefined;

/**
 * The pin after a session's message 2 carried `received` (undefined: none). A record that does not verify for this host,
 * or whose seq is below the pinned one, leaves the pin as it was. A valid record that lists the hybrid suite becomes the
 * pin; a valid one that does not is the host's signed rollback, and unpins.
 */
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

/**
 * Dials with what {@link suiteFor} chose; a 4414 (the host no longer holds the key it named) is retried once, on a fresh
 * attempt, with session-pq-eph, which needs no static key. A second refusal is {@link PqHandshakeRefusedError}; any
 * other failure is the caller's, untouched.
 */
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
