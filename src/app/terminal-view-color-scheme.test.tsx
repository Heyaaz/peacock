/**
 * @vitest-environment happy-dom
 */
/* eslint-disable no-control-regex */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  TerminalExitEvent,
  TerminalOutputEvent,
  TerminalSessionInfo,
  TerminalStartRequest,
  TerminalViewBridge,
} from "../../shared/terminal-ipc";

type CsiHandlerSpec = { prefix?: string; intermediates?: string; final: string };
type CsiHandler = (params: number[]) => boolean;

class FakeTerminal {
  static last: FakeTerminal | undefined;
  cols = 80;
  rows = 24;
  options: Record<string, unknown>;
  private csiHandlers: Array<{ spec: CsiHandlerSpec; handler: CsiHandler }> = [];
  readonly parser = {
    registerCsiHandler: (spec: CsiHandlerSpec, handler: CsiHandler) => {
      this.csiHandlers.push({ spec, handler });
      return { dispose: () => undefined };
    },
  };

  constructor(options: Record<string, unknown> = {}) {
    this.options = { ...options };
    FakeTerminal.last = this;
  }

  loadAddon(): void {}
  registerLinkProvider(): void {}
  open(): void {}
  onData(): { dispose(): void } {
    return { dispose: () => undefined };
  }
  attachCustomKeyEventHandler(): void {}
  refreshed: Array<[number, number]> = [];
  refresh(start: number, end: number): void {
    this.refreshed.push([start, end]);
  }
  resize(cols: number, rows: number): void {
    this.cols = cols;
    this.rows = rows;
  }
  focus(): void {}
  dispose(): void {}

  write(data: string, callback?: () => void): void {
    const csi = /\x1b\[\?([\d;]*)(\$?)([hlpn])/g;
    let match: RegExpExecArray | null;
    while ((match = csi.exec(data)) !== null) {
      const params = match[1] ? match[1].split(";").map((part) => Number(part)) : [];
      const intermediates = match[2] || undefined;
      const final = match[3]!;
      for (const entry of this.csiHandlers) {
        if (
          entry.spec.prefix === "?" &&
          entry.spec.intermediates === intermediates &&
          entry.spec.final === final
        ) {
          if (entry.handler(params)) break;
        }
      }
    }
    callback?.();
  }
}

vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit(): void {}
  },
}));
vi.mock("@xterm/addon-web-links", () => ({
  WebLinksAddon: class {},
}));

import { TerminalView } from "./terminal-view";
import { writeTerminalAppearance } from "./terminal-prefs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let host: HTMLDivElement | undefined;

function createFakeBridge(startResult: Partial<TerminalSessionInfo> = {}) {
  const starts: TerminalStartRequest[] = [];
  const written: Array<{ id: string; data: string }> = [];
  const outputs = new Set<(event: TerminalOutputEvent) => void>();
  const exits = new Set<(event: TerminalExitEvent) => void>();
  let resolveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });
  const bridge: TerminalViewBridge = {
    start: async (request) => {
      starts.push(request);
      const info: TerminalSessionInfo = {
        id: "term-1",
        cwd: request.cwd ?? "/repo",
        backend: "hc",
        ...startResult,
      };
      queueMicrotask(() => resolveStarted());
      return info;
    },
    write: (id, data) => {
      written.push({ id, data });
    },
    resize: () => undefined,
    setPaused: () => undefined,
    dispose: async () => undefined,
    onOutput: (listener) => {
      outputs.add(listener);
      return () => outputs.delete(listener);
    },
    onExit: (listener) => {
      exits.add(listener);
      return () => exits.delete(listener);
    },
    pathForFile: () => "",
    savePastedImage: async () => "",
  };
  const emitOutput = (data: string) => {
    for (const listener of outputs) listener({ id: startResult.id ?? "term-1", data });
  };
  return { bridge, starts, written, emitOutput, started };
}

async function mountTerminal(fake: ReturnType<typeof createFakeBridge>): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(createElement(TerminalView, { cwd: "/repo", active: true, hidden: false, bridge: fake.bridge }));
  });
  await act(async () => {
    await fake.started;
    await Promise.resolve();
  });
}

beforeEach(() => {
  FakeTerminal.last = undefined;
  window.localStorage.clear();
  document.documentElement.dataset.theme = "dark";
  delete document.documentElement.dataset.palette;
  if (!("fonts" in document)) {
    Object.defineProperty(document, "fonts", {
      configurable: true,
      value: {
        status: "loaded",
        load: async () => [],
        ready: Promise.resolve({}),
      },
    });
  }
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
  }
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  host?.remove();
  root = undefined;
  host = undefined;
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-palette");
});

