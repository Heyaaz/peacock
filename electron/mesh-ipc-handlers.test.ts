import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MESH_IPC, type MeshState } from "../shared/mesh-ipc.js";
import type { IpcSecurity } from "./ipc-security.js";
import { registerMeshIpcHandlers, type MeshIpcDeps } from "./mesh-ipc-handlers.js";
import { PeacockHostUplink } from "./mesh/host-uplink.js";
import { MeshStore } from "./mesh/mesh-store.js";
import { RemoteMachineManager } from "./mesh/remote-machine-manager.js";

const handled = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>());

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handled.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      handled.delete(channel);
    },
  },
}));

/** The real wrapper only checks the sender; the test calls the handler directly. */
const security = {
  guarded: (handler: (...args: unknown[]) => unknown) => handler,
} as unknown as IpcSecurity;

function fixture() {
  handled.clear();
  const pairByLink = vi.fn(async () => ({}));
  const disconnect = vi.fn();
  const deps = {
    store: { deviceName: "this-mac" },
    machines: { listSummaries: () => [], pairByLink, disconnect },
    uplink: { state: () => ({ enabled: false }) },
    ledger: { summary: () => ({}) },
  } as unknown as MeshIpcDeps;
  registerMeshIpcHandlers(security, deps);
  return { pairByLink, disconnect };
}

// `IpcSecurity.guarded` calls the handler with the IPC event first. The mesh
// handlers are written payload-first, so the wrapper must drop that event;
// passing it through made every pairing call fail with "Missing link".
describe("mesh IPC payloads", () => {
  it("hands pairing the link instead of the IPC event", async () => {
    const { pairByLink } = fixture();
    await handled.get(MESH_IPC.pairByLink)!({ sender: { id: 1 } }, { link: "  doriface://pair#abc  " });
    expect(pairByLink).toHaveBeenCalledWith(
      expect.objectContaining({ link: "doriface://pair#abc", replace: false }),
    );
  });

  it("hands the machine commands a bare string payload", () => {
    const { disconnect } = fixture();
    handled.get(MESH_IPC.disconnectMachine)!({ sender: { id: 1 } }, "machine-1");
    expect(disconnect).toHaveBeenCalledWith("machine-1");
  });

  it("still answers the channels that take no payload", () => {
    fixture();
    expect(handled.get(MESH_IPC.getState)!({ sender: { id: 1 } })).toMatchObject({
      deviceName: "this-mac",
      machines: [],
    });
  });

  it("keeps reporting a payload that really is missing its link", async () => {
    fixture();
    await expect(handled.get(MESH_IPC.pairByLink)!({ sender: { id: 1 } }, {})).rejects.toThrow(
      "Missing link",
    );
  });
});


// #293: no shared default relay, so the window starts with an empty address and the handlers refuse the actions that
// need one until the user enters it.
describe("mesh IPC without a relay address", () => {
  const MESSAGE = "중계 서버 주소를 먼저 입력해 주세요.";
  const directories: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function realFixture(prepare?: (directory: string) => void) {
    handled.clear();
    const directory = mkdtempSync(path.join(tmpdir(), "peacock-mesh-ipc-"));
    directories.push(directory);
    prepare?.(directory);
    const store = new MeshStore(directory);
    const uplink = new PeacockHostUplink({
      store,
      openLocalHc: () => Promise.reject(new Error("no local herdr-core in this test")),
      log: () => {},
    });
    const deps = {
      store,
      uplink,
      machines: new RemoteMachineManager(store, { log: () => {} }),
      ledger: { summary: () => ({}) },
    } as unknown as MeshIpcDeps;
    registerMeshIpcHandlers(security, deps);
    const call = async (channel: string, payload?: unknown) => handled.get(channel)!({ sender: { id: 1 } }, payload);
    return { store, call };
  }

  it("reports no default relay", async () => {
    const { call } = realFixture();
    expect(((await call(MESH_IPC.getState)) as MeshState).defaultRelayUrl).toBe("");
  });

  it("rejects switching the host uplink on and issuing a pairing offer", async () => {
    const { call, store } = realFixture();
    await expect(call(MESH_IPC.setHostUplink, { enabled: true })).rejects.toThrow(MESSAGE);
    await expect(call(MESH_IPC.setHostUplink, { enabled: true, relayUrl: "  " })).rejects.toThrow(MESSAGE);
    await expect(call(MESH_IPC.issueHostPairing)).rejects.toThrow(MESSAGE);
    expect(store.hostUplinkConfig.enabled).toBe(false);
  });

  it("says once that an update switched the uplink off for the old shared relay", async () => {
    const { call } = realFixture((directory) => {
      // An older build's file: the uplink on with the old default, and no clearing done yet.
      new MeshStore(directory);
      const file = path.join(directory, "doriterm-mesh.json");
      const state = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
      delete state.legacyDefaultRelayCleared;
      state.hostUplink = { enabled: true, relayUrl: "https://relay-doriface.omo.dev" };
      writeFileSync(file, JSON.stringify(state));
    });
    const first = (await call(MESH_IPC.getState)) as MeshState;
    expect(first.relayNotice).toBe("legacy-default-off");
    expect(first.hostUplink).toMatchObject({ enabled: false, relayUrl: "" });
    expect(((await call(MESH_IPC.getState)) as MeshState).relayNotice).toBe("legacy-default-off");
    expect(((await call(MESH_IPC.dismissRelayNotice)) as MeshState).relayNotice).toBeUndefined();
    expect(((await call(MESH_IPC.getState)) as MeshState).relayNotice).toBeUndefined();
  });

  it("rejects looking a code up and pairing by it", async () => {
    const { call } = realFixture();
    await expect(call(MESH_IPC.lookupCode, { code: "XVH2-ABCD" })).rejects.toThrow(MESSAGE);
    await expect(call(MESH_IPC.pairByCode, { code: "XVH2-ABCD", fingerprint: "x" })).rejects.toThrow(MESSAGE);
  });
});
