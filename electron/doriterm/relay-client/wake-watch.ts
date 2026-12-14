import { IDLE_TIMEOUT_MS, PING, PONG } from "./wire/index.js";

export interface WakeClock {
  wall(): number;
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
export const WAKE_JUMP_MS = 10_000;
export const WAKE_PROBE_MS = 3_000;

export type WatchedSocket = Pick<WebSocket, "readyState" | "send" | "addEventListener" | "removeEventListener">;

const OPEN = 1;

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
