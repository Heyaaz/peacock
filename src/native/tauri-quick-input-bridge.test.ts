import { describe, expect, it, vi } from "vitest";
import { createTauriQuickInputBridge, refreshQuickInputProjects } from "./tauri-quick-input-bridge";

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

  it("handles a failing shown listener and a failed registration", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      let handler: (() => void) | undefined;
      const bridge = createTauriQuickInputBridge({
        listenNative: async (next) => {
          handler = next as () => void;
          return () => undefined;
        },
      });
      const unsubscribe = bridge.onShown(() => {
        throw new Error("listener failed");
      });
      await Promise.resolve();
      expect(() => handler?.()).not.toThrow();
      expect(error).toHaveBeenCalled();
      unsubscribe();
      const failing = createTauriQuickInputBridge({
        listenNative: async () => {
          throw new Error("listen failed");
        },
      });
      expect(() => failing.onShown(() => undefined)).not.toThrow();
      await Promise.resolve();
      await Promise.resolve();
      expect(error).toHaveBeenCalledWith(
        "Quick Input shown listener could not be registered",
        expect.objectContaining({ message: "listen failed" }),
      );
    } finally {
      error.mockRestore();
    }
  });
});

describe("refreshQuickInputProjects", () => {
  const worktree = (source: string) => ({
    sourceWorkspace: source,
    path: `${source}-wt`,
    branch: "b",
    managed: true as const,
  });

  it("sends projects most recently used first, with worktree sessions mapped to their source project", async () => {
    const calls: unknown[] = [];
    const projects = await refreshQuickInputProjects({
      listSessions: async () => [
        { workspace: "/old", updatedAtMs: 1 },
        { workspace: "/repo-wt", worktree: worktree("/repo"), updatedAtMs: 30 },
        { workspace: "/new", updatedAtMs: 20 },
        { workspace: "/repo", updatedAtMs: 10 },
      ],
      fallbackWorkspace: async () => "/fallback",
      invokeNative: (async (command: string, payload: unknown) => {
        calls.push([command, payload]);
        return null;
      }) as never,
    });
    expect(projects).toEqual(["/repo", "/new", "/old", "/fallback"]);
    expect(calls).toEqual([["native_quick_set_projects", { projects }]]);
  });

  it("falls back to the default workspace alone and skips blanks", async () => {
    const projects = await refreshQuickInputProjects({
      listSessions: async () => [{ workspace: "", updatedAtMs: 1 }],
      fallbackWorkspace: async () => "/fallback",
      invokeNative: (async () => null) as never,
    });
    expect(projects).toEqual(["/fallback"]);
  });

  it("reports a native failure instead of dropping the project list", async () => {
    await expect(
      refreshQuickInputProjects({
        listSessions: async () => [],
        fallbackWorkspace: async () => "/fallback",
        invokeNative: (async () => {
          throw new Error("quick window missing");
        }) as never,
      }),
    ).rejects.toThrow("quick window missing");
  });
});
