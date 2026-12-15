import { describe, expect, it } from "vitest";
import { HcConnection } from "../../core/herdr-core/connection";
import { createLocalHcTransport, lastLines } from "./local-hc-transport";

const settle = async (): Promise<void> => {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
};

interface FakeSession {
  id: string;
  cwd: string;
  cols: number;
  rows: number;
  replay: string;
  seq: number;
  running: boolean;
  title?: string;
  labels?: Record<string, unknown>;
  argv: string[];
  created_ms: number;
  writes: string[];
  resizes: Array<[number, number]>;
  sends: string[];
  keyInputs: string[];
  reported?: boolean;
  status?: Record<string, unknown> | null;
  turn?: number;
}

function fixture() {
  const sessions = new Map<string, FakeSession>();
  const starts: Array<Record<string, unknown>> = [];
  let listener: ((payload: unknown) => void) | undefined;
  const invokeNative = async (command: string, args?: Record<string, unknown>) => {
    if (command === "native_mesh_host_info") return { hostname: "TestHost", platform: "macos" };
    if (command === "native_mesh_exec") {
      return {
        code: 0,
        ms: 1,
        stdout: btoa("ok"),
        stderr: "",
        timed_out: false,
        truncated: false,
        signal: null,
      };
    }
    if (command === "terminal_list") {
      return [...sessions.values()].map((session) => ({
        id: session.id,
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        argv: session.argv,
        title: session.title ?? session.id,
        labels: session.labels ?? {},
        created_ms: session.created_ms,
        running: session.running,
        reported: session.reported === true,
        status: session.status ?? null,
        turn: session.turn ?? 0,
        ...(session.running ? {} : { exitCode: 0 }),
      }));
    }
    if (command === "terminal_start") {
      const request = args?.request as Record<string, unknown>;
      starts.push(request);
      const id = String(request.id);
      let session = sessions.get(id);
      if (!session) {
        session = {
          id,
          cwd: String(request.cwd ?? "/tmp"),
          cols: Number(request.cols ?? 80),
          rows: Number(request.rows ?? 24),
          replay: "existing output\r\n",
          seq: 16,
          running: true,
          title: typeof request.title === "string" ? request.title : undefined,
          labels: (request.labels as Record<string, unknown>) ?? {},
          argv: Array.isArray(request.argv) ? (request.argv as string[]) : [],
          created_ms: 1000,
          writes: [],
          resizes: [],
          sends: [],
          keyInputs: [],
        };
        sessions.set(id, session);
      }
      return {
        id,
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        argv: session.argv,
        title: session.title ?? id,
        labels: session.labels ?? {},
        created_ms: session.created_ms,
        generation: 1,
        replay: session.replay,
        replaySeq: session.seq,
        reported: session.reported === true,
        status: session.status ?? null,
        turn: session.turn ?? 0,
      };
    }
    if (command === "terminal_write") {
      const session = sessions.get(String(args?.id));
      if (!session) throw new Error("not found");
      session.writes.push(String(args?.data));
      const data = String(args?.data);
      session.replay += data;
      session.seq += data.length;
      listener?.({ kind: "output", id: session.id, data, seq: session.seq });
      if (data === "\x1b" && session.running) {
        session.reported = true;
        const current = typeof session.status?.state === "string" ? session.status.state : "working";
        const next = current === "working" || current === "blocked" ? "idle" : current;
        session.status = { state: next };
        const report = `\x1b]7501;${next}\x07`;
        session.replay += report;
        session.seq += report.length;
        listener?.({ kind: "output", id: session.id, data: report, seq: session.seq });
      }
      return null;
    }
    if (command === "terminal_send") {
      const session = sessions.get(String(args?.id));
      if (!session) throw new Error("not found");
      session.sends.push(String(args?.text));
      return { sent: true };
    }
    if (command === "terminal_keys") {
      const session = sessions.get(String(args?.id));
      if (!session) throw new Error("not found");
      session.keyInputs.push(String(args?.data));
      return { sent: true };
    }
    if (command === "terminal_resize") {
      const session = sessions.get(String(args?.id));
      if (!session) throw new Error("not found");
      session.cols = Number(args?.cols);
      session.rows = Number(args?.rows);
      session.resizes.push([session.cols, session.rows]);
      return null;
    }
    if (command === "terminal_kill") {
      const session = sessions.get(String(args?.id));
      if (!session) throw new Error("not found");
      session.running = false;
      listener?.({ kind: "exit", id: session.id, exitCode: 0, signal: null });
      return { id: session.id, exitCode: 0 };
    }
    if (command === "terminal_label") {
      const session = sessions.get(String(args?.id));
      if (!session) throw new Error("not found");
      session.labels = args?.labels as Record<string, unknown>;
      return {
        id: session.id,
        cwd: session.cwd,
        cols: session.cols,
        rows: session.rows,
        argv: session.argv,
        title: session.title ?? session.id,
        labels: session.labels,
        created_ms: session.created_ms,
        running: session.running,
      };
    }
    throw new Error(`unexpected command: ${command}`);
  };
  const listenTerminal = async (handler: (payload: unknown) => void) => {
    listener = handler;
    return () => {
      if (listener === handler) listener = undefined;
    };
  };
  const connection = new HcConnection(() =>
    createLocalHcTransport({
      invokeNative,
      listenTerminal,
      newId: () => "test",
      appVersion: "9.9.9",
    }),
  );
  return { connection, sessions, starts, emit: (payload: unknown) => listener?.(payload) };
}