describe("XtermTerminalView color scheme reporting", () => {
  it("answers DECRQM 2031, does not double-report on ?2031h, and syncs hc facts on live theme changes", async () => {
    const fake = createFakeBridge({ backend: "hc" });
    await mountTerminal(fake);

    expect(fake.starts[0]?.colorScheme).toBe("dark");

    fake.emitOutput("\x1b[?2031$p");
    expect(fake.written.map((entry) => entry.data)).toEqual(["\x1b[?2031;2$y"]);

    fake.emitOutput("\x1b[?2031h");
    expect(fake.written).toHaveLength(1);

    fake.emitOutput("\x1b[?2031$p\x1b[?996n");
    expect(fake.written.map((entry) => entry.data)).toEqual([
      "\x1b[?2031;2$y",
      "\x1b[?2031;1$y",
      "\x1b[?997;1n",
    ]);

    fake.written.length = 0;

    await act(async () => {
      document.documentElement.dataset.theme = "dark";
      document.documentElement.dataset.palette = "midnight";
      await Promise.resolve();
    });
    expect(fake.written.map((entry) => entry.data)).toEqual([
      "\x1b]10;rgb:e1e1/eded/f1f1\x1b\\\x1b]11;rgb:1010/1818/1e1e\x1b\\\x1b]12;rgb:5656/c8c8/c1c1\x1b\\",
    ]);

    fake.written.length = 0;

    await act(async () => {
      document.documentElement.dataset.theme = "light";
      document.documentElement.dataset.palette = "frost";
      await Promise.resolve();
    });
    expect(fake.written.map((entry) => entry.data)).toEqual([
      "\x1b[?997;2n",
      "\x1b]10;rgb:2626/3e3e/4949\x1b\\\x1b]11;rgb:f3f3/fafa/fcfc\x1b\\\x1b]12;rgb:0909/6f6f/7979\x1b\\",
    ]);
  });

  it("reports live theme colors and scheme changes to a local PTY backend", async () => {
    const fake = createFakeBridge({ backend: "pty" });
    await mountTerminal(fake);

    fake.emitOutput("\x1b[?2031h");
    await act(async () => {
      writeTerminalAppearance({ themePreset: "peacock-light" });
      await Promise.resolve();
    });
    const written = fake.written.map((entry) => entry.data);
    expect(written).toHaveLength(2);
    expect(written[0]).toBe("\x1b[?997;2n");
    expect(written[1]).toMatch(
      /^\x1b\]10;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}\x1b\\\x1b\]11;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}\x1b\\\x1b\]12;rgb:[0-9a-f]{4}\/[0-9a-f]{4}\/[0-9a-f]{4}\x1b\\$/u,
    );
  });

  it("suppresses stale queries during replay while preserving ?2031h subscription", async () => {
    const fake = createFakeBridge({
      backend: "pty",
      replay: "\x1b[?2031$p\x1b[?2031h\x1b[?996n",
    });
    await mountTerminal(fake);

    expect(fake.written).toEqual([]);

    await act(async () => {
      document.documentElement.dataset.theme = "light";
      await Promise.resolve();
    });
    const written = fake.written.map((entry) => entry.data);
    expect(written).toHaveLength(2);
    expect(written[0]).toBe("\x1b[?997;2n");
    expect(written[1]).toMatch(/^\x1b\]10;rgb:/u);
  });

  it("does not emit mode 2031 or display facts from a passive mobile viewer (fixed grid)", async () => {
    const fake = createFakeBridge({
      backend: "hc",
      remote: true,
      grid: { cols: 100, rows: 30 },
    });
    await mountTerminal(fake);

    fake.emitOutput("\x1b[?2031$p\x1b[?2031h\x1b[?996n");
    await act(async () => {
      document.documentElement.dataset.theme = "light";
      document.documentElement.dataset.palette = "frost";
      await Promise.resolve();
    });
    expect(fake.written).toEqual([]);
  });

  it("repaints every row when a hidden terminal is shown again", async () => {
    const fake = createFakeBridge({ backend: "pty" });
    await mountTerminal(fake);
    const term = FakeTerminal.last!;
    const render = (hidden: boolean) =>
      act(async () => {
        root!.render(createElement(TerminalView, { cwd: "/repo", active: !hidden, hidden, bridge: fake.bridge }));
        await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
      });
    await render(true);
    term.refreshed = [];
    await render(false);
    expect(term.refreshed).toContainEqual([0, term.rows - 1]);
  });
});
