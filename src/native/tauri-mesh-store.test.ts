import { beforeEach, describe, expect, it, vi } from "vitest";

const { readMock, writeMock, infoMock } = vi.hoisted(() => ({
  readMock: vi.fn(),
  writeMock: vi.fn(),
  infoMock: vi.fn(),
}));
vi.mock("./native-bridge", () => ({ nativeStoreRead: readMock, nativeStoreWrite: writeMock }));
vi.mock("./tauri-mesh-native", () => ({
  nativeHostInfo: infoMock,
  fingerprintOf: () => "TEST FINGERPRINT",
}));
import { NativeMeshStore } from "./tauri-mesh-store";

beforeEach(() => {
  readMock.mockReset();
  writeMock.mockReset();
  infoMock.mockReset();
  infoMock.mockResolvedValue({ hostname: "test-host", platform: "macos" });
  writeMock.mockResolvedValue(undefined);
});

describe("NativeMeshStore", () => {
  it("creates and persists identity only when the store is missing", async () => {
    readMock.mockResolvedValue(null);
    const store = await NativeMeshStore.open(() => undefined);
    expect(store.listMachines()).toEqual([]);
    expect(writeMock).toHaveBeenCalledWith("doriterm-mesh.json", expect.any(String));
  });

  it.each([
    ["Peacock (MacBook)", "Themis (MacBook)"],
    ["Peacock", "Themis"],
    ["Peacock lab", "Peacock lab"],
  ])("renames only the device name it made up itself: %s", async (saved, shown) => {
    readMock.mockResolvedValue(null);
    await NativeMeshStore.open(() => undefined);
    const written = JSON.parse(writeMock.mock.calls[0]![1] as string) as Record<string, unknown>;
    writeMock.mockClear();
    readMock.mockResolvedValue(JSON.stringify({ ...written, deviceName: saved }));
    const store = await NativeMeshStore.open(() => undefined);
    expect(store.deviceName).toBe(shown);
    expect(writeMock).toHaveBeenCalledTimes(saved === shown ? 0 : 1);
  });

  it.each(["{broken", JSON.stringify({ version: 2 })])(
    "refuses malformed state without overwriting it",
    async (raw) => {
      readMock.mockResolvedValue(raw);
      await expect(NativeMeshStore.open(() => undefined)).rejects.toThrow();
      expect(writeMock).not.toHaveBeenCalled();
    },
  );

  it("propagates read failures without writing", async () => {
    readMock.mockRejectedValue(new Error("read failed"));
    await expect(NativeMeshStore.open(() => undefined)).rejects.toThrow("read failed");
    expect(writeMock).not.toHaveBeenCalled();
  });
});