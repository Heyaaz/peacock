/* eslint-disable no-control-regex */
import { describe, expect, it } from "vitest";
import type { TerminalSessionRecord } from "../../shared/terminal-ipc.js";
import { CoreAttachSession, typedOnly } from "../herdr-core/attach-session.js";
import {
  encodeFrame,
  FRAME_AUTOMATIC_INPUT,
  FRAME_CLOSE,
  FRAME_DATA,
  FRAME_FACTS,
  FRAME_FOCUS,
  FRAME_RESIZE,
  type Frame,
  HcConnection,
  type HcTransport,
  makeFrameReader,
} from "../herdr-core/connection.js";
import { MeshTerminalRelay, TerminalGoneError, TerminalNotOpenError } from "../remote/terminal-relay.js";
import { RoutedTerminalProvider, TerminalResizedError } from "./routed-terminal-provider.js";

/**
 * A phone's passive attach to another computer's terminal (mobile M4), from the attach session to the provider:
 * it attaches at the terminal's own size as hc's `resumed` viewer, never resizes, focuses or asks the display,
 * passes on typing only, checks the size before it types, and never starts or ends a terminal.
 */

const CHANNEL = 9;
const decode = (frame: Frame): string => new TextDecoder().decode(frame.payload);

/** hc on the other computer, over one framed connection: answers list/get/attach and records everything else. */
class FakeCore implements HcTransport {
  readonly readable: AsyncIterable<Uint8Array>;
  readonly exited = Promise.withResolvers<unknown>().promise;
  readonly sent: Frame[] = [];
  readonly methods: Array<{ method: string; params: Record<string, unknown> }> = [];
  terminals: Array<{ address: string; cols: number; rows: number; finished_ms: number | null }> = [
    { address: "t7", cols: 132, rows: 41, finished_ms: null },
  ];
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private plain = true;
  private waiters: (() => void)[] = [];
  private readonly frames = makeFrameReader((frame) => this.onFrame(frame), () => {});

  constructor() {
    this.readable = new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
      },
    }) as unknown as AsyncIterable<Uint8Array>;
  }

  write(bytes: Uint8Array): void {
    if (this.plain) {
      this.plain = false;
      this.controller.enqueue(
        new TextEncoder().encode(
          `${JSON.stringify({ id: 0, jsonrpc: "2.0", result: { generation: 1, framed: true, version: "0.1.18", core: { id: "air", name: "Air" }, features: ["framed", "attach"] } })}\n`,
        ),
      );
      return;
    }
    this.frames(bytes);
  }

  kill(): void {}

  output(text: string): void {
    this.controller.enqueue(encodeFrame(CHANNEL, FRAME_DATA, text));
  }

  end(reason: Record<string, unknown>): void {
    this.controller.enqueue(encodeFrame(CHANNEL, FRAME_CLOSE, JSON.stringify(reason)));
  }

  of(kind: number): Frame[] {
    return this.sent.filter((frame) => frame.channel === CHANNEL && frame.kind === kind);
  }

  typed(): string[] {
    return this.of(FRAME_DATA).map(decode);
  }

  until(check: () => boolean): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    const run = (): boolean => {
      if (!check()) return false;
      resolve();
      return true;
    };
    if (!run()) this.waiters.push(() => void run());
    return promise;
  }

  private settle(): void {
    for (const waiter of this.waiters) waiter();
  }

  private reply(id: number, result: unknown): void {
    this.controller.enqueue(encodeFrame(0, FRAME_DATA, JSON.stringify({ jsonrpc: "2.0", id, result })));
  }

  private onFrame(frame: Frame): void {
    if (frame.channel !== 0) {
      this.sent.push(frame);
      if (frame.kind === FRAME_CLOSE) this.controller.enqueue(encodeFrame(frame.channel, FRAME_CLOSE, new Uint8Array(0)));
      this.settle();
      return;
    }
    const message = JSON.parse(decode(frame)) as { id: number; method: string; params: Record<string, unknown> };
    this.methods.push({ method: message.method, params: message.params });
    if (message.method === "terminal.list") this.reply(message.id, { terminals: this.terminals });
    else if (message.method === "terminal.get") {
      const found = this.terminals.find((item) => item.address === message.params.terminal);
      this.reply(message.id, found ?? null);
    } else if (message.method === "terminal.attach") this.reply(message.id, { channel: CHANNEL });
    this.settle();
  }
}

function passiveSession(onData: (data: string) => void = () => {}) {
  const core = new FakeCore();
  const exits: (number | null)[] = [];
  const session = new CoreAttachSession({
    hc: new HcConnection(() => core),
    terminal: "t7",
    cols: 132,
    rows: 41,
    passive: true,
    history: 1000,
    onData,
    onExit: (code) => exits.push(code),
  });
  return { core, session, exits };
}

