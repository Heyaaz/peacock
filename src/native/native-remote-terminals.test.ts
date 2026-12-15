import { describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../shared/agent-contract";
import { clampDimension, createNativeRemoteTerminals, remoteTerminalRecords } from "./native-remote-terminals";

const CLEAR_HISTORY = "\x1b[?1049l\x1b[3J\x1b[H\x1b[2J";

class HcError extends Error {
  readonly kind: string;
  constructor(kind: string, message: string) {
    super(message);
    this.kind = kind;
  }
}

function session(id: string, extra: Record<string, unknown> = {}): AgentSession {
  return {
    id,
    title: "Shell " + id,
    subtitle: "folder",
    workspace: "/work",
    runtime: "herdr",
    status: "idle",
    updatedAt: "now",
    updatedAtMs: 1,
    pinned: false,
    unread: false,
    accent: "#56d4dd",
    ownership: "gajae",
    attachment: "attached",
    agentKind: "shell",
    surfaces: ["terminal"],
    machineId: "machine-1",
    terminalAddress: "t1",
    ...extra,
  } as unknown as AgentSession;
}

interface FakeChannel {
  write: ReturnType<typeof vi.fn>;
  writeAutomatic: ReturnType<typeof vi.fn>;
  resize: ReturnType<typeof vi.fn>;
  credit: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  facts: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
}

function fakeHc(options: { terminals?: Array<Record<string, unknown>>; get?: Record<string, unknown>; read?: Record<string, unknown> } = {}) {
  const channel: FakeChannel = {
    write: vi.fn(),
    writeAutomatic: vi.fn(),
    resize: vi.fn(),
    credit: vi.fn(),
    focus: vi.fn(),
    facts: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  let handlers: { onData: (payload: Uint8Array) => void; onClose: (reason: Record<string, unknown> | null) => void } | undefined;
  const open = vi.fn(async (_method: string, _params: unknown, given: typeof handlers) => {
    handlers = given;
    return { channel };
  });
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === "terminal.list") return { terminals: options.terminals ?? [{ address: "t1", cols: 100, rows: 30, finished_ms: null }] };
    if (method === "terminal.get") return options.get ?? { address: params.terminal, cols: 100, rows: 30, finished_ms: null };
    if (method === "terminal.read") return options.read ?? { text: "screen", complete: true };
    throw new Error("unexpected " + method);
  });
  return { hc: { call, open } as never, call, open, channel, emit: (text: string) => handlers!.onData(new TextEncoder().encode(text)), close: (reason: Record<string, unknown> | null) => handlers!.onClose(reason) };
}

const settle = async (): Promise<void> => {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
};

function build(options: { sessions?: AgentSession[]; hc?: ReturnType<typeof fakeHc>; connect?: () => Promise<{ hc: never }>; invoke?: (command: string, args?: Record<string, unknown>) => Promise<unknown> } = {}) {
  const fake = options.hc ?? fakeHc();
  const sessions = options.sessions ?? [session("terminal-one")];
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const timers = new Map<number, () => void>();
  let next = 0;
  const terminals = createNativeRemoteTerminals({
    listSessions: async () => sessions,
    connect: options.connect ?? (async () => ({ hc: fake.hc })),
    invokeNative: (async (command: string, args: Record<string, unknown> = {}) => {
      calls.push({ command, args });
      return options.invoke ? options.invoke(command, args) : undefined;
    }) as never,
    schedule: (callback) => {
      next += 1;
      timers.set(next, callback);
      return next;
    },
    cancel: (handle) => {
      timers.delete(handle as number);
    },
    log: () => undefined,
  });
  const runTimers = async (): Promise<void> => {
    for (const [id, callback] of [...timers]) {
      timers.delete(id);
      callback();
    }
    await settle();
  };
  return { terminals, fake, calls, timers, runTimers };
}

