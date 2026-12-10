import { describe, expect, it, vi } from "vitest";
import { WATCH_IPC } from "../shared/watch-ipc.js";
import type { IpcSecurity } from "./ipc-security.js";
import { registerWatchIpcHandlers } from "./watch-ipc-handlers.js";
import type { WatchService } from "./watch-service.js";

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

function setup() {
  const service = {
    read: vi.fn(async () => ({ enabled: true, watches: [], findings: [] })),
    create: vi.fn(async () => ({})),
    remove: vi.fn(async () => undefined),
    resume: vi.fn(async () => ({})),
    setOptions: vi.fn(async () => ({})),
    unmute: vi.fn(async () => ({})),
    setEnabled: vi.fn(async (enabled: boolean) => enabled),
    setDelivery: vi.fn(async () => ({})),
    setDigestCadence: vi.fn(async (cadence: string) => cadence),
    markSeen: vi.fn(async () => undefined),
    feedback: vi.fn(async () => undefined),
    dismiss: vi.fn(async () => undefined),
  };
  let allowed = true;
  const security = {
    guarded:
      (handler: (...args: unknown[]) => unknown) =>
      (...args: unknown[]) => {
        if (!allowed) throw new Error("Unauthorized IPC sender");
        return handler(...args);
      },
  } as unknown as IpcSecurity;
  const unregister = registerWatchIpcHandlers(service as unknown as WatchService, security);
  const call = (channel: string, ...args: unknown[]) => handled.get(channel)!({}, ...args);
  return { service, call, unregister, deny: () => (allowed = false) };
}

describe("watch IPC", () => {
  it("checks every payload before the service sees it", async () => {
    const { service, call, unregister } = setup();
    await call(WATCH_IPC.create, { repo: "acme/widgets", number: 12, title: "x", url: "https://evil.example" });
    expect(service.create).toHaveBeenCalledWith({ repo: "acme/widgets", number: 12, title: "x" });
    expect(() => call(WATCH_IPC.create, { repo: "acme/widgets --json", number: 12 })).toThrow();
    expect(() => call(WATCH_IPC.remove, 3)).toThrow();
    expect(() => call(WATCH_IPC.setOptions, "w1", { ci: false, reviews: false })).toThrow();
    expect(() => call(WATCH_IPC.unmute, "w1", { kind: "everything" })).toThrow();
    expect(() => call(WATCH_IPC.setEnabled, "yes")).toThrow();
    expect(() => call(WATCH_IPC.markSeen, "f1")).toThrow();
    expect(() => call(WATCH_IPC.feedback, { findingId: "f1", verdict: "love" })).toThrow();
    expect(() => call(WATCH_IPC.setDelivery, "w1", "loud")).toThrow();
    expect(() => call(WATCH_IPC.setDigestCadence, "weekly")).toThrow();
    await call(WATCH_IPC.setDelivery, "w1", "digest");
    expect(service.setDelivery).toHaveBeenCalledWith("w1", "digest");
    await call(WATCH_IPC.setDigestCadence, "daily");
    expect(service.setDigestCadence).toHaveBeenCalledWith("daily");
    await call(WATCH_IPC.setEnabled, false);
    expect(service.setEnabled).toHaveBeenCalledWith(false);
    await call(WATCH_IPC.feedback, { findingId: "f1", verdict: "not-useful", reasons: ["mute-check"] });
    expect(service.feedback).toHaveBeenCalledWith({ findingId: "f1", verdict: "not-useful", reasons: ["mute-check"] });
    expect(service.remove).not.toHaveBeenCalled();
    unregister();
    expect([...handled.keys()]).toEqual([]);
  });

  it("refuses a sender the security gate refuses", () => {
    const { call, deny, unregister } = setup();
    deny();
    expect(() => call(WATCH_IPC.read)).toThrow("Unauthorized IPC sender");
    unregister();
  });
});
