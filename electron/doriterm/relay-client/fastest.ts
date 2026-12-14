export interface Entrant<T> {
  readonly opened: Promise<T>;
  roundTrip(value: T): Promise<number>;
  discard(value: T): void;
}

export interface RaceClock {
  now(): number;
  after(ms: number, run: () => void): () => void;
}

export interface RaceOptions {
  readonly graceMs: number;
  readonly clock?: RaceClock;
  readonly signal?: AbortSignal | undefined;
}

const realClock: RaceClock = {
  now: () => performance.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
};

type Standing<T> =
  | { readonly kind: "opening" }
  | { readonly kind: "failed"; readonly error: unknown }
  | { readonly kind: "timing"; readonly value: T; readonly since: number }
  | { readonly kind: "timed"; readonly value: T; readonly ms: number };

function leaderOf<T>(standings: readonly Standing<T>[]): number | undefined {
  let index: number | undefined;
  standings.forEach((standing, i) => {
    if (standing.kind !== "timed") return;
    const current = index === undefined ? undefined : standings[index];
    if (current?.kind !== "timed" || standing.ms < current.ms) index = i;
  });
  return index;
}

function cancelledBy(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("the relay session was cancelled");
}

export function raceFastest<T>(entrants: readonly Entrant<T>[], options: RaceOptions): Promise<T> {
  const clock = options.clock ?? realClock;
  const { signal } = options;
  const standings: Standing<T>[] = entrants.map(() => ({ kind: "opening" }));
  let decided = false;
  let firstAnswerAt: number | undefined;
  let firstSettledAt: number | undefined;
  let cancelTimer: (() => void) | undefined;
  return new Promise<T>((resolve, reject) => {
    function finish(winner: number | undefined, error?: unknown): void {
      decided = true;
      cancelTimer?.();
      signal?.removeEventListener("abort", onAbort);
      standings.forEach((standing, i) => {
        if (i !== winner && (standing.kind === "timing" || standing.kind === "timed"))
          entrants[i]?.discard(standing.value);
      });
      const kept = winner === undefined ? undefined : standings[winner];
      if (kept !== undefined && (kept.kind === "timed" || kept.kind === "timing")) resolve(kept.value);
      else reject(error);
    }
    function onAbort(): void {
      if (!decided && signal !== undefined) finish(undefined, cancelledBy(signal));
    }
    function decide(): void {
      if (decided) return;
      cancelTimer?.();
      const leader = leaderOf(standings);
      const leading = leader === undefined ? undefined : standings[leader];
      const unsettled = standings.some((standing) => standing.kind === "opening" || standing.kind === "timing");
      if (leading?.kind !== "timed") {
        const first = standings[0];
        if (first?.kind === "failed" && !unsettled) finish(undefined, first.error);
        return;
      }
      const now = clock.now();
      if (firstAnswerAt === undefined) {
        if (!unsettled) return finish(leader);
        if (standings.some((standing) => standing.kind === "timing")) return;
        const openingEnds = (firstSettledAt ?? now) + options.graceMs;
        if (openingEnds <= now) return finish(leader);
        cancelTimer = clock.after(openingEnds - now, decide);
        return;
      }
      const graceEnds = firstAnswerAt + options.graceMs;
      let nextCheck = Number.POSITIVE_INFINITY;
      for (const standing of standings) {
        if (standing.kind === "opening") nextCheck = Math.min(nextCheck, graceEnds);
        if (standing.kind === "timing") nextCheck = Math.min(nextCheck, graceEnds, standing.since + leading.ms);
      }
      if (nextCheck <= now || nextCheck === Number.POSITIVE_INFINITY) return finish(leader);
      cancelTimer = clock.after(nextCheck - now, decide);
    }
    if (signal?.aborted === true) {
      reject(cancelledBy(signal));
      decided = true;
    } else signal?.addEventListener("abort", onAbort, { once: true });
    async function run(entrant: Entrant<T>, i: number): Promise<void> {
      let value: T;
      try {
        value = await entrant.opened;
      } catch (error) {
        if (decided) return;
        standings[i] = { kind: "failed", error };
        return decide();
      }
      if (decided) return entrant.discard(value);
      standings[i] = { kind: "timing", value, since: clock.now() };
      const ms = await entrant.roundTrip(value).catch(() => Number.POSITIVE_INFINITY);
      if (decided) return;
      standings[i] = { kind: "timed", value, ms };
      firstSettledAt ??= clock.now();
      if (Number.isFinite(ms)) firstAnswerAt ??= clock.now();
      decide();
    }
    entrants.forEach((entrant, i) => void run(entrant, i));
  });
}
