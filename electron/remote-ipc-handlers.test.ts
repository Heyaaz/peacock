import { describe, expect, it, vi } from "vitest";
import { REMOTE_IPC } from "../shared/remote-ipc.js";
import type { IpcSecurity } from "./ipc-security.js";
import { registerRemoteIpcHandlers } from "./remote-ipc-handlers.js";
import type { RemoteAccessService } from "./remote/service.js";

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

describe("remote IPC reads", () => {
  it("answers the page's rereads from the recent state, and 상태 다시 확인 afresh", async () => {
    handled.clear();
    const state = vi.fn(async () => ({ read: "recent" }));
    const refresh = vi.fn(async () => ({ read: "fresh" }));
    registerRemoteIpcHandlers({ state, refresh } as unknown as RemoteAccessService, security);
    expect(await handled.get(REMOTE_IPC.getState)!({ sender: { id: 1 } })).toEqual({ read: "recent" });
    expect(state).toHaveBeenCalledWith();
    expect(refresh).not.toHaveBeenCalled();
    expect(await handled.get(REMOTE_IPC.refresh)!({ sender: { id: 1 } })).toEqual({ read: "fresh" });
    expect(refresh).toHaveBeenCalledOnce();
    expect(state).toHaveBeenCalledOnce();
  });
});
