import { describe, expect, it, vi } from "vitest";
import { createTauriQuickInputBridge } from "./tauri-quick-input-bridge";

describe("createTauriQuickInputBridge", () => {
  it("captures a screenshot and hands the capture to submit", async () => {
    const onSubmit = vi.fn(async () => undefined);
    const bridge = createTauriQuickInputBridge({
      projects: async () => ["/work/project"],
      onSubmit,
      invokeNative: (async (command: string) => {
        if (command === "native_quick_capture")
          return {
            outcome: "captured",
            file: "/data/capture.png",
            capture: { id: "capture-1", name: "capture-1.png", data: "aGVsbG8=" },
          };
        return null;
      }) as never,
      listenNative: async () => () => undefined,
    });
    expect(await bridge.state()).toEqual({ projects: ["/work/project"] });
    const captured = await bridge.capture();
    expect(captured).toMatchObject({ outcome: "captured", capture: { id: "capture-1" } });
    await bridge.submit({ prompt: "Fix this", captureIds: ["capture-1"], workspace: "/work/project" });
    expect(onSubmit).toHaveBeenCalledWith({
      prompt: "Fix this",
      workspace: "/work/project",
      images: [
        {
          file: "/data/capture.png",
          capture: { id: "capture-1", name: "capture-1.png", data: "aGVsbG8=" },
        },
      ],
    });
  });
});
