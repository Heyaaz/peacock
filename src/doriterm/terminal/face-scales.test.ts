import { describe, expect, test } from "vitest";
import { FaceScales, faceScalesFor, forgetMeasuredFaces, type Measure } from "./face-scales";

const ASCII_INK = {
  actualBoundingBoxLeft: 0,
  actualBoundingBoxRight: 9,
  actualBoundingBoxAscent: 15,
  actualBoundingBoxDescent: 3.2,
};

function fakeCanvas(): { readonly measure: Measure; readonly calls: () => number } {
  let calls = 0;
  const measure: Measure = (text, family, scale) => {
    calls += 1;
    if ((text.codePointAt(0) ?? 0) < 0x80) return { width: 10.4 * scale, ...ASCII_INK };
    const own = family.startsWith('"Own CJK"') && text >= "\u{AC00}" && text <= "\u{D7A3}";
    const width = (own ? 16 : 15) * scale;
    return {
      width,
      actualBoundingBoxLeft: own ? -1 : 0,
      actualBoundingBoxRight: width,
      actualBoundingBoxAscent: 14,
      actualBoundingBoxDescent: 2,
    };
  };
  return { measure, calls: () => calls };
}

const DEFAULT = '"JetBrains Mono Variable", monospace';

const measureFor = () => fakeCanvas().measure;

describe("faceScalesFor", () => {
  test("one font at one size is measured once, by every caller", () => {
    forgetMeasuredFaces();
    expect(faceScalesFor(17.33, DEFAULT, DEFAULT, measureFor)).toBe(faceScalesFor(17.33, DEFAULT, DEFAULT, measureFor));
  });

  test("another size is another set of measurements, never the scales of the first", () => {
    forgetMeasuredFaces();
    expect(faceScalesFor(30.67, DEFAULT, DEFAULT, measureFor)).not.toBe(
      faceScalesFor(17.33, DEFAULT, DEFAULT, measureFor),
    );
  });

  test("another font stack is another set of measurements", () => {
    forgetMeasuredFaces();
    const own = faceScalesFor(17.33, `"Own CJK", ${DEFAULT}`, DEFAULT, measureFor);
    expect(own).not.toBe(faceScalesFor(17.33, DEFAULT, DEFAULT, measureFor));
  });

  test("a changed native device-pixel cell grid remeasures fallback faces at the same font size", () => {
    forgetMeasuredFaces();
    const wide = (text: string, _family: string, scale: number): { width: number; actualBoundingBoxLeft: number; actualBoundingBoxRight: number; actualBoundingBoxAscent: number; actualBoundingBoxDescent: number } => {
      if ((text.codePointAt(0) ?? 0) < 0x80)
        return { width: 10.4 * scale, ...ASCII_INK };
      const width = 23 * scale;
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 14,
        actualBoundingBoxDescent: 2,
      };
    };
    const before = faceScalesFor(16, DEFAULT, DEFAULT, () => wide, 8);
    const after = faceScalesFor(16, DEFAULT, DEFAULT, () => wide, 8.5);
    expect(before).not.toBe(after);
    expect(23 * (before?.scaleOf("\u{D55C}") ?? 0)).toBeCloseTo(16, 2);
    expect(23 * (after?.scaleOf("\u{D55C}") ?? 0)).toBeCloseTo(17, 2);
  });

  test("forgetting the measurements, as a finished font load does, measures again", () => {
    forgetMeasuredFaces();
    const before = faceScalesFor(17.33, DEFAULT, DEFAULT, measureFor);
    forgetMeasuredFaces();
    expect(faceScalesFor(17.33, DEFAULT, DEFAULT, measureFor)).not.toBe(before);
  });
});

describe("a 14 px terminal whose Hangul falls back to the system face, as Ghostty on macOS draws it", () => {
  const STACK = '"Gajae Terminal Mono", Menlo, "Gajae Terminal Symbols", monospace';
  const SIZE = 14;
  const CELL = 0.6 * SIZE;
  const measureWith =
    (inkEm: number, wideEm = 0.865): Measure =>
    (text, _family, scale) => {
      if ((text.codePointAt(0) ?? 0) < 0x80)
        return {
          width: CELL * scale,
          actualBoundingBoxLeft: 0,
          actualBoundingBoxRight: CELL * scale,
          actualBoundingBoxAscent: (inkEm - 0.24) * SIZE,
          actualBoundingBoxDescent: 0.24 * SIZE,
        };
      const width = wideEm * SIZE * scale;
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 0.8 * SIZE * scale,
        actualBoundingBoxDescent: 0.1 * SIZE * scale,
      };
    };

  test("Hangul keeps its own face size instead of growing taller than the ASCII glyphs", () => {
    const measure = measureWith(1.16);
    const scale = new FaceScales(measure, STACK, STACK).scaleOf("\u{D55C}");
    expect(scale).toBe(1);
    expect(measure("\u{D55C}", STACK, scale).width).toBeCloseTo(0.865 * SIZE, 2);
  });

  test("a wide glyph wider than two cells is capped at the two cells, on the native device-pixel grid", () => {
    const measure = measureWith(1.3, 1.5);
    const scale = new FaceScales(measure, STACK, STACK, 8.5).scaleOf("\u{AC00}");
    expect(measure("\u{AC00}", STACK, scale).width).toBeCloseTo(17, 2);
  });
});

