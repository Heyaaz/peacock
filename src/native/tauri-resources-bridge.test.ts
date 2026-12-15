import { describe, expect, it, vi } from "vitest";
import { createTauriResourcesBridge } from "./tauri-resources-bridge";

const snapshot = {
  takenAtMs: 1,
  memoryMetric: "rss",
  cpuSource: "ps",
  system: { totalBytes: null, pressure: null, availablePercent: null },
  app: { pid: 1, webkit: "unavailable", memoryBytes: 1, cpuPercent: 0, processCount: 1, top: [] },
  terminalHost: null,
  terminalError: "terminal host unavailable",
  sessions: [],
  others: [],
};

const prompt = { message: "이 세션을 끝낼까요?", detail: "진행 중인 작업이 멈춥니다." };

describe("createTauriResourcesBridge", () => {
  it("reads one snapshot from the native side and checks its shape", async () => {
    const invokeNative = vi.fn(async () => snapshot);
    const bridge = createTauriResourcesBridge({ invokeNative: invokeNative as never });
    await expect(bridge.snapshot()).resolves.toMatchObject({ terminalError: "terminal host unavailable" });
    expect(invokeNative).toHaveBeenCalledWith("native_resource_snapshot");
  });

  it("reports a malformed snapshot and a native failure instead of an empty list", async () => {
    const broken = createTauriResourcesBridge({ invokeNative: (async () => ({ ...snapshot, sessions: null })) as never });
    await expect(broken.snapshot()).rejects.toThrow("sessions");
    const failing = createTauriResourcesBridge({
      invokeNative: (async () => {
        throw "ps failed: operation not permitted";
      }) as never,
    });
    await expect(failing.snapshot()).rejects.toThrow("ps failed");
  });

  it("stops nothing when the person declines", async () => {
    const invokeNative = vi.fn(async () => undefined);
    const confirm = vi.fn(async () => false);
    const bridge = createTauriResourcesBridge({ invokeNative: invokeNative as never, confirm });
    await expect(bridge.stopSession({ kind: "omp", id: "n1" }, prompt)).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledWith(prompt.message, prompt.detail);
    expect(invokeNative).not.toHaveBeenCalled();
  });

  it("stops each kind of session through its existing stop command once confirmed", async () => {
    const invokeNative = vi.fn(async () => undefined);
    const bridge = createTauriResourcesBridge({ invokeNative: invokeNative as never, confirm: () => true });
    await expect(bridge.stopSession({ kind: "omp", id: "n1" }, prompt)).resolves.toBe(true);
    await bridge.stopSession({ kind: "terminal", id: "terminal-1" }, prompt);
    await bridge.stopSession({ kind: "acp", id: "acp-1-x-1" }, prompt);
    expect(invokeNative.mock.calls).toEqual([
      ["native_stop", { sessionId: "n1" }],
      ["terminal_kill", { id: "terminal-1" }],
      ["native_acp_stop", { id: "acp-1-x-1" }],
    ]);
  });

  it("passes on a failed stop", async () => {
    const bridge = createTauriResourcesBridge({
      invokeNative: (async () => {
        throw "unknown session: n1";
      }) as never,
      confirm: () => true,
    });
    await expect(bridge.stopSession({ kind: "omp", id: "n1" }, prompt)).rejects.toThrow("unknown session");
  });
});
