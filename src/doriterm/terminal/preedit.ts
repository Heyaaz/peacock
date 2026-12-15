/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/preedit.ts
 */

import type { GhosttyCore } from "@wterm/ghostty";

export interface PreeditCodepoint {
  readonly text: string;
  readonly wide: boolean;
}

export interface PreeditRange {
  readonly start: number;
  readonly end: number;
  readonly offset: number;
}

export function preeditRange(codepoints: readonly PreeditCodepoint[], start: number, max: number): PreeditRange {
  const maxWidth = max + 1;
  let width = 0;
  let offset = 0;
  for (let index = codepoints.length - 1; index >= 0; index -= 1) {
    const cells = codepoints[index]?.wide === true ? 2 : 1;
    if (width + cells > maxWidth) {
      offset = index + 1;
      break;
    }
    width += cells;
  }
  const end = width > 0 ? start + (width - 1) : start;
  const shift = end > max ? end - max : 0;
  return { start: Math.max(0, start - shift), end: Math.max(0, end - shift), offset };
}

const write = (core: GhosttyCore, text: string): Promise<void> =>
  new Promise((resolve) => {
    core.writeString(text, resolve);
  });

export class CodepointWidths {
  readonly #wide = new Map<number, boolean>();
  #core: Promise<GhosttyCore> | null = null;
  #disposed = false;
  readonly #load: () => Promise<GhosttyCore>;

  constructor(load: () => Promise<GhosttyCore>) {
    this.#load = load;
  }

  async of(text: string): Promise<PreeditCodepoint[]> {
    const codepoints = [...text];
    const unknown = codepoints.filter((each) => !this.#wide.has(each.codePointAt(0) ?? 0));
    if (unknown.length > 0) {
      const core = await (this.#core ??= this.#load().then((made) => {
        made.init(4, 1);
        return made;
      }));
      for (const each of unknown) {
        await write(core, `\u001B[H\u001B[2K${each}`);
        this.#wide.set(each.codePointAt(0) ?? 0, core.getCell(0, 0).width === 2);
      }
      if (this.#disposed) core.dispose();
    }
    return codepoints.map((each) => ({ text: each, wide: this.#wide.get(each.codePointAt(0) ?? 0) === true }));
  }

  dispose(): void {
    this.#disposed = true;
    void this.#core?.then((core) => core.dispose());
    this.#core = null;
  }
}
