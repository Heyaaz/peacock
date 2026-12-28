/**
 * @vitest-environment happy-dom
 */
import { readFileSync } from "node:fs";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { WTerm } from "@wterm/dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TerminalOutputEvent, TerminalViewBridge } from "../../shared/terminal-ipc";
import { GhosttyTerminalView } from "./ghostty-terminal-view";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Painted = { _renderFrame(frame: unknown): void; init(): Promise<WTerm> };

const ESC = "\x1b[";
const wasm = readFileSync("src/doriterm/ghostty-wasm/wasm/ghostty-vt.wasm");
const frames = new Map<WTerm, number>();
const terminals: WTerm[] = [];
const listeners = new Set<(event: TerminalOutputEvent) => void>();
const loadedFonts: string[] = [];
let writes: [string, string][] = [];
let root: Root | undefined;
let host: HTMLDivElement;

beforeEach(() => {
  frames.clear();
  terminals.length = 0;
  listeners.clear();
  loadedFonts.length = 0;
  writes = [];
  vi.stubGlobal("fetch", async () => new Response(wasm, { headers: { "Content-Type": "application/wasm" } }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const terminal = this.classList.contains("wterm");
    const width = terminal ? 800 : 8 * Math.max(1, (this.textContent ?? "").length);
    const height = terminal ? 300 : 15;
    return { x: 0, y: 0, left: 0, top: 0, width, height, right: width, bottom: height } as DOMRect;
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(300);
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: {
      load: async (font: string) => {
        loadedFonts.push(font);
        return [];
      },
      ready: Promise.resolve(),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    },
  });
  const proto = WTerm.prototype as unknown as Painted;
  const render = proto._renderFrame;
  vi.spyOn(proto, "_renderFrame").mockImplementation(function (this: WTerm, frame) {
    frames.set(this, (frames.get(this) ?? 0) + 1);
    render.call(this as never, frame);
  });
  const init = proto.init;
  vi.spyOn(proto, "init").mockImplementation(async function (this: WTerm) {
    terminals.push(this);
    return init.call(this as never);
  });
  const terminal = {
    start: async (request: { session?: string; cwd?: string }) => ({
      id: request.session!,
      cwd: request.cwd!,
      backend: "pty",
      replay: `${ESC}?2026h이전 화면 ${request.session}\r\n${ESC}?2026l`,
    }),
    write: (id: string, data: string) => writes.push([id, data]),
    resize: () => undefined,
    setPaused: () => undefined,
    dispose: async () => undefined,
    onOutput: (listener: (event: TerminalOutputEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onExit: () => () => undefined,
    onAttention: () => () => undefined,
    pathForFile: () => "",
    savePastedImage: async () => "",
  } as unknown as TerminalViewBridge;
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = { terminal };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host.remove();
  delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const wait = (ms: number): Promise<void> => act(async () => new Promise<void>((resolve) => setTimeout(resolve, ms)));
const send = (id: string, data: string): void => {
  for (const listener of listeners) listener({ id, data } as TerminalOutputEvent);
};
const terminalIn = (id: string): WTerm =>
  terminals.find((term) => host.querySelector(`[data-slot="${id}"]`)!.contains(term.element))!;
const painted = (id: string): number => frames.get(terminalIn(id)) ?? 0;
const text = (id: string): string =>
  [...host.querySelectorAll(`[data-slot="${id}"] .term-row`)].map((row) => (row.textContent ?? "").trimEnd()).join("\n");

async function show(shown: Record<string, { active: boolean; hidden?: boolean }>): Promise<void> {
  await act(async () => {
    root!.render(
      Object.entries(shown).map(([id, state]) =>
        createElement(
          "div",
          { key: id, "data-slot": id },
          createElement(GhosttyTerminalView, { session: id, cwd: "/work", hidden: false, ...state }),
        ),
      ),
    );
  });
  await vi.waitFor(
    () => {
      for (const id of Object.keys(shown))
        if (!host.querySelector(`[data-slot="${id}"] [data-terminal-phase="running"]`)) throw new Error("starting");
    },
    { timeout: 5000 },
  );
  await wait(150);
}

it("paints only the terminal on screen and shows the rest as soon as it is chosen", async () => {
  await show({ a: { active: true }, b: { active: false }, c: { active: true, hidden: true } });
  const before = { a: painted("a"), b: painted("b"), c: painted("c") };
  for (let index = 0; index < 10; index += 1) {
    for (const id of ["a", "b", "c"]) send(id, `줄 ${index}\r\n`);
    await wait(20);
  }
  expect(painted("a")).toBeGreaterThan(before.a);
  expect(painted("b")).toBe(before.b);
  expect(painted("c")).toBe(before.c);

  await show({ a: { active: false }, b: { active: true }, c: { active: true } });
  for (const id of ["b", "c"]) {
    expect(text(id)).toContain(`이전 화면 ${id}`);
    expect(text(id)).toContain("줄 9");
  }
  const hiddenAgain = painted("a");
  send("a", "숨은 뒤\r\n");
  await wait(60);
  expect(painted("a")).toBe(hiddenAgain);
});

it("still answers a program that asks a terminal off screen", async () => {
  await show({ a: { active: true }, b: { active: false } });
  writes = [];
  send("b", `${ESC}6n`);
  await wait(120);
  expect(writes).toEqual([["b", expect.stringMatching(/^\x1b\[\d+;\d+R$/u)]]);
});

it("stays unpainted off screen after a synchronized update ends", async () => {
  await show({ a: { active: true }, b: { active: false } });
  const before = painted("b");
  send("b", `${ESC}?2026h묶음 앞`);
  await wait(40);
  send("b", ` 묶음 뒤\r\n${ESC}?2026l`);
  await wait(80);
  expect(painted("b")).toBe(before);
  await show({ a: { active: false }, b: { active: true } });
  expect(text("b")).toContain("묶음 앞 묶음 뒤");
});

it("paints both halves of a split", async () => {
  await show({ a: { active: true }, b: { active: true } });
  for (const id of ["a", "b"]) send(id, "나란히\r\n");
  await wait(80);
  expect(text("a")).toContain("나란히");
  expect(text("b")).toContain("나란히");
});

it("does not wait for the symbol font before it opens", async () => {
  await show({ a: { active: true } });
  expect(loadedFonts.some((font) => font.includes("Gajae Terminal Mono"))).toBe(true);
  expect(loadedFonts.some((font) => font.includes("Symbols"))).toBe(false);
});
