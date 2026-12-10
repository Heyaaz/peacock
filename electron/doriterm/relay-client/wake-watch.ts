import { IDLE_TIMEOUT_MS, PING, PONG } from "./wire/index.js";

/** The clocks and timers a wake watch reads; tests pass fake time. */
export interface WakeClock {
  /** Wall time in ms (`Date.now`): jumps forward over a real suspend, and moves on NTP or a manual change. */
  wall(): number;
  /** Monotonic time in ms (`performance.now`): runs through a stopped process, and on Linux and macOS stops in a suspend. */
  mono(): number;
  every(ms: number, tick: () => void): () => void;
  after(ms: number, fire: () => void): () => void;
}

export const systemWakeClock: WakeClock = {
  wall: () => Date.now(),
  mono: () => performance.now(),
  every: (ms, tick) => {
    const timer = setInterval(tick, ms);
    return () => clearInterval(timer);
  },
  after: (ms, fire) => {
    const timer = setTimeout(fire, ms);
    return () => clearTimeout(timer);
  },
};

export const WAKE_TICK_MS = 2_000;
/** A tick this much later than due on either clock means the machine slept, the process was stopped, or the clock moved. */
export const WAKE_JUMP_MS = 10_000;
/** How long the one ping after a wake may go unanswered before the link counts as lost. */
export const WAKE_PROBE_MS = 3_000;

export type WatchedSocket = Pick<WebSocket, "readyState" | "send" | "addEventListener" | "removeEventListener">;

const OPEN = 1;

/**
 * Calls `onLost` when `ws` cannot have survived a sleep (#3485). A timer ticks every 2 s; a tick more than 10 s late on
 * the wall clock or the monotonic clock is a wake. Monotonic time that ran on past the relay's 90 s reap (a stopped
 * process, or a suspend on a system whose monotonic clock runs through it) means the relay has already dropped the
 * socket, so it is lost at once. Any other wake, a wall-clock change without sleep included, sends one `ping` and loses
 * the socket only when no `pong` came back within 3 s: a healthy link costs one ping and nothing else. The relay sees a
 * ping or a fresh connection, both of which it already handles, so the wire is unchanged.
 */
export function watchWake(
  ws: WatchedSocket,
  onLost: (reason: string) => void,
  clock: WakeClock = systemWakeClock,
): () => void {
  let wall = clock.wall();
  let mono = clock.mono();
  let cancelProbe: (() => void) | undefined;
  let answered = false;
  const heard = (event: MessageEvent): void => {
    if (event.data !== PONG) return;
    answered = true;
    cancelProbe?.();
    cancelProbe = undefined;
  };
  const stop = (): void => {
    stopTicks();
    cancelProbe?.();
    cancelProbe = undefined;
    ws.removeEventListener("message", heard);
    ws.removeEventListener("close", stop);
  };
  const lost = (reason: string): void => {
    stop();
    onLost(reason);
  };
  const probe = (): void => {
    if (cancelProbe !== undefined || ws.readyState !== OPEN) return;
    answered = false;
    ws.send(PING);
    if (answered) return;
    cancelProbe = clock.after(WAKE_PROBE_MS, () => {
      cancelProbe = undefined;
      if (!answered) lost(`no answer from the relay within ${WAKE_PROBE_MS / 1000} s of waking`);
    });
  };
  const tick = (): void => {
    const [nowWall, nowMono] = [clock.wall(), clock.mono()];
    const monoLate = nowMono - mono - WAKE_TICK_MS;
    const wallLate = Math.abs(nowWall - wall - WAKE_TICK_MS);
    [wall, mono] = [nowWall, nowMono];
    if (monoLate > IDLE_TIMEOUT_MS) {
      return lost(`slept ${Math.round(monoLate / 1000)} s, past the relay's ${IDLE_TIMEOUT_MS / 1000} s reap`);
    }
    if (Math.max(monoLate, wallLate) > WAKE_JUMP_MS) probe();
  };
  const stopTicks = clock.every(WAKE_TICK_MS, tick);
  ws.addEventListener("message", heard);
  ws.addEventListener("close", stop);
  return stop;
}