describe("FaceScales", () => {
  test("a cell of no width, from a view with no layout, is not the primary cell: wide glyphs keep a size (#645)", () => {
    const unmeasured = new FaceScales(fakeCanvas().measure, DEFAULT, DEFAULT, 0);
    const measured = new FaceScales(fakeCanvas().measure, DEFAULT, DEFAULT);
    expect(unmeasured.scaleOf("\u{D55C}")).toBe(measured.scaleOf("\u{D55C}"));
    expect(unmeasured.scaleOf("\u{6F22}")).toBe(1);
  });

  test("a wide glyph keeps its own size, the same for every glyph of a block", () => {
    const scales = new FaceScales(fakeCanvas().measure, DEFAULT, DEFAULT);
    const hangul = scales.scaleOf("\u{D55C}");
    expect(15 * hangul).toBeCloseTo(15, 2);
    expect(scales.scaleOf("\u{AE00}")).toBe(hangul);
    expect(15 * scales.scaleOf("\u{6F22}")).toBeCloseTo(15, 2);
  });

  test("canvas measuring does not grow with the number of distinct glyphs drawn", () => {
    const canvas = fakeCanvas();
    const scales = new FaceScales(canvas.measure, DEFAULT, DEFAULT);
    for (let code = 0xac00; code < 0xac00 + 3000; code++) scales.scaleOf(String.fromCodePoint(code));
    for (let code = 0x4e00; code < 0x4e00 + 1000; code++) scales.scaleOf(String.fromCodePoint(code));
    const afterMany = canvas.calls();
    expect(afterMany).toBeLessThan(140);
    for (let code = 0xb000; code < 0xb000 + 2000; code++) scales.scaleOf(String.fromCodePoint(code));
    expect(canvas.calls()).toBe(afterMany);
  });

  test("a user-chosen font that draws Hangul itself keeps its size, and ideographs it lacks also keep their own size", () => {
    const scales = new FaceScales(fakeCanvas().measure, `"Own CJK", ${DEFAULT}`, DEFAULT);
    expect(scales.scaleOf("\u{D55C}")).toBe(1);
    expect(scales.scaleOf("\u{6F22}")).toBe(1);
  });

  test("a configured second family keeps its Hangul at its own size (#410)", () => {
    const canvas = fakeCanvas();
    const measure: Measure = (text, family, scale) =>
      canvas.measure(text, family.includes('"Own CJK"') ? '"Own CJK"' : family, scale);
    const scales = new FaceScales(measure, `"ASCII Primary", "Own CJK", ${DEFAULT}`, DEFAULT);
    expect(16 * scales.scaleOf("\u{D55C}")).toBeCloseTo(16, 2);
  });

  test("a narrow CJK bracket takes its face's scale, as Ghostty sizes the whole face", () => {
    const scales = new FaceScales(fakeCanvas().measure, DEFAULT, DEFAULT);
    expect(scales.scaleOf("\u{300C}")).toBe(scales.scaleOf("\u{6C34}"));
  });

  test("a block split across two fallback faces fits the wider face: 测 试 简 体 stay inside their two cells (#252)", () => {
    const SIZE = 17.33;
    const CELL = 10.43;
    const second = new Set("测试简体这込终汉应该填满两个");
    const em = (text: string) => (second.has(text) ? 1 : 0.948);
    const measure: Measure = (text, _family, scale) => {
      if ((text.codePointAt(0) ?? 0) < 0x80)
        return { width: CELL * scale, ...ASCII_INK, actualBoundingBoxAscent: 16, actualBoundingBoxDescent: 4.5 };
      const width = Math.round(em(text) * SIZE * scale);
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 14,
        actualBoundingBoxDescent: 2,
      };
    };
    const scales = new FaceScales(measure, DEFAULT, DEFAULT);
    for (const glyph of "测试简体") {
      expect(measure(glyph, DEFAULT, scales.scaleOf(glyph)).width, glyph).toBeLessThanOrEqual(2 * CELL);
    }
    expect(measure("\u{6C34}", DEFAULT, scales.scaleOf("\u{6C34}")).width).toBeLessThanOrEqual(2 * CELL);
    const hangul = scales.scaleOf("\u{D55C}");
    expect(measure("\u{D55C}", DEFAULT, hangul).width).toBe(16);
  });

  test("a sample no face has, drawn as a one-cell box, does not shrink the block", () => {
    const SIZE = 17.33;
    const CELL = 10.43;
    const second = new Set("\u{8FD9}\u{6D4B}");
    const measure: Measure = (text, _family, scale) => {
      if ((text.codePointAt(0) ?? 0) < 0x80)
        return { width: CELL * scale, ...ASCII_INK, actualBoundingBoxAscent: 16, actualBoundingBoxDescent: 4.5 };
      const width = text === "\u{8FBC}" ? CELL * scale : Math.round((second.has(text) ? 1 : 0.948) * SIZE * scale);
      return {
        width,
        actualBoundingBoxLeft: 0,
        actualBoundingBoxRight: width,
        actualBoundingBoxAscent: 14,
        actualBoundingBoxDescent: 2,
      };
    };
    const scale = new FaceScales(measure, DEFAULT, DEFAULT).scaleOf("\u{6D4B}");
    expect(scale).toBe(1);
    expect(measure("\u{6D4B}", DEFAULT, scale).width).toBeLessThanOrEqual(2 * CELL);
  });

  test.each([
    ["an emoji", "\u{1F600}"],
    ["an emoji inside a CJK block", "\u{3297}\u{FE0F}"],
    ["a wide glyph outside the CJK blocks", "\u{A000}"],
  ])("%s keeps its size without any canvas work", (_what, text) => {
    const canvas = fakeCanvas();
    expect(new FaceScales(canvas.measure, DEFAULT, DEFAULT).scaleOf(text)).toBe(1);
    expect(canvas.calls()).toBe(0);
  });
});
