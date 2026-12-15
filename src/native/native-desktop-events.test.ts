import { describe, expect, it, vi } from "vitest";
import type { SessionShortcut } from "../../shared/settings-ipc";
import {
  createSessionShortcutHub,
  nativeDirectoryCheck,
  parseDesktopEvent,
  startDesktopEvents,
} from "./native-desktop-events";

function harness(pending: unknown[] = []) {
  let emit: (payload: unknown) => void = () => undefined;
  const stop = vi.fn();
  const handlers = {
    sessionShortcut: vi.fn<(shortcut: SessionShortcut) => void>(),
    cycleEffort: vi.fn(),
    abortRun: vi.fn(),
  };
  const invokeNative = vi.fn(async (command: string) => (command === "native_desktop_ready" ? pending : undefined));
  const errors: unknown[] = [];
  const start = () =>
    startDesktopEvents({
      handlers,
      isDirectory: async (candidate) => candidate === "/work/project",
      listenNative: async (handler) => {
        emit = handler;
        return stop;
      },
      invokeNative: invokeNative as never,
      onError: (error) => errors.push(error),
    });
  return { handlers, invokeNative, stop, errors, start, emit: (payload: unknown) => emit(payload) };
}

const settle = async (): Promise<void> => {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
};

describe("parseDesktopEvent", () => {
  it("accepts the shapes the native side sends", () => {
    expect(parseDesktopEvent({ type: "deepLink", url: "peacock://new" })).toEqual({
      type: "deepLink",
      url: "peacock://new",
    });
    expect(
      parseDesktopEvent({ type: "sessionShortcut", shortcut: { type: "select", index: 2 } }),
    ).toEqual({ type: "sessionShortcut", shortcut: { type: "select", index: 2 } });
    expect(parseDesktopEvent({ type: "sessionShortcut", shortcut: { type: "new" } })).toEqual({
      type: "sessionShortcut",
      shortcut: { type: "new" },
    });
    expect(parseDesktopEvent({ type: "sessionShortcut", shortcut: { type: "open", sessionId: "s1" } })).toEqual({
      type: "sessionShortcut",
      shortcut: { type: "open", sessionId: "s1" },
    });
    expect(parseDesktopEvent({ type: "sessionShortcut", shortcut: { type: "inbox" } })).toEqual({
      type: "sessionShortcut",
      shortcut: { type: "inbox" },
    });
    expect(parseDesktopEvent({ type: "cycleEffort" })).toEqual({ type: "cycleEffort" });
    expect(parseDesktopEvent({ type: "abortRun" })).toEqual({ type: "abortRun" });
  });

  it("rejects malformed payloads", () => {
    for (const value of [
      null,
      "text",
      [],
      { type: "deepLink" },
      { type: "deepLink", url: "" },
      { type: "sessionShortcut" },
      { type: "sessionShortcut", shortcut: { type: "select", index: -1 } },
      { type: "sessionShortcut", shortcut: { type: "select", index: 1.5 } },
      { type: "sessionShortcut", shortcut: { type: "open", sessionId: "" } },
      { type: "sessionShortcut", shortcut: { type: "unknown" } },
      { type: "other" },
    ])
      expect(parseDesktopEvent(value)).toBeUndefined();
  });
});

describe("startDesktopEvents", () => {
  it("turns menu events into the renderer callbacks", async () => {
    const context = harness();
    await context.start();
    context.emit({ type: "sessionShortcut", shortcut: { type: "new" } });
    context.emit({ type: "cycleEffort" });
    context.emit({ type: "abortRun" });
    await settle();
    expect(context.handlers.sessionShortcut).toHaveBeenCalledWith({ type: "new" });
    expect(context.handlers.cycleEffort).toHaveBeenCalledTimes(1);
    expect(context.handlers.abortRun).toHaveBeenCalledTimes(1);
  });

  it("replays events that arrived before the renderer was ready, in order", async () => {
    const context = harness([
      { type: "deepLink", url: "peacock://session/abc" },
      { type: "sessionShortcut", shortcut: { type: "inbox" } },
    ]);
    await context.start();
    await settle();
    expect(context.invokeNative).toHaveBeenCalledWith("native_desktop_ready", {});
    expect(context.handlers.sessionShortcut.mock.calls).toEqual([
      [{ type: "open", sessionId: "abc" }],
      [{ type: "inbox" }],
    ]);
  });

  it("resolves deep links with the folder check and reports invalid links to the user", async () => {
    const context = harness();
    await context.start();
    context.emit({ type: "deepLink", url: "peacock://new?path=%2Fwork%2Fproject&prompt=hi" });
    context.emit({ type: "deepLink", url: "peacock://new?path=%2Fmissing" });
    context.emit({ type: "deepLink", url: "peacock://settings" });
    await settle();
    expect(context.handlers.sessionShortcut.mock.calls).toEqual([
      [{ type: "new", prefill: { workspace: "/work/project", prompt: "hi" } }],
      [{ type: "invalidLink", reason: { kind: "path", path: "/missing" } }],
    ]);
  });

  it("keeps delivering after a handler throws and reports the error", async () => {
    const context = harness();
    context.handlers.cycleEffort.mockImplementationOnce(() => {
      throw new Error("renderer gone");
    });
    await context.start();
    context.emit({ type: "cycleEffort" });
    context.emit({ type: "abortRun" });
    await settle();
    expect(context.errors).toHaveLength(1);
    expect(context.handlers.abortRun).toHaveBeenCalledTimes(1);
  });

  it("stops listening and fails when the ready handshake fails", async () => {
    const context = harness();
    context.invokeNative.mockRejectedValueOnce(new Error("ipc down"));
    await expect(context.start()).rejects.toThrow("ipc down");
    expect(context.stop).toHaveBeenCalledTimes(1);
  });
});

describe("createSessionShortcutHub", () => {
  it("buffers shortcuts until the renderer subscribes, like the Electron preload", () => {
    const hub = createSessionShortcutHub();
    hub.publish({ type: "new" });
    hub.publish({ type: "select", index: 1 });
    const first = vi.fn();
    const stop = hub.subscribe(first);
    expect(first.mock.calls).toEqual([[{ type: "new" }], [{ type: "select", index: 1 }]]);
    hub.publish({ type: "inbox" });
    expect(first).toHaveBeenLastCalledWith({ type: "inbox" });
    stop();
    hub.publish({ type: "browser" });
    const second = vi.fn();
    hub.subscribe(second);
    expect(second.mock.calls).toEqual([[{ type: "browser" }]]);
  });
});

describe("nativeDirectoryCheck", () => {
  it("accepts only existing absolute directories outside app archives", async () => {
    const invokeNative = vi.fn(async (_command: string, args?: Record<string, unknown>) => {
      const [path] = (args?.paths as string[]) ?? [];
      return [{ path, kind: path === "/work/file" ? "file" : "dir" }];
    });
    const check = nativeDirectoryCheck(invokeNative as never);
    expect(await check("/work/project")).toBe(true);
    expect(await check("/work/file")).toBe(false);
    expect(await check("relative")).toBe(false);
    expect(await check("/Applications/App.asar/inside")).toBe(false);
    expect(invokeNative).toHaveBeenCalledTimes(2);
  });
});
