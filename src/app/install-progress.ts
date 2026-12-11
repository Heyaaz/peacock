import { t } from "../i18n";

/**
 * HOW LONG THE GJC DOWNLOAD HAS LEFT, for the install step's progress line (#279).
 *
 * The installer reports only the bytes received so far and, when the server says it, the size. The
 * speed is worked out here from how the bytes came in, and the time left is said only when both the
 * size and the speed are known: an estimate from a speed of one reading, or from a size the server
 * never gave, would be a guess shown as a fact. Adapted from OpenBot's setup progress (MIT).
 */

/** The bytes received at one moment (`Date.now()`). */
export interface SpeedSample {
  at: number;
  bytes: number;
}

/** How far back the speed looks: recent enough to follow a connection that speeds up or slows down. */
const WINDOW_MS = 10_000;
/** How long the readings must span before the speed is steady enough to say a time from. */
const STEADY_MS = 2_000;
/** Progress arrives with every chunk; one reading per this long is plenty, and keeps the list short. */
const SAMPLE_GAP_MS = 500;

/**
 * `samples` with `sample` added, kept to about the last `WINDOW_MS` and to one reading every
 * `SAMPLE_GAP_MS`. Bytes that went backwards are a new download, which starts the readings over.
 *
 * The last reading is the newest, standing in for the moment now: each new one replaces it until a
 * gap has passed since the reading before it, and only then does it stay as a reading of its own.
 * (Judging the gap from the newest reading itself never fires, as progress arrives with every
 * chunk, so the list stayed [first, newest] and the first one aged out of the window.)
 *
 * The newest reading from before the window is kept as the window's starting point. Without it,
 * a reading that ages out leaves the window with only a few milliseconds between its ends, and
 * the speed goes unknown for `STEADY_MS` every `WINDOW_MS`, which took the time left off the screen.
 */
export function trackSpeed(samples: readonly SpeedSample[], sample: SpeedSample): SpeedSample[] {
  if (samples.some((each) => each.bytes > sample.bytes)) return [sample];
  const fixed = samples.slice(0, -1);
  const before = fixed[fixed.length - 1];
  const kept = before && sample.at - before.at < SAMPLE_GAP_MS ? fixed : samples;
  const all = [...kept, sample];
  const inWindow = all.findIndex((each) => sample.at - each.at <= WINDOW_MS);
  return all.slice(Math.max(0, inWindow - 1));
}

/** Bytes per second over the readings, or undefined while they span too little time or show no progress. */
export function bytesPerSecond(samples: readonly SpeedSample[]): number | undefined {
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (!first || !last || last.at - first.at < STEADY_MS) return undefined;
  const speed = (last.bytes - first.bytes) / ((last.at - first.at) / 1000);
  return speed > 0 ? speed : undefined;
}

/**
 * "약 4분 남음", from the bytes still to come at `speed`. Null unless the size and the speed are both
 * known, and once every byte is in: there is nothing left to estimate.
 */
export function timeLeftText(
  received: number,
  total: number | undefined,
  speed: number | undefined,
): string | null {
  if (!total || total <= 0 || !speed || speed <= 0 || received >= total) return null;
  const seconds = (total - received) / speed;
  if (!Number.isFinite(seconds)) return null;
  if (seconds < 60) return t("1분 미만 남음");
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return t`약 ${minutes}분 남음`;
  const hours = Math.round(minutes / 60);
  return t`약 ${hours}시간 남음`;
}