describe("CoreAttachSession, passive (a phone's viewer)", () => {
  it("attaches as hc's resumed viewer at the size it was given, with the history it was given", async () => {
    const { core, session } = passiveSession();
    session.write("x");
    await core.until(() => core.typed().length === 1);
    expect(core.methods.find((item) => item.method === "terminal.attach")?.params).toEqual({
      terminal: "t7",
      cols: 132,
      rows: 41,
      history: 1000,
      resumed: true,
    });
  });

  it("never asks the phone's display, never turns focus reports on and adds no focus to hc's output", async () => {
    const seen: string[] = [];
    const { core } = passiveSession((data) => seen.push(data));
    // a program turning focus reports off: the desktop's viewer turns them back on, a phone never had them
    core.output("hello\x1b[?1004l");
    await core.until(() => seen.join("").includes("hello"));
    const all = seen.join("");
    expect(all).not.toContain("\x1b[?1004h");
    expect(all).not.toContain("\x1b]10;?");
    expect(all).not.toContain("\x1b[c");
    expect(all.endsWith("hello\x1b[?1004l")).toBe(true);
  });

  it("sends no resize, focus, display facts or automatic input, and passes typing on with every reply taken out", async () => {
    const { core, session } = passiveSession();
    session.resize(40, 20);
    session.winch();
    session.write("\x1b[I");
    session.write("\x1b[O");
    session.write("\x1b[?62;22c", true);
    session.write("\x1b]11;rgb:0000/0000/0000\x1b\\");
    session.write("\x1b[12;40R");
    session.write("\x1b[>0;276;0c");
    session.write("l\x1b[3;1Rs\r");
    await core.until(() => core.typed().length === 1);
    expect(core.typed()).toEqual(["ls\r"]);
    expect(core.of(FRAME_RESIZE)).toEqual([]);
    expect(core.of(FRAME_FOCUS)).toEqual([]);
    expect(core.of(FRAME_FACTS)).toEqual([]);
    expect(core.of(FRAME_AUTOMATIC_INPUT)).toEqual([]);
  });

  it("follows the program's cursor key mode, as the desktop's viewer does", async () => {
    const seen: string[] = [];
    const { core, session } = passiveSession((data) => seen.push(data));
    core.output("\x1b[?1hready");
    await core.until(() => seen.join("").includes("ready"));
    session.write("\x1b[A");
    await core.until(() => core.typed().length === 1);
    expect(core.typed()).toEqual(["\x1bOA"]);
  });

  it("typedOnly keeps keys and drops a viewer's own answers", () => {
    expect(typedOnly("abc\r")).toBe("abc\r");
    expect(typedOnly("\x1b[A\x1b[B")).toBe("\x1b[A\x1b[B");
    expect(typedOnly("\x03")).toBe("\x03");
    expect(typedOnly("\x1b[24;80R")).toBe("");
    expect(typedOnly("\x1b[?1;2c\x1b[>1;10;0c")).toBe("");
    expect(typedOnly("\x1b[?2004;1$y")).toBe("");
    expect(typedOnly("\x1b[?997;1n\x1b[?997;2n")).toBe("");
    expect(typedOnly("\x1b]10;rgb:ffff/ffff/ffff\x07")).toBe("");
    expect(typedOnly("\x1bP>|xterm\x1b\\")).toBe("");
    expect(typedOnly("\x1b[8;24;80t")).toBe("");
    expect(typedOnly("\x1b[Ia\x1b[O")).toBe("a");
  });
});

const record = (extra: Partial<TerminalSessionRecord> = {}): TerminalSessionRecord => ({
  id: "terminal-air",
  title: "air",
  workspace: "~",
  createdAt: new Date(0).toISOString(),
  agentKind: "shell",
  machineId: "machine-air",
  coreId: "air",
  terminalAddress: "t7",
  ...extra,
});

function provider() {
  const core = new FakeCore();
  const hc = new HcConnection(() => core);
  const connects: string[] = [];
  const routed = new RoutedTerminalProvider(
    undefined,
    {
      connect: async (machineId: string) => {
        connects.push(machineId);
        return hc;
      },
    } as never,
    { get: () => undefined, bindTerminal: () => undefined } as never,
  );
  return { core, routed, connects };
}

const neverMakesOrEnds = (core: FakeCore): void => {
  const methods = core.methods.map((item) => item.method);
  for (const forbidden of ["terminal.run", "terminal.kill", "terminal.resize", "terminal.close"])
    expect(methods).not.toContain(forbidden);
};

