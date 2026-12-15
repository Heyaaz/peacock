/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/wide-glyph.ts
 */

export interface PrimaryMetrics {
  readonly cell: number;
  readonly inkHeight: number;
}

const rounded = (scale: number): number => Math.floor(scale * 10_000) / 10_000;

const MIN_SCALE = 0.5;

export function wideGlyphScale(advanceAt: (scale: number) => number, primary: PrimaryMetrics): number {
  const advance = advanceAt(1);
  const cells = 2 * primary.cell;
  if (!Number.isFinite(advance) || advance <= 0) return 1;
  if (!Number.isFinite(cells) || !(cells > 0)) return 1;
  const target = primary.inkHeight > 0 ? Math.min(primary.inkHeight, cells) : cells;
  if (!(advance > primary.cell) || (advance <= target && target - advance < 0.5)) return 1;
  const scale = rounded(target / advance);
  if (scale < MIN_SCALE) return 1;
  if (advanceAt(scale) <= target) return scale;
  let low = 0;
  let high = scale;
  for (let step = 0; step < 16; step++) {
    const middle = (low + high) / 2;
    if (advanceAt(middle) <= target) low = middle;
    else high = middle;
  }
  const fitted = rounded(low);
  return fitted >= MIN_SCALE && advanceAt(fitted) <= target ? fitted : 1;
}

type GlyphInk = Pick<TextMetrics, "width" | "actualBoundingBoxAscent" | "actualBoundingBoxDescent">;

export function primaryMetrics(context: { measureText(text: string): GlyphInk }): PrimaryMetrics {
  let ascent = 0;
  let descent = 0;
  for (let code = 0x21; code < 0x7f; code++) {
    const ink = context.measureText(String.fromCharCode(code));
    ascent = Math.max(ascent, ink.actualBoundingBoxAscent);
    descent = Math.max(descent, ink.actualBoundingBoxDescent);
  }
  return { cell: context.measureText("W").width, inkHeight: ascent + descent };
}
