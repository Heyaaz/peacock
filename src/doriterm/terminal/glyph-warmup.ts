/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/glyph-warmup.ts
 */

const FIRST_WIDE = 0x1100;
const FIRST_WIDE_LEAD = 0xe1;
const PER_SLICE = 2;
const SLICE_MS = 12;

const warmed = new Map<string, Set<string>>();

interface IdleDeadline {
  timeRemaining(): number;
}
type Schedule = (work: (deadline: IdleDeadline) => void) => void;

const scheduleIdle: Schedule = (work) => {
  if (typeof requestIdleCallback === "function") requestIdleCallback(work, { timeout: 1000 });
  else {
    setTimeout(() => {
      const until = performance.now() + SLICE_MS * 2;
      work({ timeRemaining: () => until - performance.now() });
    }, 50);
  }
};

export class GlyphWarmup {
  readonly #element: HTMLElement;
  readonly #scaleOf: () => ((text: string) => number) | null;
  readonly #schedule: Schedule;
  readonly #decoder = new TextDecoder();
  readonly #queue: string[] = [];
  #scheduled = false;
  #stopped = false;

  constructor(element: HTMLElement, scaleOf: () => ((text: string) => number) | null, schedule = scheduleIdle) {
    this.#element = element;
    this.#scaleOf = scaleOf;
    this.#schedule = schedule;
  }

  note(bytes: Uint8Array): void {
    if (this.#stopped) return;
    if (!bytes.some((byte) => byte >= FIRST_WIDE_LEAD)) {
      this.#decoder.decode(bytes, { stream: true });
      return;
    }
    const done = this.#warmed();
    for (const char of this.#decoder.decode(bytes, { stream: true })) {
      if ((char.codePointAt(0) ?? 0) < FIRST_WIDE || done.has(char)) continue;
      done.add(char);
      this.#queue.push(char);
    }
    this.#wake();
  }

  stop(): void {
    this.#stopped = true;
    this.#queue.length = 0;
    delete this.#element.dataset["glyphWarmup"];
  }

  #warmed(): Set<string> {
    const style = getComputedStyle(this.#element);
    const font = `${style.fontSize} ${style.fontFamily}`;
    let done = warmed.get(font);
    if (done === undefined) {
      done = new Set();
      warmed.set(font, done);
    }
    return done;
  }

  #wake(): void {
    if (this.#queue.length === 0 || this.#scheduled) return;
    this.#scheduled = true;
    this.#element.dataset["glyphWarmup"] = "busy";
    this.#schedule((deadline) => this.#slice(deadline));
  }

  #slice(deadline: IdleDeadline): void {
    this.#scheduled = false;
    if (this.#stopped) return;
    const scale = this.#scaleOf();
    const host = this.#element.ownerDocument.createElement("div");
    host.className = "term-row";
    host.setAttribute("aria-hidden", "true");
    host.style.cssText =
      "position:absolute;left:0;top:0;width:1px;height:1px;overflow:hidden;visibility:hidden;contain:strict;pointer-events:none";
    (this.#element.querySelector(".term-grid") ?? this.#element).appendChild(host);
    while (this.#queue.length > 0 && deadline.timeRemaining() > SLICE_MS) {
      const chars = this.#queue.splice(0, PER_SLICE);
      host.replaceChildren(
        ...chars.map((char) => {
          const span = this.#element.ownerDocument.createElement("span");
          span.className = "term-wide";
          const factor = scale?.(char) ?? 1;
          if (factor !== 1) span.style.fontSize = `${factor}em`;
          span.textContent = char;
          return span;
        }),
      );
      void host.offsetWidth;
    }
    host.remove();
    if (this.#queue.length > 0) this.#wake();
    else delete this.#element.dataset["glyphWarmup"];
  }
}
