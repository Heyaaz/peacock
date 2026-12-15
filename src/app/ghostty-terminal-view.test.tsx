/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TerminalViewBridge } from "../../shared/terminal-ipc";

const resizedCols: number[] = [];
const disposedCores: number[] = [];
let coreSeq = 0;

class FakeWTerm {
  static last: FakeWTerm | undefined;
  readonly options: Record<string, unknown>;
  readonly element: HTMLElement;
  readonly autoResize = true;
  readonly cols = 120;
  readonly rows = 30;
  bridge = {
    getCols: () => 120,
    getRows: () => 30,
    kittyKeyboardFlags: () => 0,
    bracketedPaste: () => false,
  };
  input = undefined;
  onSearchChange: ((state: { count: number; activeIndex: number; limited: boolean }) => void) | undefined;
  theme = 0;

  constructor(host: HTMLElement, options: Record<string, unknown>) {
    this.element = host;
    this.options = options;
    FakeWTerm.last = this;
  }

  async init(): Promise<void> {
    (this.options.onResize as ((cols: number, rows: number) => void) | undefined)?.(120, 30);
  }

  setThemeColors(): void {
    this.theme += 1;
  }
  write(): void {}
  selectAll(): Promise<void> {
    return Promise.resolve();
  }
  focus(): void {}
  fit(): void {}
  search(): void {}
  clearSearch(): void {}
  setRenderingPaused(): void {}
  setWideGlyphScale(): void {}
  setPreeditListener(): void {}
  scrollToBottom(): void {}
  composition = "";
  takeComposition(): string {
    const text = this.composition;
    this.composition = "";
    return text;
  }
  destroy(): void {}
}

vi.mock("@wterm/dom", () => ({ WTerm: FakeWTerm }));
vi.mock("../doriterm/ghostty-wasm/engine-pool", () => ({
  acquireGhosttyCore: async () => {
    const id = ++coreSeq;
    return { dispose: () => disposedCores.push(id) };
  },
}));
vi.mock("../doriterm/terminal/kitty-png", () => ({
  KittyPngTranscoder: class {
    push(): void {}
    reset(): void {}
  },
}));
vi.mock("../doriterm/terminal/output-pacer", () => ({
  OutputPacer: class {
    resized(cols: number): void {
      resizedCols.push(cols);
    }
    holdSynchronized(): void {}
    setVisible(): void {}
    setHidden(): void {}
    replay(): void {}
    push(): void {}
    inOrder(): void {}
    streamClosed(): void {}
    drop(): void {}
  },
}));

import { GhosttyTerminalView } from "./ghostty-terminal-view";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

beforeEach(() => {
  resizedCols.length = 0;
  disposedCores.length = 0;
  coreSeq = 0;
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { load: async () => [], ready: Promise.resolve() },
  });
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  host?.remove();
  host = undefined;
  delete (window as { agentControlDesktop?: unknown }).agentControlDesktop;
});

it("initializes when WTerm resizes during init", async () => {
  let startCalled = false;
  const started = Promise.withResolvers<void>();
  const fallbackCalled = Promise.withResolvers<void>();
  const fallback = vi.fn(() => fallbackCalled.resolve());
  const terminal = {
    start: vi.fn(async (request: { cwd?: string }) => {
      startCalled = true;
      started.resolve();
      return { id: "term-1", cwd: request.cwd ?? "/repo", backend: "hc" };
    }),
    write: vi.fn(),
    resize: vi.fn(),
    setPaused: vi.fn(),
    dispose: vi.fn(async () => undefined),
    onOutput: vi.fn(() => () => undefined),
    onExit: vi.fn(() => () => undefined),
    onAttention: vi.fn(() => () => undefined),
    pathForFile: vi.fn(() => ""),
    savePastedImage: vi.fn(async () => ""),
  } as unknown as TerminalViewBridge;
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = { terminal };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  await act(async () => {
    root!.render(
      createElement(GhosttyTerminalView, {
        cwd: "/repo",
        active: true,
        hidden: false,
        onFallbackToXterm: fallback,
      }),
    );
  });
  await act(async () => {
    await Promise.race([started.promise, fallbackCalled.promise]);
  });

  expect(fallback).not.toHaveBeenCalled();
  expect(startCalled).toBe(true);
  expect(resizedCols).toContain(120);
  expect(FakeWTerm.last?.options.renderer).toBe("webgl");
  act(() => root!.unmount());
  root = undefined;
  expect(disposedCores).toEqual([1]);
});

it("sends a syllable still composing before a key the view sends itself", async () => {
  const writes: string[] = [];
  const started = Promise.withResolvers<void>();
  const terminal = {
    start: vi.fn(async (request: { cwd?: string }) => {
      started.resolve();
      return { id: "term-1", cwd: request.cwd ?? "/repo", backend: "hc" };
    }),
    write: vi.fn((_id: string, data: string) => {
      writes.push(data);
    }),
    resize: vi.fn(),
    setPaused: vi.fn(),
    dispose: vi.fn(async () => undefined),
    onOutput: vi.fn(() => () => undefined),
    onExit: vi.fn(() => () => undefined),
    onAttention: vi.fn(() => () => undefined),
    pathForFile: vi.fn(() => ""),
    savePastedImage: vi.fn(async () => ""),
  } as unknown as TerminalViewBridge;
  (window as { agentControlDesktop?: unknown }).agentControlDesktop = { terminal };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);

  await act(async () => {
    root!.render(createElement(GhosttyTerminalView, { cwd: "/repo", active: true, hidden: false }));
  });
  await act(async () => {
    await started.promise;
    await Promise.resolve();
  });

  FakeWTerm.last!.composition = "한";
  const pane = host.querySelector<HTMLElement>(".terminal-pane__host")!;
  act(() => {
    pane.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
  });

  expect(writes).toEqual(["한", "\x1b\r"]);
});
