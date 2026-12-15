import { describe, expect, it, vi } from "vitest";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { cdpKeyOf } from "./native-browser-cdp";
import type { invoke } from "@tauri-apps/api/core";
import { createTauriBrowserBridge } from "./tauri-browser-bridge";

function fixture() {
  let stateHandler: ((payload: unknown) => void) | undefined;
  let cdpHandler: ((payload: unknown) => void) | undefined;
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const writes: Array<{ connectionId: number; message: Record<string, unknown> }> = [];
  let wake: Array<() => void> = [];
  const invokeNative = vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    if (command === "native_browser_cdp_grant") return 9444;
    if (command === "native_browser_cdp_write") {
      writes.push({
        connectionId: args.connectionId as number,
        message: args.message as Record<string, unknown>,
      });
      for (const resolve of wake.splice(0)) resolve();
      return undefined;
    }
    if (command === "native_browser_cdp_command") return { ok: true, value: { result: {} } };
    if (command === "native_browser_snapshot") return "data:image/png;base64,AAAA";
    return undefined;
  });
  const listenNative = async (handler: (payload: unknown) => void): Promise<UnlistenFn> => {
    stateHandler = handler;
    return () => undefined;
  };
  const listenCdpEvents = async (handler: (payload: unknown) => void): Promise<UnlistenFn> => {
    cdpHandler = handler;
    return () => undefined;
  };
  const bridge = createTauriBrowserBridge({
    invokeNative: invokeNative as unknown as typeof invoke,
    listenNative,
    listenCdpEvents,
    newSecret: () => "secret",
    newRequestId: () => "req-1",
    now: () => 2_000,
  });
  const waitFor = async <T>(pick: () => T | undefined): Promise<T> => {
    for (;;) {
      const found = pick();
      if (found !== undefined) return found;
      await new Promise<void>((resolve) => wake.push(resolve));
    }
  };
  return {
    bridge,
    calls,
    writes,
    invokeNative,
    waitFor,
    emitState: (payload: unknown) => stateHandler?.(payload),
    emitCdp: (payload: unknown) => cdpHandler?.(payload),
  };
}

const paneState = {
  id: "pane-1",
  url: "https://example.com/",
  title: "Example",
  loading: false,
  canGoBack: false,
  canGoForward: false,
};

describe("tauri browser bridge agent control", () => {
  it("issues a native grant, routes CDP frames, hands off control and revokes", async () => {
    const { bridge, calls, writes, waitFor, emitState, emitCdp } = fixture();
    const states: Array<Record<string, unknown>> = [];
    bridge.onState((state) => states.push(state as unknown as Record<string, unknown>));
    emitState(paneState);
    expect(states).toHaveLength(1);
    const issued = await bridge.issueGrant("pane-1", "Coding agent");
    const expectedHash = await cdpKeyOf("secret");
    expect(issued).toMatchObject({
      active: true,
      driver: "Coding agent",
      port: 9444,
      secret: "secret",
      keyHash: expectedHash,
      control: "agent",
      connectedClients: 0,
    });
    expect(calls).toContainEqual({
      command: "native_browser_cdp_grant",
      args: { id: "pane-1", keyHash: expectedHash },
    });
    expect(states.at(-1)?.agentControl).toMatchObject({ port: 9444, control: "agent" });
    emitCdp({ kind: "open", id: "pane-1", connectionId: 5 });
    expect(states.at(-1)?.agentControl).toMatchObject({ connectedClients: 1 });
    emitCdp({
      kind: "message",
      id: "pane-1",
      connectionId: 5,
      message: { id: 1, method: "Browser.getVersion", params: {} },
    });
    const version = await waitFor(() => writes.find((write) => write.message.id === 1)?.message);
    expect(version.result).toMatchObject({ product: expect.any(String) });
    await bridge.takeControl("pane-1");
    expect(states.at(-1)?.agentControl).toMatchObject({ control: "human_control" });
    await bridge.declineHelp("pane-1");
    await bridge.handBack("pane-1");
    expect(states.at(-1)?.agentControl).toMatchObject({ control: "agent" });
    expect(await bridge.snapshot("pane-1")).toBe("data:image/png;base64,AAAA");
    expect(calls).toContainEqual({
      command: "native_browser_snapshot",
      args: { id: "pane-1" },
    });
    await bridge.revoke("pane-1");
    expect(calls).toContainEqual({
      command: "native_browser_cdp_revoke",
      args: { id: "pane-1" },
    });
    expect(states.at(-1)?.agentControl).toBeUndefined();
    expect(await bridge.agentControls()).toEqual([]);
  });

  it("returns null when native snapshot is unavailable and rejects malformed grant keys", async () => {
    const { bridge, invokeNative, emitState } = fixture();
    emitState(paneState);
    await expect(bridge.grant("pane-1", "not-a-hash")).rejects.toThrow("SHA-256");
    expect(invokeNative).not.toHaveBeenCalledWith("native_browser_cdp_grant", expect.anything());
    invokeNative.mockResolvedValueOnce(undefined);
    expect(await bridge.snapshot("pane-1")).toBeNull();
    await expect(bridge.grant("missing-pane", "a".repeat(64))).rejects.toThrow("no browser pane");
  });
});
