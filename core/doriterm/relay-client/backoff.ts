export const BACKOFF_MIN_MS = 250;
export const BACKOFF_MAX_MS = 30_000;
export const JITTER_FRACTION = 0.2;

export function jittered(ms: number, random: () => number = Math.random): number {
  return Math.round(ms * (1 - JITTER_FRACTION + 2 * JITTER_FRACTION * random()));
}

export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** (attempt + 1));
  return Math.round(BACKOFF_MIN_MS + random() * (ceiling - BACKOFF_MIN_MS));
}

export function redialDelay(
  stable: boolean,
  rateLimited: boolean,
  step: number,
  random: () => number = Math.random,
): number {
  if (stable && !rateLimited) return Math.round(random() * BACKOFF_MIN_MS);
  return backoffDelay(step, random);
}
