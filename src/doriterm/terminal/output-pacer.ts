/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * packages/client/src/first-paint.ts, apps/web/src/terminal/late-timer.ts, held-update.ts,
 * replay-hold.ts, resize-answer.ts, and output-pacer.ts.
 */
import { opensUpdate, SynchronizedUpdate } from "./synchronized-update";

/** At most this much output is written to a terminal per paint: a flood costs each frame a bounded slice. */
export const FRAME_BYTES = 16 * 1024;
/** Credit window of a terminal stream. */
export const CREDIT_WINDOW_BYTES = 256 * 1024;
/** Catching up, a queue deeper than this at the start of a frame is a backlog: caught up in one frame. */
export const CATCHUP_THRESHOLD = 2 * FRAME_BYTES;
export const CATCHUP_FRAME_BYTES = CREDIT_WINDOW_BYTES;
/** How often output is written while the app is hidden, when no animation frame runs. */
export const HIDDEN_DRAIN_MS = 50;
export const SYNCHRONIZED_UNPACED_MS = 1000;
export const SYNCHRONIZED_HOLD_CAP_MS = 20_000;
export const LATE_TIMER_MS = 50;
export const REPLAY_CAP_MS = 1500;
export const REPLAY_TRICKLE_BYTES = CREDIT_WINDOW_BYTES / 4;
export const REPLAY_MAX_BYTES = 2 * 1024 * 1024;
export const REPLAY_QUIET_FLOOR_MS = 100;
export const PAINT_MAX_BYTES = 16 * 1024 * 1024;
export const RESIZE_ANSWER_MIN_BYTES = 2 * 1024;
export const RESIZE_REDRAW_MAX_BYTES = CREDIT_WINDOW_BYTES;

const FIRST_PAINT_START = Uint8Array.of(0x18, 0x1b, 0x5b, 0x21, 0x70);
const FIRST_PAINT_END = Uint8Array.of(0x1b, 0x5b, 0x3f, 0x39, 0x30, 0x30, 0x31, 0x6c);
const FIRST_PAINT_END_SET = Uint8Array.of(0x1b, 0x5b, 0x3f, 0x39, 0x30, 0x30, 0x31, 0x68);

type FirstPaintState = "unknown" | "none" | "painting" | "painted";

class FirstPaint {
  #state: FirstPaintState = "unknown";
  #carry: Uint8Array = new Uint8Array(0);

  get state(): FirstPaintState {
    return this.#state;
  }

  read(chunk: Uint8Array): FirstPaintState {
    if (this.#state === "none" || this.#state === "painted" || chunk.byteLength === 0) return this.#state;
    const bytes = this.#carry.length === 0 ? chunk : joinBytes(this.#carry, chunk);
    if (this.#state === "unknown") {
      const head = bytes.subarray(0, FIRST_PAINT_START.length);
      if (!head.every((byte, index) => byte === FIRST_PAINT_START[index])) return this.#settle("none");
      if (head.length < FIRST_PAINT_START.length) {
        this.#carry = bytes.slice();
        return this.#state;
      }
      this.#state = "painting";
    }
    if (indexOfMark(bytes, FIRST_PAINT_END) >= 0 || indexOfMark(bytes, FIRST_PAINT_END_SET) >= 0) {
      return this.#settle("painted");
    }
    this.#carry = bytes.slice(Math.max(0, bytes.length - (FIRST_PAINT_END.length - 1)));
    return this.#state;
  }

  #settle(state: FirstPaintState): FirstPaintState {
    this.#state = state;
    this.#carry = new Uint8Array(0);
    return state;
  }
}

function joinBytes(head: Uint8Array, tail: Uint8Array): Uint8Array {
  const out = new Uint8Array(head.length + tail.length);
  out.set(head);
  out.set(tail, head.length);
  return out;
}

