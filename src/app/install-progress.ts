import { t } from "../i18n";

/**
 * HOW LONG THE GJC DOWNLOAD HAS LEFT, for the install step's progress line (#279).
 *
 * The installer reports only the bytes received so far and, when the server says it, the size. The
 * speed is worked out here from how the bytes came in, and the time left is said only when both the
 * size and the speed are known: an estimate from a speed of one reading, or from a size the server
 * never gave, would be a guess shown as a fact. Adapted from OpenBot's setup progress (MIT).
 */

export interface SpeedSample {
  at: number;
  bytes: number;
}

const WINDOW_MS = 10_000;
const STEADY_MS = 2_000;
const SAMPLE_GAP_MS = 500;

export function trackSpeed(samples: readonly SpeedSample[], sample: SpeedSample): SpeedSample[] {
  if (samples.some((each) => each.bytes > sample.bytes)) return [sample];
  const fixed = samples.slice(0, -1);
  const before = fixed[fixed.length - 1];
  const kept = before && sample.at - before.at < SAMPLE_GAP_MS ? fixed : samples;
  const all = [...kept, sample];
  const inWindow = all.findIndex((each) => sample.at - each.at <= WINDOW_MS);
  return all.slice(Math.max(0, inWindow - 1));
}

export function bytesPerSecond(samples: readonly SpeedSample[]): number | undefined {
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (!first || !last || last.at - first.at < STEADY_MS) return undefined;
  const speed = (last.bytes - first.bytes) / ((last.at - first.at) / 1000);
  return speed > 0 ? speed : undefined;
}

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
