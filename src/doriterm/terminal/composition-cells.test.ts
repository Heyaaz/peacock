/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/composition-cells.test.ts
 */
import { expect, test } from "vitest";

const { InputHandler } = (await import("../../../node_modules/@wterm/dom/dist/input.js")) as unknown as {
  InputHandler: { prototype: { compositionCells(this: { textarea: { value: string } }): number } };
};

function cells(value: string): number {
  return InputHandler.prototype.compositionCells.call({ textarea: { value } });
}

test.each([
  ["a Hangul syllable", "\u{D55C}", 2],
  ["a CJK ideograph", "\u{4E00}", 2],
  ["an emoji with emoji presentation", "\u{1F680}", 2],
  ["an emoji with text presentation", "\u{1F321}", 1],
  ["an emoji with text presentation and VS15", "\u{1F321}\uFE0E", 1],
  ["a thermometer with VS16", "\u{1F321}\uFE0F", 2],
  ["a desktop computer with VS16", "\u{1F5A5}\uFE0F", 2],
  ["a hot pepper with VS16", "\u{1F336}\uFE0F", 2],
  ["a dove with VS16", "\u{1F54A}\uFE0F", 2],
  ["Latin letters", "ni", 2],
] as const)("the composing box spans the cells the grid gives %s (#1285)", (_name, value, expected) => {
  expect(cells(value)).toBe(expected);
});
