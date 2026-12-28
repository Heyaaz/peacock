/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from "node:fs";
import { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import { afterEach, beforeAll, expect, it } from "vitest";

const COLS = 80;
const ROWS = 12;
const ESC = "\x1b[";
const module = new WebAssembly.Module(readFileSync("src/doriterm/ghostty-wasm/wasm/ghostty-vt.wasm"));
let term: WTerm | undefined;
let host: HTMLElement;

beforeAll(() => {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", { configurable: true, value: () => null });
});

afterEach(() => {
  term?.destroy();
  term = undefined;
  host.remove();
});

async function open(): Promise<WTerm> {
  const instance = new WebAssembly.Instance(module, { env: { log() {} } });
  const core = GhosttyCore.fromWasm({ exports: instance.exports, instance } as never, { scrollbackLines: 100 });
  host = document.createElement("div");
  document.body.append(host);
  term = new WTerm(host, { core, renderer: "dom", autoResize: false, cols: COLS, rows: ROWS });
  await term.init();
  return term;
}

async function draw(target: WTerm, data: string): Promise<void> {
  target.write(data);
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
}

const row = (index: number): HTMLElement => host.querySelectorAll<HTMLElement>(".term-row:not(.term-scrollback-row)")[index]!;
const rules = (index: number): string[] =>
  [...row(index).querySelectorAll("span")].map((span) => span.textContent ?? "").filter((text) => /[─━]/u.test(text));

it("draws a rule across the screen as one span", async () => {
  const target = await open();
  await draw(target, "─".repeat(COLS) + "\r\n" + "━".repeat(COLS) + "\r\n");
  expect(rules(0)).toEqual(["─".repeat(COLS)]);
  expect(rules(1)).toEqual(["━".repeat(COLS)]);
  expect(row(0).querySelector<HTMLElement>("span")!.getAttribute("style")).toContain(`--term-span-cols: ${COLS};`);
});

it("splits a rule where its colour, its link or the cursor changes", async () => {
  const target = await open();
  await draw(
    target,
    `${ESC}31m────${ESC}32m──────${ESC}0m\r\n──\x1b]8;;https://example.com\x1b\\───\x1b]8;;\x1b\\────\r\n──────────${ESC}3;5H`,
  );
  expect(rules(0).map((text) => text.length)).toEqual([4, 6]);
  expect(rules(1).map((text) => text.length)).toEqual([2, 3, 4]);
  expect(rules(2).map((text) => text.length)).toEqual([4, 1, 5]);
});

it("keeps every column of the screen while rules, words and Korean text mix", async () => {
  const target = await open();
  let seed = 7;
  const random = (limit: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % limit;
  };
  for (let step = 0; step < 60; step += 1) {
    let data = `${ESC}${1 + random(ROWS)};${1 + random(COLS)}H`;
    for (let part = 0; part < 12; part += 1) {
      const kind = random(6);
      if (kind === 0) data += `${ESC}${30 + random(8)}m`;
      else if (kind < 3) data += "─".repeat(1 + random(30));
      else if (kind === 3) data += "━".repeat(1 + random(10));
      else if (kind === 4) data += "한글 본문".slice(0, 1 + random(5));
      else data += "ab │├┤";
    }
    await draw(target, data);
    const bridge = target.bridge!;
    for (let line = 0; line < ROWS; line += 1) {
      let expected = "";
      for (let col = 0; col < COLS; col += 1) {
        const cell = bridge.getCell(line, col);
        if (cell.width === 0) continue;
        expected += cell.chars ?? (cell.char === 0 ? " " : String.fromCodePoint(cell.char));
      }
      expect((row(line).textContent ?? "").trimEnd()).toBe(expected.trimEnd());
      for (const span of row(line).querySelectorAll<HTMLElement>("span")) {
        const text = span.textContent ?? "";
        const cols = /--term-span-cols:\s*(\d+)/u.exec(span.getAttribute("style") ?? "")?.[1];
        if (cols && /^[─━]+$/u.test(text)) expect(text.length).toBe(Number(cols));
      }
    }
  }
});