describe("remote terminal records", () => {
  it("lists only shell terminals on other machines and hides their addresses", () => {
    const records = remoteTerminalRecords([
      session("terminal-one"),
      session("terminal-local", { machineId: undefined }),
      session("terminal-agent", { agentKind: "claude" }),
      session("session-other", { machineId: "machine-2" }),
    ]);
    expect(records.map((record) => record.id)).toEqual(["terminal-one", "session-other"]);
    expect(records[0]).toMatchObject({ machineId: "machine-1", agentKind: "shell" });
    expect(JSON.stringify(records)).not.toContain("terminalAddress");
    expect((records[0]!.row as { id: string }).id).toBe("terminal-one");
  });

  it("pushes the snapshot to the native host", async () => {
    const { terminals, calls } = build();
    await terminals.sync();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toBe("native_remote_terminals_sync");
    expect((calls[0]!.args.records as unknown[]).length).toBe(1);
  });

  it("clamps dimensions like the desktop does", () => {
    expect(clampDimension(0)).toBe(1);
    expect(clampDimension("80")).toBe(80);
    expect(clampDimension(99999)).toBe(1000);
    expect(clampDimension(undefined)).toBe(1);
  });
});

describe("remote terminal attach", () => {
  it("attaches passively with history and reports the live size", async () => {
    const { terminals, fake } = build();
    expect(await terminals.attach({ attachId: "a1", sessionId: "terminal-one" })).toEqual({ ok: true, cols: 100, rows: 30 });
    expect(fake.open).toHaveBeenCalledWith(
      "terminal.attach",
      expect.objectContaining({ terminal: "t1", cols: 100, rows: 30, history: 1000, resumed: true }),
      expect.anything(),
    );
  });

  it("maps missing, unopened and finished terminals to host codes", async () => {
    expect(await build().terminals.attach({ attachId: "a1", sessionId: "terminal-missing" })).toEqual({ ok: false, code: "gone" });
    expect(
      await build({ sessions: [session("terminal-one", { terminalAddress: undefined })] }).terminals.attach({ attachId: "a1", sessionId: "terminal-one" }),
    ).toEqual({ ok: false, code: "not-open" });
    expect(
      await build({ hc: fakeHc({ terminals: [{ address: "t1", cols: 80, rows: 24, finished_ms: 5 }] }) }).terminals.attach({ attachId: "a1", sessionId: "terminal-one" }),
    ).toEqual({ ok: false, code: "gone" });
    expect(
      await build({ connect: async () => { throw new Error("offline"); } }).terminals.attach({ attachId: "a1", sessionId: "terminal-one" }),
    ).toEqual({ ok: false, code: "failed" });
    const gone = fakeHc();
    gone.call.mockRejectedValueOnce(new HcError("not_found", "no such terminal"));
    expect(await build({ hc: gone }).terminals.attach({ attachId: "a1", sessionId: "terminal-one" })).toEqual({ ok: false, code: "gone" });
  });

  it("refuses to reuse an attach id", async () => {
    const { terminals } = build();
    expect((await terminals.attach({ attachId: "a1", sessionId: "terminal-one" })).ok).toBe(true);
    expect(await terminals.attach({ attachId: "a1", sessionId: "terminal-one" })).toEqual({ ok: false, code: "failed" });
  });
});

