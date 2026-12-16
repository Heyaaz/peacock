import { describe, expect, it, vi } from "vitest";
import type { AgentControlPreferences } from "../../shared/agent-contract";
import type { Channel, ChannelHandlers, HcConnection } from "../../core/herdr-core/connection";
import { createTauriTerminalBridge } from "./tauri-terminal-bridge";

const preferences = () => ({ agents: {} }) as unknown as AgentControlPreferences;

function remoteFixture() {
  let content: string | undefined;
  let handlers: ChannelHandlers | undefined;
  const calls: Array<[string, Record<string, unknown>]> = [];
  const channel: Channel = {
    id: 1,
    automaticInput: false,
    write: vi.fn(),
    writeAutomatic: vi.fn(),
    resize: vi.fn(),
    credit: vi.fn(),
    focus: vi.fn(),
    facts: vi.fn(),
    close: vi.fn(async () => undefined),
  };
  const listed: Array<Record<string, unknown>> = [];
  const hc = {
    call: vi.fn(async (method: string, params: Record<string, unknown>) => {
      calls.push([method, params]);
      if (method === "terminal.list") return { terminals: listed };
      if (method === "terminal.run") {
        const address = "remote-1";
        listed.push({ address, cols: 80, rows: 24, state: "running", cwd: "/home/pupu" });
        return { address, cwd: "/home/pupu", cols: 80, rows: 24, state: "running" };
      }
      if (method === "terminal.kill") {
        listed.length = 0;
        return { address: params.terminal, state: "exited" };
      }
      throw new Error(`unexpected method ${method}`);
    }),
    open: vi.fn(async (_method: string, _params: Record<string, unknown>, next: ChannelHandlers) => {
      handlers = next;
      return {
        result: { automatic_input: false, channel: 1, resize_notifications: true },
        channel,
      };
    }),
  };
  const invokeNative = vi.fn(async (command: string) => {
    if (command === "terminal_list") return [];
    throw new Error(`local command should not run: ${command}`);
  });
  const connect = vi.fn(async () => ({
    hc: hc as unknown as HcConnection,
    coreId: "core1",
    machineId: "machine1",
    machineName: "Pupu",
  }));
  const bridge = createTauriTerminalBridge(async () => preferences(), {
    invokeNative,
    listenEvents: async () => () => undefined,
    listenHooks: async () => () => undefined,
    readStore: async () => content ?? null,
    writeStore: async (_file, next) => {
      content = next;
    },
    findExecutable: async () => null,
    programVersion: async () => null,
    connectRemoteMachine: connect,
  });
  return { bridge, hc, channel, calls, invokeNative, connect, listed, getHandlers: () => handlers };
}

describe("native remote terminal bridge", () => {
  it("opens, attaches, writes and streams a remote terminal", async () => {
    const { bridge, hc, channel, calls, invokeNative, getHandlers } = remoteFixture();
    const created = await bridge.openRemoteTerminal({
      input: { machineId: "machine1" } as never,
      machine: { id: "machine1", name: "Pupu" } as never,
      hc: hc as unknown as HcConnection,
      coreId: "core1",
      title: "Pupu · Terminal",
      workspace: "~",
    });
    const outputs: string[] = [];
    const exits: Array<{ exitCode: number | null; signal?: number; disconnected?: boolean }> = [];
    bridge.onOutput((event) => outputs.push(event.data));
    bridge.onExit((event) => exits.push(event));
    const started = await bridge.start({
      session: created.sessionId,
      token: 1,
      cols: 100,
      rows: 30,
      colorScheme: "dark",
    });
    expect(started).toMatchObject({ id: created.sessionId, backend: "hc", remote: true });
    expect(hc.call).toHaveBeenCalledWith(
      "terminal.run",
      expect.objectContaining({ labels: { "peacock.session": created.sessionId } }),
    );
    expect(hc.open).toHaveBeenCalledWith(
      "terminal.attach",
      expect.objectContaining({ terminal: "remote-1", cols: 100, rows: 30 }),
      expect.anything(),
    );
    expect(invokeNative).not.toHaveBeenCalled();
    bridge.write(created.sessionId, "ls\r");
    bridge.resize(created.sessionId, 120, 40);
    expect(channel.write).toHaveBeenCalledTimes(1);
    expect(channel.resize).toHaveBeenCalledWith(120, 40);
    getHandlers()?.onData(new TextEncoder().encode("hello from remote\r\n"));
    expect(outputs.join("")).toContain("hello from remote");
    getHandlers()?.onClose({ reason: "exited", exit_code: 7 });
    expect(exits.at(-1)).toMatchObject({ exitCode: 7 });
    expect(calls.some(([method]) => method === "terminal.kill")).toBe(false);
  });

  it("deletes a remote session by killing the hc terminal", async () => {
    const { bridge, hc } = remoteFixture();
    const created = await bridge.openRemoteTerminal({
      input: { machineId: "machine1", terminalAddress: "remote-1" } as never,
      machine: { id: "machine1", name: "Pupu" } as never,
      hc: hc as unknown as HcConnection,
      coreId: "core1",
      title: "Pupu · shell",
      workspace: "~",
      terminalAddress: "remote-1",
    });
    await bridge.start({ session: created.sessionId, token: 2, cols: 80, rows: 24, colorScheme: "dark" });
    await bridge.deleteSession(created.sessionId);
    expect(hc.call).toHaveBeenCalledWith("terminal.kill", { terminal: "remote-1" });
    expect(await bridge.listSessions()).toEqual([]);
  });

  it("reconnects the remote machine instead of reusing a cached connection", async () => {
    const { bridge, hc, connect } = remoteFixture();
    const created = await bridge.openRemoteTerminal({
      input: { machineId: "machine1" } as never,
      machine: { id: "machine1", name: "Pupu" } as never,
      hc: hc as unknown as HcConnection,
      coreId: "core1",
      title: "Pupu · shell",
      workspace: "~",
    });
    await bridge.start({ session: created.sessionId, token: 1, cols: 80, rows: 24, colorScheme: "dark" });
    await bridge.start({
      session: created.sessionId,
      token: 2,
      cols: 80,
      rows: 24,
      colorScheme: "dark",
      restart: true,
    });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenNthCalledWith(1, "machine1");
    expect(connect).toHaveBeenNthCalledWith(2, "machine1");
  });

  it("starts a new run instead of reattaching a finished remote terminal", async () => {
    const { bridge, hc, calls, listed } = remoteFixture();
    listed.push({ address: "remote-1", cols: 80, rows: 24, state: "exited", cwd: "/home/pupu", finished_ms: 123 });
    const created = await bridge.openRemoteTerminal({
      input: { machineId: "machine1", terminalAddress: "remote-1" } as never,
      machine: { id: "machine1", name: "Pupu" } as never,
      hc: hc as unknown as HcConnection,
      coreId: "core1",
      title: "Pupu · shell",
      workspace: "~",
      terminalAddress: "remote-1",
    });
    await bridge.start({ session: created.sessionId, token: 1, cols: 80, rows: 24, colorScheme: "dark" });
    expect(calls.some(([method]) => method === "terminal.run")).toBe(true);
  });
});
