import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
let waiters: Array<() => void> = [];

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    for (const resolve of waiters.splice(0)) resolve();
    if (command === "native_mesh_forward_start") return { localUrl: "http://127.0.0.1:4100", localPort: 4100 };
    return undefined;
  }),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => undefined),
}));

import { MESH_GENERATION, nativeCreateSocket, startNativeForward } from "./tauri-mesh-native";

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
});