describe("RoutedTerminalProvider.attachExisting", () => {
  it("attaches at the terminal's current size and types once hc says the size still holds", async () => {
    const { core, routed } = provider();
    const output: string[] = [];
    const handle = await routed.attachExisting(record(), { onData: (data) => output.push(data), onExit: () => {} });
    expect([handle.cols, handle.rows]).toEqual([132, 41]);
    await handle.write("pwd\r");
    await core.until(() => core.typed().length === 1);
    expect(core.typed()).toEqual(["pwd\r"]);
    const methods = core.methods.map((item) => item.method);
    expect(methods).toEqual(["terminal.list", "terminal.attach", "terminal.get"]);
    expect(core.methods[1]!.params).toMatchObject({ terminal: "t7", cols: 132, rows: 41, resumed: true, history: 1000 });
    neverMakesOrEnds(core);
  });

  it("refuses to type into a terminal that changed size since the attach, typing nothing", async () => {
    const { core, routed } = provider();
    const handle = await routed.attachExisting(record(), { onData: () => {}, onExit: () => {} });
    core.terminals[0]!.cols = 80;
    await expect(handle.write("rm -rf build\r")).rejects.toBeInstanceOf(TerminalResizedError);
    expect(core.typed()).toEqual([]);
    neverMakesOrEnds(core);
  });

  it("refuses to type into a terminal that finished", async () => {
    const { core, routed } = provider();
    const handle = await routed.attachExisting(record(), { onData: () => {}, onExit: () => {} });
    core.terminals[0]!.finished_ms = 5;
    await expect(handle.write("x")).rejects.toMatchObject({ kind: "not_found" });
    expect(core.typed()).toEqual([]);
  });

  it.each([
    ["missing", [] as FakeCore["terminals"]],
    ["finished", [{ address: "t7", cols: 80, rows: 24, finished_ms: 10 }]],
  ])("throws for a %s terminal instead of starting one", async (_label, terminals) => {
    const { core, routed } = provider();
    core.terminals = terminals;
    await expect(routed.attachExisting(record(), { onData: () => {}, onExit: () => {} })).rejects.toMatchObject({ kind: "not_found" });
    expect(core.methods.map((item) => item.method)).toEqual(["terminal.list"]);
    neverMakesOrEnds(core);
  });

  it("does not even connect for a session with no terminal", async () => {
    const { routed, connects } = provider();
    await expect(
      routed.attachExisting(record({ terminalAddress: undefined }), { onData: () => {}, onExit: () => {} }),
    ).rejects.toThrow();
    expect(connects).toEqual([]);
  });

  it("detaching closes only the attach: the terminal is not ended, and nothing more is heard", async () => {
    const { core, routed } = provider();
    const output: string[] = [];
    const ends: unknown[] = [];
    const handle = await routed.attachExisting(record(), { onData: (data) => output.push(data), onExit: (end) => ends.push(end) });
    await handle.write("a");
    await core.until(() => core.typed().length === 1);
    handle.detach();
    await core.until(() => core.of(FRAME_CLOSE).length === 1);
    core.output("after");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(output.join("")).not.toContain("after");
    expect(ends).toEqual([]);
    await expect(handle.write("b")).rejects.toThrow();
    neverMakesOrEnds(core);
  });

  it("tells the program's exit once", async () => {
    const { core, routed } = provider();
    const ends: unknown[] = [];
    await routed.attachExisting(record(), { onData: () => {}, onExit: (end) => ends.push(end) });
    await core.until(() => core.methods.some((item) => item.method === "terminal.attach"));
    core.end({ exit_code: 3 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ends).toEqual([{ exitCode: 3 }]);
  });
});

describe("MeshTerminalRelay.attach", () => {
  const relayFor = (items: TerminalSessionRecord[], routed?: RoutedTerminalProvider) =>
    new MeshTerminalRelay({
      store: { get: (id) => items.find((item) => item.id === id), list: () => items },
      connect: async () => {
        throw new Error("a live view goes through the provider");
      },
      ...(routed ? { provider: routed } : {}),
    });

  it("says open it on the desktop first for a session with no terminal, without touching hc", async () => {
    const { core, routed } = provider();
    const item = record({ terminalAddress: undefined });
    await expect(relayFor([item], routed).attach(item, { onData: () => {}, onExit: () => {} })).rejects.toBeInstanceOf(
      TerminalNotOpenError,
    );
    expect(core.methods).toEqual([]);
  });

  it("turns hc's not_found into an ended terminal", async () => {
    const { core, routed } = provider();
    core.terminals = [];
    const item = record();
    await expect(relayFor([item], routed).attach(item, { onData: () => {}, onExit: () => {} })).rejects.toBeInstanceOf(
      TerminalGoneError,
    );
    neverMakesOrEnds(core);
  });

  it("reads where the terminal is from the store, not from the request", async () => {
    const { core, routed } = provider();
    const stored = record({ terminalAddress: "t7" });
    const handle = await relayFor([stored], routed).attach(record({ terminalAddress: "t99" }), { onData: () => {}, onExit: () => {} });
    expect(core.methods[1]!.params).toMatchObject({ terminal: "t7" });
    handle.detach();
  });

  it("has no live view without a provider", async () => {
    const item = record();
    await expect(relayFor([item]).attach(item, { onData: () => {}, onExit: () => {} })).rejects.toThrow(/not available/u);
  });
});
