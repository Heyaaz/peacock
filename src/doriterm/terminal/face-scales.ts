/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/face-scales.ts
 */

import { type PrimaryMetrics, primaryMetrics, wideGlyphScale } from "./wide-glyph";

type GlyphMetrics = Pick<
  TextMetrics,
  "width" | "actualBoundingBoxLeft" | "actualBoundingBoxRight" | "actualBoundingBoxAscent" | "actualBoundingBoxDescent"
>;

export type Measure = (text: string, family: string, scale: number) => GlyphMetrics;

const HANGUL = "\u{AC00}";
const KANA = "\u{3042}";
const HAN = "\u{6C34}\u{8FD9}\u{8FBC}";

const BLOCKS: readonly (readonly [from: number, to: number, samples: string])[] = [
  [0x1100, 0x11ff, HANGUL],
  [0x3130, 0x318f, HANGUL],
  [0xa960, 0xa97f, HANGUL],
  [0xac00, 0xd7ff, HANGUL],
  [0x3040, 0x30ff, KANA],
  [0x31f0, 0x31ff, KANA],
  [0x2e80, 0x303f, HAN],
  [0x3100, 0x312f, HAN],
  [0x3190, 0x31ef, HAN],
  [0x3200, 0x9fff, HAN],
  [0xf900, 0xfaff, HAN],
  [0xfe30, 0xfe4f, HAN],
  [0xff00, 0xffef, HAN],
  [0x20000, 0x3ffff, HAN],
];

function blockSamples(code: number): string | undefined {
  return BLOCKS.find(([from, to]) => code >= from && code <= to)?.[2];
}

const EMOJI = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\uFE0F/u;

const INK = ["width", "actualBoundingBoxLeft", "actualBoundingBoxRight", "actualBoundingBoxAscent"] as const;
const sameGlyph = (a: GlyphMetrics, b: GlyphMetrics): boolean => INK.every((key) => Math.abs(a[key] - b[key]) < 0.01);

export class FaceScales {
  readonly #measure: Measure;
  readonly #family: string;
  readonly #primaryFamily: string;
  readonly #defaultFamily: string;
  readonly #cell: number | undefined;
  readonly #scales = new Map<string, number>();
  #primary: PrimaryMetrics | undefined;

  constructor(measure: Measure, family: string, defaultFamily: string, cell?: number) {
    this.#measure = measure;
    this.#family = family;
    this.#defaultFamily = defaultFamily;
    this.#cell = cell !== undefined && cell > 0 ? cell : undefined;
    const first = /^("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^,]+)/.exec(family)?.[0] ?? family;
    this.#primaryFamily = `${first}, ${defaultFamily}`;
  }

  scaleOf(text: string): number {
    const samples = blockSamples(text.codePointAt(0) ?? 0);
    if (samples === undefined || EMOJI.test(text)) return 1;
    let scale = this.#scales.get(samples);
    if (scale === undefined) {
      scale = this.#blockScale(samples);
      this.#scales.set(samples, scale);
    }
    return scale;
  }

  #blockScale(samples: string): number {
    const [first, ...others] = [...samples];
    if (first === undefined) return 1;
    const own = this.#faceScale(first);
    if (own === undefined) return 1;
    let scale = own;
    for (const sample of others) {
      const other = this.#faceScale(sample);
      if (other !== undefined) scale = Math.min(scale, other);
    }
    return scale;
  }

  #faceScale(sample: string): number | undefined {
    const drawn = this.#measure(sample, this.#family, 1);
    if (
      this.#family !== this.#defaultFamily &&
      !sameGlyph(this.#measure(sample, this.#primaryFamily, 1), this.#measure(sample, this.#defaultFamily, 1))
    )
      return undefined;
    this.#primary ??= primaryMetrics({ measureText: (text) => this.#measure(text, this.#family, 1) });
    const primary: PrimaryMetrics = this.#cell === undefined ? this.#primary : { ...this.#primary, cell: this.#cell };
    if (!(drawn.width > primary.cell)) return undefined;
    return wideGlyphScale((at) => (at === 1 ? drawn.width : this.#measure(sample, this.#family, at).width), primary);
  }
}

const faces = new Map<string, FaceScales>();

export function forgetMeasuredFaces(): void {
  faces.clear();
}

if (typeof document !== "undefined") document.fonts?.addEventListener?.("loadingdone", forgetMeasuredFaces);

export function faceScalesFor(
  size: number,
  family: string,
  defaultFamily: string,
  measureFor: (size: number) => Measure | null,
  cell?: number,
): FaceScales | null {
  const key = `${size}px ${family} | ${defaultFamily} | ${cell ?? "font"}`;
  const known = faces.get(key);
  if (known !== undefined) return known;
  const measure = measureFor(size);
  if (measure === null) return null;
  const made = new FaceScales(measure, family, defaultFamily, cell);
  faces.set(key, made);
  return made;
}

export function wideGlyphScaler(element: HTMLElement): ((text: string) => number) | null {
  const style = getComputedStyle(element);
  const family = style.fontFamily;
  const nativeCell = style.getPropertyValue("--term-native-cell-width").trim();
  const scales = faceScalesFor(
    parseFloat(style.fontSize),
    family,
    style.getPropertyValue("--font-term").trim() || family,
    (size) => {
      const context = element.ownerDocument.createElement("canvas").getContext("2d");
      if (context === null) return null;
      return (text, font, at) => {
        context.font = `${size * at}px ${font}`;
        return context.measureText(text);
      };
    },
    nativeCell === "" ? undefined : parseFloat(nativeCell),
  );
  return scales === null ? null : (text) => scales.scaleOf(text);
}