function indexOfMark(bytes: Uint8Array, mark: Uint8Array): number {
  for (
    let at = bytes.indexOf(mark[0] ?? 0);
    at >= 0 && at + mark.length <= bytes.length;
    at = bytes.indexOf(mark[0] ?? 0, at + 1)
  ) {
    if (mark.every((byte, index) => bytes[at + index] === byte)) return at;
  }
  return -1;
}

export type Clock = () => number;
export type FrameTimer = (run: () => void) => () => void;
export type Timer = (run: () => void, ms: number) => () => void;

export interface ReplayOptions {
  readonly srtt: () => number | undefined;
  readonly hold: (held: boolean) => void;
}

export const nextFrame: FrameTimer = (run) => {
  const id = requestAnimationFrame(run);
  return () => cancelAnimationFrame(id);
};

export const after: Timer = (run, ms) => {
  const id = setTimeout(run, ms);
  return () => clearTimeout(id);
};

function onTime(
  deps: { clock: Clock; timer: Timer; lastBytes: () => number },
  ms: number,
  then: () => void,
  again: () => void,
): () => void {
  const due = deps.clock() + ms;
  let cancelReading: (() => void) | undefined;
  const cancel = deps.timer(() => {
    if (deps.clock() - due <= LATE_TIMER_MS) {
      then();
      return;
    }
    const seen = deps.lastBytes();
    cancelReading = deps.timer(() => (deps.lastBytes() === seen ? then() : again()), 0);
  }, ms);
  return () => {
    cancel();
    cancelReading?.();
  };
}

interface HeldUpdateDeps {
  readonly timer: Timer;
  readonly onTime: (ms: number, then: () => void, again: () => void) => () => void;
  readonly srtt: () => number | undefined;
  readonly hold: (held: boolean) => void;
  readonly ended: () => void;
  readonly paintMaxBytes: number;
}

class HeldUpdate {
  readonly #deps: HeldUpdateDeps;
  #active = false;
  #paint = false;
  #written = 0;
  #quiet: () => void = () => undefined;
  #cap: () => void = () => undefined;

  constructor(deps: HeldUpdateDeps) {
    this.#deps = deps;
  }

  get active(): boolean {
    return this.#active;
  }

  get paint(): boolean {
    return this.#active && this.#paint;
  }

