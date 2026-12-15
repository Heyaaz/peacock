import { describe, expect, it } from "vitest";
import { HcConnection } from "../../electron/herdr-core/connection";
import { createLocalHcTransport } from "./local-hc-transport";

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
}

function fixture() {
  const sessions = new Map<string, FakeSession>();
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
        ...(session.running ? {} : { exitCode: 0 }),
      }));
    }
    if (command === "terminal_start") {
      const request = args?.request as Record<string, unknown>;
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
      return null;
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
  return { connection, sessions, emit: (payload: unknown) => listener?.(payload) };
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
});