describe("remote terminal output", () => {
  it("coalesces output and clears the screen before the first chunk", async () => {
    const { terminals, fake, calls, runTimers, timers } = build();
    await terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    fake.emit("he");
    fake.emit("llo");
    expect(timers.size).toBe(1);
    expect(calls).toHaveLength(0);
    await runTimers();
    expect(calls).toEqual([{ command: "native_remote_terminal_output", args: { attachId: "a1", data: CLEAR_HISTORY + "hello" } }]);
    fake.emit("!");
    await runTimers();
    expect(calls[1]!.args.data).toBe("!");
  });

  it("flushes immediately once a chunk gets large", async () => {
    const { terminals, fake, calls, timers } = build();
    await terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    fake.emit("x".repeat(40_000));
    await settle();
    expect(timers.size).toBe(0);
    expect(calls).toHaveLength(1);
    expect((calls[0]!.args.data as string).length).toBeGreaterThan(40_000);
  });

  it("holds back credit while the host asks to pause and grants it on resume", async () => {
    const { terminals, fake } = build();
    await terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    terminals.pause({ attachId: "a1" });
    fake.emit("data");
    expect(fake.channel.credit).not.toHaveBeenCalled();
    terminals.resume({ attachId: "a1" });
    expect(fake.channel.credit).toHaveBeenCalledWith(4);
  });

  it("flushes pending output and then reports how the terminal ended", async () => {
    const { terminals, fake, calls } = build();
    await terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    fake.emit("bye");
    fake.close({ exit_code: 3 });
    await settle();
    expect(calls.map((call) => call.command)).toEqual(["native_remote_terminal_output", "native_remote_terminal_exit"]);
    expect(calls[1]!.args).toEqual({ attachId: "a1", exitCode: 3, signal: null, disconnected: null });
    expect(await terminals.write({ attachId: "a1", data: "x" })).toEqual({ ok: false, code: "gone" });
  });

  it("reports a lost connection as a disconnect", async () => {
    const { terminals, fake, calls } = build();
    await terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    fake.close(null);
    await settle();
    expect(calls.at(-1)!.args).toEqual({ attachId: "a1", exitCode: 0, signal: null, disconnected: true });
  });

  it("detaches when the host can no longer accept output", async () => {
    const { terminals, fake, runTimers } = build({
      invoke: async (command) => {
        if (command === "native_remote_terminal_output") throw new Error("Unknown terminal attach");
        return undefined;
      },
    });
    await terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    fake.emit("data");
    await runTimers();
    expect(fake.channel.close).toHaveBeenCalled();
    expect(await terminals.write({ attachId: "a1", data: "x" })).toEqual({ ok: false, code: "gone" });
  });

  it("detaches on request and stops delivering output", async () => {
    const { terminals, fake, calls, runTimers } = build();
    await terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    terminals.detach({ attachId: "a1" });
    expect(fake.channel.close).toHaveBeenCalled();
    fake.emit("late");
    await runTimers();
    expect(calls).toHaveLength(0);
  });
});

describe("remote terminal input", () => {
  it("types into the live terminal", async () => {
    const { terminals, fake } = build();
    await terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    expect(await terminals.write({ attachId: "a1", data: "ls\r" })).toEqual({ ok: true });
    expect(fake.channel.write).toHaveBeenCalledWith("ls\r");
  });

  it("refuses to type after the terminal was resized or finished", async () => {
    const resized = fakeHc({ get: { cols: 120, rows: 30, finished_ms: null } });
    const first = build({ hc: resized });
    await first.terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    expect(await first.terminals.write({ attachId: "a1", data: "x" })).toEqual({ ok: false, code: "resized" });
    expect(resized.channel.write).not.toHaveBeenCalled();
    const finished = fakeHc({ get: { cols: 100, rows: 30, finished_ms: 9 } });
    const second = build({ hc: finished });
    await second.terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    expect(await second.terminals.write({ attachId: "a1", data: "x" })).toEqual({ ok: false, code: "gone" });
  });

  it("ignores empty input without touching the terminal", async () => {
    const { terminals, fake } = build();
    await terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    await settle();
    expect(await terminals.write({ attachId: "a1", data: "" })).toEqual({ ok: true });
    expect(fake.channel.write).not.toHaveBeenCalled();
  });
});

describe("remote terminal screen", () => {
  it("reads the screen text from the machine", async () => {
    const { terminals, fake } = build();
    expect(await terminals.read({ sessionId: "terminal-one", lines: 50 })).toEqual({ ok: true, text: "screen", complete: true });
    expect(fake.call).toHaveBeenCalledWith("terminal.read", { terminal: "t1", lines: 50 });
  });

  it("maps absent and ended terminals", async () => {
    expect(await build().terminals.read({ sessionId: "terminal-missing", lines: 10 })).toEqual({ ok: false, code: "gone" });
    expect(
      await build({ sessions: [session("terminal-one", { terminalAddress: undefined })] }).terminals.read({ sessionId: "terminal-one", lines: 10 }),
    ).toEqual({ ok: false, code: "not-open" });
    const ended = fakeHc();
    ended.call.mockRejectedValueOnce(new HcError("not_found", "gone"));
    expect(await build({ hc: ended }).terminals.read({ sessionId: "terminal-one", lines: 10 })).toEqual({ ok: false, code: "gone" });
  });
});

describe("disposal", () => {
  it("detaches every live view", async () => {
    const { terminals, fake } = build();
    await terminals.attach({ attachId: "a1", sessionId: "terminal-one" });
    terminals.dispose();
    expect(fake.channel.close).toHaveBeenCalled();
  });
});