  start(paint: boolean): void {
    if (this.#active) return;
    this.#active = true;
    this.#paint = paint;
    this.#written = 0;
    this.#deps.hold(true);
    if (paint) return;
    this.#quietFrom();
    this.#cap = this.#deps.timer(() => this.end(), SYNCHRONIZED_HOLD_CAP_MS);
  }

  drawing(): void {
    if (this.#active && !this.#paint) this.#quietFrom();
  }

  wrote(size: number): void {
    if (!this.paint) return;
    this.#written += size;
    if (this.#written >= this.#deps.paintMaxBytes) this.end();
  }

  end(): void {
    if (!this.#active) return;
    this.#active = false;
    this.#quiet();
    this.#cap();
    this.#quiet = () => undefined;
    this.#cap = () => undefined;
    this.#deps.hold(false);
    this.#deps.ended();
  }

  #quietFrom(): void {
    this.#quiet();
    this.#quiet = this.#deps.onTime(
      Math.max(SYNCHRONIZED_UNPACED_MS, 1.5 * (this.#deps.srtt() ?? 0) + 50),
      () => this.end(),
      () => this.#quietFrom(),
    );
  }
}

interface ReplayHoldDeps {
  readonly onTime: (ms: number, then: () => void, again: () => void) => () => void;
  readonly ended: (wrote: boolean) => void;
}

class ReplayHold {
  readonly #deps: ReplayHoldDeps;
  #paint = new FirstPaint();
  #options: ReplayOptions | null = null;
  #written = 0;
  #spanStart = 0;
  #lastSpan: number | null = null;
  #quiet: () => void = () => undefined;
  #cap: () => void = () => undefined;

  constructor(deps: ReplayHoldDeps) {
    this.#deps = deps;
  }

  get active(): boolean {
    return this.#options !== null;
  }

  get written(): number {
    return this.#written;
  }

  begin(options: ReplayOptions): void {
    this.end();
    this.#options = options;
    this.#written = 0;
    this.#lastSpan = null;
    this.#paint = new FirstPaint();
    this.#spanFrom();
    options.hold(true);
    this.#quietFrom();
  }

  arrived(): void {
    if (this.active) this.#quietFrom();
  }

  wrote(batch: Uint8Array, synchronized: boolean): void {
    if (!this.active) return;
    this.#written += batch.byteLength;
    const paint = this.#paint.read(batch);
    if (paint === "painted") this.end();
    else if (paint === "painting") {
      if (this.#written >= PAINT_MAX_BYTES) this.end();
    } else if (synchronized || this.#written >= REPLAY_MAX_BYTES) this.end();
    else this.#quietFrom();
  }

  end(): void {
    const options = this.#options;
    if (options === null) return;
    this.#options = null;
    this.#quiet();
    this.#cap();
    this.#quiet = () => undefined;
    this.#cap = () => undefined;
    options.hold(false);
    this.#deps.ended(this.#written > 0);
    this.#written = 0;
  }

  #painting(): boolean {
    return this.#paint.state === "painting";
  }

  #quietFrom(): void {
    this.#quiet();
    const quiet = Math.max(REPLAY_QUIET_FLOOR_MS, 1.5 * (this.#options?.srtt() ?? 0) + 50);
    this.#quiet = this.#deps.onTime(
      quiet,
      () => (this.#painting() ? this.#quietFrom() : this.end()),
      () => this.#quietFrom(),
    );
  }

  #spanFrom(): void {
    this.#spanStart = this.#written;
    this.#cap = this.#deps.onTime(
      REPLAY_CAP_MS,
      () => {
        if (this.#painting()) return this.#spanFrom();
        const span = this.#written - this.#spanStart;
        const keep =
          span >= REPLAY_TRICKLE_BYTES &&
          (this.#lastSpan === null ? span >= CREDIT_WINDOW_BYTES / 2 : span + this.#lastSpan >= CREDIT_WINDOW_BYTES);
        this.#lastSpan = span;
        if (keep) this.#spanFrom();
        else this.end();
      },
      () => this.#spanFrom(),
    );
  }
}

class ResizeAnswer {
  #resizedAt = Number.NEGATIVE_INFINITY;
  #answerLeft = 0;
  #redrawLeft = 0;

  resized(cols: number, now: number): void {
    this.#resizedAt = now;
    this.#answerLeft = Math.max(3 * cols, RESIZE_ANSWER_MIN_BYTES);
    this.#redrawLeft = RESIZE_REDRAW_MAX_BYTES;
  }

  read(size: number, now: number, roundTrip: number): { readonly answer: boolean; readonly redraw: boolean } {
    const within = now - this.#resizedAt <= roundTrip;
    const answer = within && size <= this.#answerLeft;
    if (answer) this.#answerLeft -= size;
    const redraw = within && size <= this.#redrawLeft;
    if (redraw) this.#redrawLeft -= size;
    return { answer, redraw };
  }
}

interface Pending {
  readonly bytes: Uint8Array;
  readonly credit: (bytes: number) => void;
  readonly answer: boolean;
  readonly redraw: boolean;
  readonly step?: () => void;
}

const NO_BYTES = new Uint8Array();
type Budget = "arrived" | number;

/**
 * Paces terminal output to animation frames (`FRAME_BYTES` per paint), handles DEC 2026
 * synchronized updates unpaced while holding rendering so TUI redraws never tear,
 * suppresses frame callbacks while idle or hidden, and flushes queued output on tab reveal.
 */
export class OutputPacer {
  readonly #write: (bytes: Uint8Array) => void;
  readonly #frame: FrameTimer;
  readonly #timer: Timer;
  #queue: Pending[] = [];
  #visible = true;
  #hidden = false;
  #cancel: (() => void) | null = null;
  readonly #clock: Clock;
  #update = new SynchronizedUpdate();
  #openedAt: number | null = null;
  #holdSynchronized: (held: boolean) => void = () => undefined;
  readonly #held = new HeldUpdate({
    timer: (run, ms) => this.#timer(run, ms),
    onTime: (ms, then, again) => this.#onTime(ms, then, again),
    srtt: () => this.#srtt(),
    hold: (held) => this.#holdSynchronized(held),
    ended: () => this.#schedule(),
    paintMaxBytes: REPLAY_MAX_BYTES,
  });
  #srtt: () => number | undefined = () => undefined;
  readonly #replay = new ReplayHold({
    onTime: (ms, then, again) => this.#onTime(ms, then, again),
    ended: (wrote) => {
      if (wrote) for (const listener of this.#written) listener();
      this.#schedule();
    },
  });
  #lastBytes = 0;
  readonly #resize = new ResizeAnswer();
  #catchUp: { readonly budget: number; written: number } | null = null;
  readonly #written = new Set<() => void>();

  constructor(
    write: (bytes: Uint8Array) => void,
    frame: FrameTimer = nextFrame,
    clock: Clock = () => performance.now(),
    timer: Timer = after,
  ) {
    this.#write = write;
    this.#frame = frame;
    this.#clock = clock;
    this.#timer = timer;
  }

  push(bytes: Uint8Array, credit: (bytes: number) => void = () => undefined): void {
    if (bytes.byteLength === 0) return;
    const now = this.#clock();
    const { answer, redraw } = this.#resize.read(bytes.byteLength, now, this.#roundTrip());
    this.#queue.push({ bytes, credit, answer, redraw });
    if (!answer) this.#lastBytes = now;
    this.#replay.arrived();
    if (!answer) this.#held.drawing();
    if (this.#visible && this.#unpaced()) {
      this.#cancel?.();
      this.#cancel = null;
      this.#flush("arrived");
    }
    this.#schedule();
  }

  inOrder(then: () => void): void {
    if (this.#queue.length === 0) return then();
    this.#queue.push({ bytes: NO_BYTES, credit: () => undefined, answer: false, redraw: false, step: then });
    this.#schedule();
  }

  holdSynchronized(hold: (held: boolean) => void): void {
    this.#holdSynchronized = hold;
  }

  get busy(): boolean {
    return this.#queue.length > 0 || this.#cancel !== null || this.#replay.active;
  }

  onWrite(listener: () => void): () => void {
    this.#written.add(listener);
    return () => {
      this.#written.delete(listener);
    };
  }

  setVisible(visible: boolean): void {
    if (visible === this.#visible) return;
    this.#visible = visible;
    this.#cancel?.();
    this.#cancel = null;
    if (visible && !this.#hidden) this.#flush(Infinity);
    this.#schedule();
  }

  setHidden(hidden: boolean): void {
    if (hidden === this.#hidden) return;
    this.#hidden = hidden;
    this.#cancel?.();
    this.#cancel = null;
    if (!hidden && this.#visible) this.#flush(Infinity);
    if (!hidden) this.#startCatchUp();
    this.#schedule();
  }

  replay(options: ReplayOptions): void {
    this.#srtt = options.srtt;
    this.#replay.begin(options);
    this.#startCatchUp();
    if (this.#visible && this.#queue.length > 0) {
      this.#cancel?.();
      this.#cancel = null;
      this.#flush("arrived");
    }
  }

  resized(cols: number): void {
    this.#resize.resized(cols, this.#clock());
  }

  streamClosed(): void {
    if (this.#held.paint) this.#held.end();
    this.#replay.end();
  }

  writePending(): void {
    if (this.#queue.length === 0) return;
    this.#cancel?.();
    this.#cancel = null;
    this.#flush(Infinity);
  }

  drop(): void {
    this.#cancel?.();
    this.#cancel = null;
    this.#queue = [];
    this.#update = new SynchronizedUpdate();
    this.#openedAt = null;
    this.#catchUp = null;
    this.#held.end();
    this.#replay.end();
  }

  #roundTrip(): number {
    return 1.5 * (this.#srtt() ?? 0) + 50;
  }

  #startCatchUp(): void {
    this.#catchUp = { budget: Math.max(this.#queued(), CATCHUP_FRAME_BYTES), written: 0 };
  }

  #frameBudget(): number {
    const catchUp = this.#catchUp;
    if (catchUp === null) return FRAME_BYTES;
    if (catchUp.written < catchUp.budget && this.#queued() > CATCHUP_THRESHOLD) return CATCHUP_FRAME_BYTES;
    this.#catchUp = null;
    return FRAME_BYTES;
  }

  #onTime(ms: number, then: () => void, again: () => void): () => void {
    return onTime({ clock: this.#clock, timer: this.#timer, lastBytes: () => this.#lastBytes }, ms, then, again);
  }

  #unpaced(): boolean {
    return this.#replay.active || this.#held.active;
  }

  #schedule(): void {
    if (this.#cancel !== null || this.#queue.length === 0) return;
    // A pane that is not shown, like a hidden window, has no frames to wait for. It still has to
    // consume its output: the credit goes back only as output is written, and a stream that is
    // never credited stalls its shell once the unacknowledged bytes reach the gate's high water.
    if (this.#hidden || !this.#visible) {
      this.#cancel = this.#timer(() => {
        this.#cancel = null;
        this.#flush(Infinity);
        this.#schedule();
      }, HIDDEN_DRAIN_MS);
      return;
    }
    this.#cancel = this.#frame(() => {
      this.#cancel = null;
      const budget = this.#frameBudget();
      const written = this.#flush(budget);
      if (budget === CATCHUP_FRAME_BYTES && this.#catchUp !== null) this.#catchUp.written += written;
      this.#schedule();
    });
  }

  #queued(): number {
    let size = 0;
    for (const pending of this.#queue) size += pending.bytes.byteLength;
    return size;
  }

  #flush(budget: Budget): number {
    const parts: Uint8Array[] = [];
    const credits: [(bytes: number) => void, number][] = [];
    const limit = budget === "arrived" ? 0 : budget;
    let size = 0;
    let synchronized = this.#update.open;
    let drawn = false;
    while (this.#queue.length > 0) {
      const unpaced = this.#unpaced();
      const head = this.#queue[0];
      if (head === undefined) break;
      if (!unpaced && head.redraw !== true && size >= limit) break;
      if (head.step !== undefined) {
        if (size > 0) break;
        this.#queue.shift();
        head.step();
        continue;
      }
      drawn ||= !head.answer;
      const room = unpaced || head.redraw ? head.bytes.byteLength : Math.min(head.bytes.byteLength, limit - size);
      const take = this.#update.advance(head.bytes.subarray(0, room));
      if (this.#update.opened) synchronized = true;
      if (!this.#update.open) {
        this.#openedAt = null;
        this.#held.end();
      } else {
        synchronized = true;
        if (this.#openedAt === null) {
          this.#openedAt = this.#clock();
          this.#held.start(this.#replay.active && this.#replay.written === 0 && size === 0 && opensUpdate(head.bytes));
        }
      }
      parts.push(take === head.bytes.byteLength ? head.bytes : head.bytes.subarray(0, take));
      credits.push([head.credit, take]);
      size += take;
      if (take === head.bytes.byteLength) this.#queue.shift();
      else this.#queue[0] = { ...head, bytes: head.bytes.subarray(take) };
    }
    if (size === 0) return 0;
    const batch = parts.length === 1 ? (parts[0] ?? new Uint8Array()) : concatBytes(parts, size);
    this.#write(batch);
    for (const [credit, bytes] of credits) credit(bytes);
    for (const listener of this.#written) listener();
    if (this.#held.paint) this.#held.wrote(size);
    else if (drawn) this.#held.drawing();
    this.#replay.wrote(batch, synchronized);
    return size;
  }
}

function concatBytes(parts: readonly Uint8Array[], size: number): Uint8Array {
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}
