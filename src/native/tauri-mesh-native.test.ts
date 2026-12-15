import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
let waiters: Array<(() => void) | undefined> = [];

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    for (const resolve of waiters.splice(0)) resolve?.();
    if (command === "native_mesh_forward_start") return { localUrl: "http://127.0.0.1:4100", localPort: 4100 };
    if (command === "native_mesh_http_get") {
      const url = String(args.url ?? "");
      if (url.includes("204")) return { status: 204, body: "" };
      if (url.includes("304")) return { status: 304, body: "" };
      return { status: 200, body: "ok" };
    }
    return undefined;
  }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
}));

import { listen } from "@tauri-apps/api/event";
import { MESH_GENERATION, nativeCreateSocket, nativeFetch, startNativeForward } from "./tauri-mesh-native";

async function callOf(command: string): Promise<{ command: string; args: Record<string, unknown> }> {
  for (;;) {
    const found = calls.find((call) => call.command === command);
    if (found) return found;
    await new Promise<void>((resolve) => waiters.push(resolve));
  }
}

beforeEach(() => {
  calls.length = 0;
  waiters = [];
});

describe("mesh native lifecycle generation", () => {
  it("uses a generation label that is stable for this page", () => {
    expect(MESH_GENERATION).toMatch(/^gen-[0-9a-z]+-[0-9a-z]+$/u);
  });

  it("sends the generation when a relay socket opens", async () => {
    nativeCreateSocket("wss://relay.example.com/socket");
    const opened = await callOf("native_mesh_ws_open");
    expect(opened.args).toMatchObject({
      url: "wss://relay.example.com/socket",
      generation: MESH_GENERATION,
    });
  });

  it("sends the generation when a port forward starts", async () => {
    const info = await startNativeForward("forward-1", 3000);
    expect(info).toEqual({ localUrl: "http://127.0.0.1:4100", localPort: 4100 });
    const started = await callOf("native_mesh_forward_start");
    expect(started.args).toEqual({
      forwardId: "forward-1",
      remotePort: 3000,
      generation: MESH_GENERATION,
    });
  });

  it("removes relay socket listeners registered with the same callback", async () => {
    const socket = nativeCreateSocket("wss://relay.example.com/socket");
    const opened = await callOf("native_mesh_ws_open");
    const socketId = String(opened.args.socketId);
    const listener = vi.fn();
    socket.addEventListener("error", listener);
    const handler = vi.mocked(listen).mock.calls[0]?.[1] as unknown as
      | ((event: { payload: unknown }) => void)
      | undefined;
    handler?.({ payload: { socketId, kind: "error", data: "one" } });
    socket.removeEventListener("error", listener);
    handler?.({ payload: { socketId, kind: "error", data: "two" } });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("builds responses for null-body HTTP statuses", async () => {
    const noContent = await nativeFetch("http://relay.example.com/204");
    expect(noContent.status).toBe(204);
    expect(noContent.body).toBeNull();
    const notModified = await nativeFetch("http://relay.example.com/304");
    expect(notModified.status).toBe(304);
    expect(notModified.body).toBeNull();
  });
});
