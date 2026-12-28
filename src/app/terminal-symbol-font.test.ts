import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { TERMINAL_FONTS } from "./terminal-ghostty";

function codePoints(font: Buffer): Set<number> {
  const tables = font.readUInt16BE(4);
  let cmap = 0;
  for (let index = 0; index < tables; index += 1) {
    const at = 12 + index * 16;
    if (font.toString("latin1", at, at + 4) === "cmap") cmap = font.readUInt32BE(at + 8);
  }
  const found = new Set<number>();
  for (let index = 0; index < font.readUInt16BE(cmap + 2); index += 1) {
    const at = cmap + font.readUInt32BE(cmap + 4 + index * 8 + 4);
    const format = font.readUInt16BE(at);
    if (format === 12) {
      for (let group = 0; group < font.readUInt32BE(at + 12); group += 1) {
        const from = at + 16 + group * 12;
        for (let code = font.readUInt32BE(from); code <= font.readUInt32BE(from + 4); code += 1) found.add(code);
      }
    } else if (format === 4) {
      const size = font.readUInt16BE(at + 6);
      for (let segment = 0; segment < size; segment += 2) {
        const end = font.readUInt16BE(at + 14 + segment);
        const start = font.readUInt16BE(at + 16 + size + segment);
        for (let code = start; code <= end && code !== 0xffff; code += 1) found.add(code);
      }
    }
  }
  return found;
}

it("offers the symbol font for every symbol it holds and nothing else on a plain screen", () => {
  const css = readFileSync("src/App.css", "utf8");
  const face = css.split("@font-face").find((block) => block.includes('font-family: "Gajae Terminal Symbols"'))!;
  const ranges = [.../U\+([0-9A-F]+)(?:-([0-9A-F]+))?/gu[Symbol.matchAll](/unicode-range:([^;]+);/u.exec(face)![1]!)].map(
    (match) => [parseInt(match[1]!, 16), parseInt(match[2] ?? match[1]!, 16)] as const,
  );
  const covered = (code: number): boolean => ranges.some(([from, to]) => code >= from && code <= to);
  const symbols = [...codePoints(readFileSync("src/assets/nerd-symbols-mono.ttf"))].filter((code) => code > 0x20 && code !== 0xa0);
  expect(symbols.length).toBeGreaterThan(5000);
  expect(symbols.filter((code) => !covered(code)).map((code) => code.toString(16))).toEqual([]);
  for (const char of "Aa0 ─│⏺✻한글…") expect(covered(char.codePointAt(0)!)).toBe(false);
});

it("still loads the symbol font first for the canvas terminal", () => {
  expect(TERMINAL_FONTS.some(([font]) => font.includes("Gajae Terminal Symbols"))).toBe(true);
});
