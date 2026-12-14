import { raceFastest } from "./fastest.js";
import { RelayCloseError } from "./link.js";
import type { RelayProofs } from "./pass-book.js";
import { type CreateSocket, defaultCreateSocket, relaySocketUrl, roomRoundTrip } from "./socket.js";
import type { WakeClock } from "./wake-watch.js";
import { WebSocketLink } from "./websocket-link.js";
import {
  CloseCode,
  CREDIT_QUERY,
  HOST_ID_PATTERN,
  PAIR_SLOT_PATTERN,
  PING_INTERVAL_MS,
  PROOF_QUERY,
  relayOriginOf,
  TRAFFIC_QUERY,
  type TrafficClass,
} from "./wire/index.js";

export interface ClientConnectOptions {
  readonly relayUrl: string;
  readonly hostId: string;
  readonly pairSlot?: string;
  readonly pingIntervalMs?: number;
  readonly createSocket?: CreateSocket;
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly proofs?: Pick<RelayProofs, "proof" | "refused"> | undefined;
  readonly bestOf?: number | undefined;
  readonly wakeClock?: WakeClock | undefined;
  readonly traffic?: TrafficClass | undefined;
}

export const RELAY_BEST_OF = 3;
export const RELAY_BEST_OF_GRACE_MS = 150;
export const RELAY_BEST_OF_PORTS: readonly string[] = ["8443", "2053"];
export const RELAY_PROBE_TIMEOUT_MS = 1_500;

export const RELAY_CONNECT_TIMEOUT_MS = 10_000;

function cancelledBy(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("the relay session was cancelled");
}

function isSingleRoute(relayUrl: string): boolean {
  if (!URL.canParse(relayUrl)) return true;
  const { hostname } = new URL(relayUrl);
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.startsWith("[") ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)
  );
}

export function clientSocketCount(
  options: Pick<ClientConnectOptions, "relayUrl" | "pairSlot" | "proofs" | "bestOf">,
): number {
  if (options.pairSlot !== undefined || options.proofs !== undefined) return 1;
  const count = options.bestOf ?? (isSingleRoute(options.relayUrl) ? 1 : RELAY_BEST_OF);
  return Math.max(1, Math.floor(count));
}

export async function connectRelayClient(options: ClientConnectOptions): Promise<WebSocketLink> {
  const { hostId, pairSlot } = options;
  if (!HOST_ID_PATTERN.test(hostId)) throw new Error(`invalid hostId ${hostId}`);
  if (pairSlot !== undefined && !PAIR_SLOT_PATTERN.test(pairSlot)) throw new Error(`invalid pairing slot ${pairSlot}`);
  const { signal } = options;
  if (signal?.aborted === true) throw cancelledBy(signal);
  const count = clientSocketCount(options);
  if (count === 1) return openSocket(options).opened;
  const entrants = Array.from({ length: count }, (_, index) => {
    const { ws, opened } = openSocket(options, index);
    return {
      opened,
      roundTrip: () => roomRoundTrip(ws, RELAY_PROBE_TIMEOUT_MS),
      discard: (link: WebSocketLink) => link.close(),
    };
  });
  return raceFastest(entrants, { graceMs: RELAY_BEST_OF_GRACE_MS, signal });
}

function socketRelayUrl(relayUrl: string, index: number): string {
  const port = RELAY_BEST_OF_PORTS[index - 1];
  if (port === undefined) return relayUrl;
  const url = new URL(relaySocketUrl(relayUrl, "/"));
  if (url.protocol !== "wss:" || url.port !== "") return relayUrl;
  url.port = port;
  return url.toString();
}

function openSocket(
  options: ClientConnectOptions,
  index = 0,
): {
  readonly ws: WebSocket;
  readonly opened: Promise<WebSocketLink>;
} {
  const { hostId, pairSlot, signal } = options;
  const relayUrl = socketRelayUrl(options.relayUrl, index);
  const query = new URLSearchParams(pairSlot === undefined ? [] : [["pair", pairSlot]]);
  query.set(...CREDIT_QUERY);
  const relayOrigin = relayOriginOf(relaySocketUrl(options.relayUrl, "/"));
  const proof = options.proofs?.proof("client", hostId, relayOrigin);
  if (proof !== undefined) query.set(PROOF_QUERY, proof);
  if (options.traffic !== undefined) query.set(TRAFFIC_QUERY, options.traffic);
  const url = relaySocketUrl(relayUrl, `/v1/client/${hostId}?${query.toString()}`);
  const ws = (options.createSocket ?? defaultCreateSocket)(url);
  const link = new WebSocketLink(ws, options.pingIntervalMs ?? PING_INTERVAL_MS, {
    credit: true,
    wakeClock: options.wakeClock,
  });
  if (proof !== undefined) {
    link.onClose((error) => {
      if (error instanceof RelayCloseError && error.code === CloseCode.PassRefused)
        options.proofs?.refused(relayOrigin, proof);
    });
  }
  const path = relaySocketUrl(relayUrl, `/v1/client/${hostId}`);
  const timeoutMs = options.timeoutMs ?? RELAY_CONNECT_TIMEOUT_MS;
  const opened = new Promise<WebSocketLink>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    function settle(): boolean {
      if (settled) return false;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      return true;
    }
    function fail(error: Error): void {
      if (!settle()) return;
      if (ws.readyState === WebSocket.CONNECTING) ws.close();
      link.close();
      reject(error);
    }
    function onAbort(): void {
      if (signal !== undefined) fail(cancelledBy(signal));
    }
    timer = setTimeout(() => fail(new Error(`relay socket to ${path} did not open within ${timeoutMs} ms`)), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    ws.addEventListener(
      "open",
      () => {
        if (settle()) resolve(link);
      },
      { once: true },
    );
    link.onClose((error) => {
      if (!settle()) return;
      reject(error ?? new Error(`relay socket to ${path} closed before opening`));
    });
  });
  return { ws, opened };
}
