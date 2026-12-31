import { describe, expect, it, vi } from "vitest";
import { acpAvailability, spawnTauriAcp } from "./tauri-acp-process";

function harness(start: () => Promise<unknown> = async () => ({ id: "x", pid: 42 })) {
  let handler: ((payload: unknown) => void) | undefined;
  const order: string[] = [];
  const unlisten = vi.fn();
  const calls: [string, unknown][] = [];
  const invokeNative = vi.fn(async (command: string, args?: unknown) => {
    calls.push([command, args]);
    order.push(command);
    if (command === "native_acp_start") return start();
    return undefined;
  });
  const listenEvents = vi.fn(async (next: (payload: unknown) => void) => {
    order.push("listen");
    handler = next;
    return unlisten;
  });
  return { invokeNative, listenEvents, unlisten, calls, order, emit: (payload: unknown) => handler?.(payload) };
}

describe("spawnTauriAcp", () => {
  it("listens before starting agy and relays its lines, stderr and exit", async () => {
    const h = harness();
    const child = await spawnTauriAcp("agy-1", "/work", { invokeNative: h.invokeNative as never, listenEvents: h.listenEvents });
    expect(h.order.slice(0, 2)).toEqual(["listen", "native_acp_start"]);
    const id = (h.calls[0]![1] as { id: string; cwd: string }).id;
    expect(h.calls[0]![1]).toEqual({ id, cwd: "/work" });
    expect(child.pid).toBe(42);
    const lines: string[] = [];
    const errors: string[] = [];
    const exits: [number | null, string | null][] = [];
    child.stdout?.on("data", (chunk) => lines.push(chunk));
    child.stderr?.on("data", (chunk) => errors.push(chunk));
    child.on("exit", (code, signal) => exits.push([code, signal]));
    h.emit({ kind: "line", id: "someone-else", line: "{}" });
    h.emit({ kind: "line", id, line: '{"jsonrpc":"2.0"}' });
    h.emit({ kind: "lines", id, lines: ['{"jsonrpc":"2.0","id":1}', '{"jsonrpc":"2.0","id":2}'] });
    h.emit({ kind: "stderr", id, text: "warn" });
    expect(lines).toEqual(['{"jsonrpc":"2.0"}\n', '{"jsonrpc":"2.0","id":1}\n{"jsonrpc":"2.0","id":2}\n']);
    expect(errors).toEqual(["warn"]);
    child.stdin?.write('{"id":1}\n');
    await vi.waitFor(() => expect(h.calls.some(([command]) => command === "native_acp_write")).toBe(true));
    expect(h.calls.find(([command]) => command === "native_acp_write")?.[1]).toEqual({ id, data: '{"id":1}\n' });
    child.kill("SIGTERM");
    child.kill("SIGKILL");
    expect(h.calls.filter(([command]) => command === "native_acp_stop")).toEqual([["native_acp_stop", { id }]]);
    h.emit({ kind: "exit", id, code: null, signal: 15 });
    expect(exits).toEqual([[null, "SIGTERM"]]);
    expect(h.unlisten).toHaveBeenCalledTimes(1);
    expect(child.stdin?.write("late")).toBe(false);
  });

  it("asks for the sandbox when the process may only read", async () => {
    const h = harness();
    await spawnTauriAcp("agy-r", "/work", { readOnly: "/work", invokeNative: h.invokeNative as never, listenEvents: h.listenEvents });
    expect(h.calls[0]![1]).toMatchObject({ cwd: "/work", readOnly: "/work" });
  });

  it("stops listening when agy cannot start", async () => {
    const h = harness(async () => {
      throw "agy missing";
    });
    await expect(spawnTauriAcp("agy-2", "/work", { invokeNative: h.invokeNative as never, listenEvents: h.listenEvents })).rejects.toThrow(
      "agy missing",
    );
    expect(h.unlisten).toHaveBeenCalledTimes(1);
  });

  it("delivers lines, stderr and exit events that arrive while starting", async () => {
    const h = harness(async () => {
      const args = h.calls.find(([command]) => command === "native_acp_start")?.[1];
      const id =
        args && typeof args === "object" && "id" in args && typeof args.id === "string" ? args.id : "";
      h.emit({ kind: "line", id, line: '{"jsonrpc":"2.0"}' });
      h.emit({ kind: "stderr", id, text: "early error" });
      h.emit({ kind: "exit", id, code: 3, signal: null });
      return { id, pid: 7 };
    });
    const child = await spawnTauriAcp("agy-early", "/work", {
      invokeNative: h.invokeNative as never,
      listenEvents: h.listenEvents,
    });
    const lines: string[] = [];
    const errors: string[] = [];
    const exits: [number | null, string | null][] = [];
    child.stdout?.on("data", (chunk) => lines.push(chunk));
    child.stderr?.on("data", (chunk) => errors.push(chunk));
    child.on("exit", (code, signal) => exits.push([code, signal]));
    expect(lines).toEqual(['{"jsonrpc":"2.0"}\n']);
    expect(errors).toEqual(["early error"]);
    await vi.waitFor(() => expect(exits).toEqual([[3, null]]));
    expect(child.stdin?.write("late")).toBe(false);
  });

  it("reports whether agy is installed", async () => {
    expect(await acpAvailability((async () => ({ installed: true, binary: "/bin/agy" })) as never)).toEqual({
      installed: true,
      binary: "/bin/agy",
    });
    expect(await acpAvailability((async () => ({ installed: false, reason: "no agy" })) as never)).toEqual({
      installed: false,
      reason: "no agy",
    });
  });

  it("passes agent gjc when checking availability and starting gjc ACP", async () => {
    const h = harness();
    await spawnTauriAcp("gjc-1", "/work", {
      agent: "gjc",
      preset: "astra",
      invokeNative: h.invokeNative as never,
      listenEvents: h.listenEvents,
    });
    const startCall = h.calls.find(([command]) => command === "native_acp_start");
    expect(startCall?.[1]).toMatchObject({ cwd: "/work", agent: "gjc", preset: "astra" });
    const availInvoke = vi.fn(async () => ({ installed: true, binary: "/bin/gjc" }));
    expect(await acpAvailability(availInvoke as never, "gjc")).toEqual({
      installed: true,
      binary: "/bin/gjc",
    });
    expect(availInvoke).toHaveBeenCalledWith("native_acp_available", { agent: "gjc" });
  });
});
