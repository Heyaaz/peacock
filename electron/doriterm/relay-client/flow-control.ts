import { isOpen } from "./socket.js";
import { systemWakeClock, type WakeClock, watchWake } from "./wake-watch.js";
import { ACK_INTERVAL_BYTES, encodeAck, PING } from "./wire/index.js";

/** Counts binary bytes received on one relay socket and acks the running total every {@link ACK_INTERVAL_BYTES}. */
export class AckCounter {
  #received = 0;
  #acked = 0;

  ackFor(receivedBytes: number): string | undefined {
    this.#received += receivedBytes;
    if (this.#received - this.#acked < ACK_INTERVAL_BYTES) return undefined;
    this.#acked = this.#received;
    return encodeAck(this.#received);
  }
}

/** Sends `ping` every `intervalMs` while the socket is open (contract v1.2 C6). */
export function keepAlive(ws: WebSocket, intervalMs: number): () => void {
  const timer = setInterval(() => {
    if (isOpen(ws)) ws.send(PING);
  }, intervalMs);
  const stop = (): void => clearInterval(timer);
  ws.addEventListener("close", stop, { once: true });
  return stop;
}

/**
 * Calls `onSilent` once nothing has arrived on `ws` for `afterMs`, counting from now. A socket whose path died without a
 * FIN or RST (a laptop that slept, a VPN or route that dropped) never fires `close`, so only the relay's `pong` to each
 * `ping`, or any other message, shows the far side is still there (#2378). Silence is counted on the monotonic clock, so
 * a wall-clock change neither closes a healthy link nor delays a dead one.
 */
export function readDeadline(
  ws: Pick<WebSocket, "addEventListener" | "removeEventListener">,
  afterMs: number,
  onSilent: () => void,
  clock: Pick<WakeClock, "mono" | "after"> = systemWakeClock,
): () => void {
  let heardAt = clock.mono();
  const heard = (): void => {
    heardAt = clock.mono();
  };
  const check = (): void => {
    const quiet = clock.mono() - heardAt;
    if (quiet < afterMs) {
      cancel = clock.after(afterMs - quiet, check);
      return;
    }
    stop();
    onSilent();
  };
  let cancel = clock.after(afterMs, check);
  const stop = (): void => {
    cancel();
    ws.removeEventListener("message", heard);
  };
  ws.addEventListener("message", heard);
  ws.addEventListener("close", stop, { once: true });
  return stop;
}

/**
 * Calls `onLost` once, with why, when `ws` is lost without a close: silent for `silenceMs` ({@link readDeadline}), or
 * woken from a sleep it cannot have survived ({@link watchWake}, within 3 s of the wake instead of the silence bound).
 */
export function watchLiveness(
  ws: WebSocket,
  silenceMs: number,
  wakeClock: WakeClock | undefined,
  onLost: (reason: string) => void,
): () => void {
  const lost = (reason: string): void => {
    stop();
    onLost(reason);
  };
  const stopRead = readDeadline(
    ws,
    silenceMs,
    () => lost(`no answer from the relay for ${Math.ceil(silenceMs / 1000)} s`),
    wakeClock,
  );
  const stopWake = watchWake(ws, lost, wakeClock);
  const stop = (): void => {
    stopRead();
    stopWake();
  };
  return stop;
}