describe("local hc transport", () => {
  it("answers hello and lists the native terminal host", async () => {
    const { connection } = fixture();
    const hello = await connection.hello();
    expect(hello.version).toBe("9.9.9");
    expect(hello.core.id).toBe("peacock-local");
    expect(hello.methods).toEqual(expect.arrayContaining(["terminal.attach", "machine.exec"]));
    const listed = await connection.call("terminal.list", {});
    expect(listed.terminals).toEqual([]);
  });

  it("runs, attaches, streams and writes remote terminals", async () => {
    const { connection, sessions, emit } = fixture();
    const started = await connection.call("terminal.run", {
      argv: ["/bin/zsh", "-l"],
      labels: { team: "remote" },
      name: "Remote shell",
      size: { cols: 100, rows: 30 },
    });
    expect(started.address).toMatch(/^remote-/u);
    expect(started.cols).toBe(100);
    expect(started.state).toBe("running");
    expect(sessions.get(started.address)?.argv).toEqual(["/bin/zsh", "-l"]);
    const chunks: string[] = [];
    const opened = await connection.open(
      "terminal.attach",
      { terminal: started.address, cols: 90, rows: 25, history: 100 },
      {
        credit: "manual",
        onData: (data) => chunks.push(new TextDecoder().decode(data)),
        onClose: () => undefined,
      },
    );
    expect(opened.result.automatic_input).toBe(false);
    expect(opened.result.terminal.address).toBe(started.address);
    expect(chunks.join("")).toContain("existing output");
    emit({ kind: "output", id: started.address, data: "live\r\n", seq: 100 });
    await Promise.resolve();
    await Promise.resolve();
    expect(chunks.join("")).toContain("live");
    opened.channel.write("echo hi\r");
    opened.channel.resize(120, 40);
    await Promise.resolve();
    expect(sessions.get(started.address)?.writes).toEqual(["echo hi\r"]);
    expect(sessions.get(started.address)?.resizes).toEqual([[120, 40]]);
    const relabel = await connection.call("terminal.label", {
      terminal: started.address,
      labels: { team: "ops" },
    });
    expect(relabel.labels).toEqual({ team: "ops" });
    const killed = await connection.call("terminal.kill", { terminal: started.address });
    expect(killed.state).toBe("exited");
    expect(sessions.get(started.address)?.running).toBe(false);
  });

  it("passes machine.exec through the host command", async () => {
    const { connection } = fixture();
    const result = await connection.call("machine.exec", {
      argv: ["/bin/echo", "ok"],
      cwd: "/tmp",
      timeout: 5,
    });
    expect(result.code).toBe(0);
    expect(new TextDecoder().decode(Uint8Array.from(atob(result.stdout), (char) => char.charCodeAt(0)))).toBe("ok");
  });

  it("pushes terminal lifecycle events to subscribers", async () => {
    const { connection, emit } = fixture();
    const lines: Array<{ method: string; params: { type: string; terminal: string; seq: number; data: Record<string, unknown> } }> = [];
    let pending = "";
    const opened = await connection.open(
      "events.subscribe",
      {},
      {
        credit: "manual",
        onData: (data) => {
          pending += new TextDecoder().decode(data);
          let end = pending.indexOf("\n");
          while (end !== -1) {
            lines.push(JSON.parse(pending.slice(0, end)));
            pending = pending.slice(end + 1);
            end = pending.indexOf("\n");
          }
        },
        onClose: () => undefined,
      },
    );
    expect(opened.result.terminals).toEqual([]);
    const started = await connection.call("terminal.run", { name: "Pushed", labels: { team: "remote" } });
    await settle();
    expect(lines.map((line) => [line.params.type, line.params.terminal])).toEqual([["created", started.address]]);
    expect(lines[0]!.method).toBe("event");
    expect(lines[0]!.params.data.labels).toEqual({ team: "remote" });

    emit({ kind: "exit", id: started.address, exitCode: 2, signal: null });
    await settle();
    expect(lines[1]!.params.type).toBe("finished");
    expect(lines[1]!.params.data).toMatchObject({ reason: "exited", exit_code: 2 });

    await connection.call("terminal.kill", { terminal: started.address });
    await settle();
    expect(lines.filter((line) => line.params.type === "finished")).toHaveLength(1);

    await connection.call("terminal.rm", { terminal: started.address });
    await settle();
    expect(lines.at(-1)!.params.type).toBe("removed");
    expect(lines.map((line) => line.params.seq)).toEqual([...lines.map((line) => line.params.seq)].sort((a, b) => a - b));

    await opened.channel.close();
    await settle();
    const before = lines.length;
    await connection.call("terminal.run", { name: "After close" });
    await settle();
    expect(lines).toHaveLength(before);
  });

  it("filters events and the initial snapshot by terminal and label", async () => {
    const { connection } = fixture();
    const mine = await connection.call("terminal.run", { name: "mine", labels: { team: "a" } });
    const lines: string[] = [];
    const opened = await connection.open(
      "events.subscribe",
      { labels: { team: "b" } },
      {
        credit: "manual",
        onData: (data) => lines.push(new TextDecoder().decode(data)),
        onClose: () => undefined,
      },
    );
    expect(opened.result.terminals).toEqual([]);
    await connection.call("terminal.run", { name: "other", labels: { team: "a" } });
    await settle();
    expect(lines).toEqual([]);
    expect(mine.address).toMatch(/^remote-/u);
  });

  it("replays only the requested history and attaches passively without resizing", async () => {
    const { connection, sessions, starts } = fixture();
    const started = await connection.call("terminal.run", { size: { cols: 100, rows: 30 } });
    const session = sessions.get(started.address)!;
    session.replay = "one\r\ntwo\r\nthree\r\nfour\r\n";
    const attach = async (params: Record<string, unknown>) => {
      const chunks: string[] = [];
      const opened = await connection.open(
        "terminal.attach",
        { terminal: started.address, cols: 40, rows: 10, ...params },
        { credit: "manual", onData: (data) => chunks.push(new TextDecoder().decode(data)), onClose: () => undefined },
      );
      await settle();
      return { opened, text: chunks.join("") };
    };
    expect((await attach({ history: 2 })).text).toBe("three\r\nfour\r\n");
    expect((await attach({ history: 0 })).text).toBe("");
    expect((await attach({})).text).toBe("one\r\ntwo\r\nthree\r\nfour\r\n");
    expect(starts.at(-1)).toMatchObject({ id: started.address, cols: 40, rows: 10 });
    const passive = await attach({ history: 1, resumed: true });
    expect(passive.text).toBe("four\r\n");
    expect(starts.at(-1)).toMatchObject({ id: started.address, cols: 100, rows: 30 });
    expect(passive.opened.result.terminal.cols).toBe(100);
    expect(passive.opened.result.terminal.rows).toBe(30);
  });

  it("acknowledges channels the peer closes so the peer does not wait for a timeout", async () => {
    const { connection } = fixture();
    const started = await connection.call("terminal.run", {});
    const closed: unknown[] = [];
    const opened = await connection.open(
      "terminal.attach",
      { terminal: started.address, cols: 80, rows: 24 },
      { credit: "manual", onData: () => undefined, onClose: (reason) => closed.push(reason) },
    );
    await opened.channel.close();
    expect(closed).toHaveLength(1);
  });

  it("sends input through the quiet host send and honors status checks", async () => {
    const { connection, sessions } = fixture();
    const started = await connection.call("terminal.run", {});
    const session = sessions.get(started.address)!;
    const sent = await connection.call("terminal.send", { terminal: started.address, text: "hello" });
    expect(session.sends).toEqual(["hello"]);
    expect(sent).toMatchObject({ status: null, turn: 0, wait: null });
    session.reported = true;
    session.status = { state: "blocked" };
    await expect(
      connection.call("terminal.send", { terminal: started.address, text: "again" }),
    ).rejects.toThrow("waiting for approval");
    session.status = { state: "working" };
    const working = await connection.call("terminal.send", { terminal: started.address, text: "next" });
    expect(working).toMatchObject({ started: true, status: "working" });
    expect(session.sends).toEqual(["hello", "next"]);
  });

  it("encodes named keys through terminal_keys", async () => {
    const { connection, sessions } = fixture();
    const started = await connection.call("terminal.run", {});
    const session = sessions.get(started.address)!;
    session.reported = true;
    session.status = { state: "idle" };
    const result = await connection.call("terminal.keys", {
      terminal: started.address,
      keys: ["ctrl+c", "escape", "enter"],
    });
    expect(session.keyInputs).toEqual(["\x03\x1b\r"]);
    expect(result).toEqual({ status: "idle", turn: 0 });
  });

  it("interrupts with ctrl-c when unreported and Escape when status is reported", async () => {
    const { connection, sessions } = fixture();
    const started = await connection.call("terminal.run", {});
    const session = sessions.get(started.address)!;
    const unreported = await connection.call("terminal.interrupt", {
      terminal: started.address,
      timeout: 0.05,
    });
    expect(unreported).toEqual({ key: "ctrl+c", outcome: "unknown" });
    expect(session.writes.at(-1)).toBe("\x03");
    session.reported = true;
    session.status = { state: "working" };
    session.turn = 1;
    const reported = await connection.call("terminal.interrupt", {
      terminal: started.address,
      timeout: 0.05,
    });
    expect(reported).toEqual({ key: "esc", outcome: "stopped" });
    expect(session.writes.at(-1)).toBe("\x1b");
  });

  it("reports an immediate stop when interrupting an idle or done terminal", async () => {
    const { connection, sessions } = fixture();
    const started = await connection.call("terminal.run", {});
    const session = sessions.get(started.address)!;
    session.reported = true;
    for (const state of ["idle", "done"]) {
      session.status = { state };
      const result = await connection.call("terminal.interrupt", {
        terminal: started.address,
        timeout: 0.05,
      });
      expect(result).toEqual({ key: "esc", outcome: "stopped" });
    }
  });

  it("does not add turns again when reading or attaching replays history", async () => {
    const { connection, sessions } = fixture();
    const started = await connection.call("terminal.run", {});
    const session = sessions.get(started.address)!;
    session.replay = "\x1b]7501;idle\x07\x1b]7501;working\x07";
    session.reported = true;
    session.status = { state: "working" };
    session.turn = 1;
    await connection.call("terminal.read", { terminal: started.address });
    await connection.call("terminal.read", { terminal: started.address });
    const opened = await connection.open(
      "terminal.attach",
      { terminal: started.address, cols: 80, rows: 24 },
      { credit: "manual", onData: () => undefined, onClose: () => undefined },
    );
    await settle();
    const keys = await connection.call("terminal.keys", { terminal: started.address, keys: [] });
    expect(keys).toEqual({ status: "working", turn: 1 });
    await opened.channel.close();
  });

  it("updates label filters after terminal labels change", async () => {
    const { connection, emit } = fixture();
    const started = await connection.call("terminal.run", { labels: { team: "a" } });
    const lines: Array<{ params: { type: string; terminal: string } }> = [];
    let pending = "";
    const opened = await connection.open(
      "events.subscribe",
      { labels: { team: "ops" } },
      {
        credit: "manual",
        onData: (data) => {
          pending += new TextDecoder().decode(data);
          let end = pending.indexOf("\n");
          while (end !== -1) {
            lines.push(JSON.parse(pending.slice(0, end)));
            pending = pending.slice(end + 1);
            end = pending.indexOf("\n");
          }
        },
        onClose: () => undefined,
      },
    );
    expect(opened.result.terminals).toEqual([]);
    await connection.call("terminal.label", {
      terminal: started.address,
      labels: { team: "ops" },
    });
    emit({ kind: "exit", id: started.address, exitCode: 0, signal: null });
    await settle();
    expect(lines.map((line) => [line.params.type, line.params.terminal])).toEqual([
      ["finished", started.address],
    ]);
    await opened.channel.close();
  });

  it("keeps whole lines when trimming history", () => {
    expect(lastLines("a\nb\nc", 2)).toBe("b\nc");
    expect(lastLines("a\nb\nc\n", 2)).toBe("b\nc\n");
    expect(lastLines("a\nb", 5)).toBe("a\nb");
    expect(lastLines("a\nb", 0)).toBe("");
  });
});
