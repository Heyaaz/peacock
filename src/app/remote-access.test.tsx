/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RemoteAccessState, RemoteDesktopBridge } from "../../shared/remote-protocol";
import { useRemoteAccess, type RemoteAccess } from "./remote-access";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  vi.useRealTimers();
});

function state(overrides: Partial<RemoteAccessState> = {}): RemoteAccessState {
  return {
    enabled: true,
    running: true,
    port: 8791,
    baseUrl: "https://mac.tailnet.ts.net/",
    tailscale: { installed: true, connected: true, serveEnabled: true },
    devices: [],
    pairing: null,
    ...overrides,
  };
}

/** Mounts the hook and hands back the latest value it returned. */
async function hook(bridge: Partial<RemoteDesktopBridge>): Promise<{ current: () => RemoteAccess; unmount: () => void }> {
  let latest: RemoteAccess | null = null;
  const report = (value: RemoteAccess | null): void => {
    latest = value;
  };
  function Probe({ onValue }: { onValue: (value: RemoteAccess | null) => void }) {
    const value = useRemoteAccess(bridge as RemoteDesktopBridge);
    useEffect(() => onValue(value));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe, { onValue: report })));
  return {
    current: () => latest!,
    unmount: () => act(() => root.unmount()),
  };
}

const tick = async (): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
};

describe("useRemoteAccess", () => {
  it("rereads the state while the page is open, so a phone that comes in shows on its own", async () => {
    vi.useFakeTimers();
    const phone = { id: "p1", name: "iPhone", permission: "view" as const, createdAt: "2026-12-01T00:00:00.000Z" };
    const getState = vi
      .fn<RemoteDesktopBridge["getState"]>()
      .mockResolvedValueOnce(state())
      .mockResolvedValue(state({ devices: [phone] }));
    const remote = await hook({ getState });
    try {
      expect(remote.current().state?.devices).toEqual([]);
      await tick();
      expect(getState).toHaveBeenCalledTimes(2);
      expect(remote.current().state?.devices).toEqual([phone]);
    } finally {
      remote.unmount();
    }
  });

  it("leaves the port being typed alone when it rereads", async () => {
    vi.useFakeTimers();
    const remote = await hook({ getState: vi.fn(async () => state()) });
    try {
      expect(remote.current().portDraft).toBe("8791");
      await act(async () => remote.current().actions.editPort("90"));
      await tick();
      expect(remote.current().portDraft).toBe("90");
    } finally {
      remote.unmount();
    }
  });

  it("keeps an action's error through the rereads, until the next action", async () => {
    vi.useFakeTimers();
    const getState = vi.fn(async () => state());
    const setEnabled = vi
      .fn<RemoteDesktopBridge["setEnabled"]>()
      .mockRejectedValueOnce(new Error("Tailscale을 찾지 못했습니다"))
      .mockResolvedValue(state({ enabled: false }));
    const remote = await hook({ getState, setEnabled });
    try {
      await act(async () => {
        remote.current().actions.toggle();
      });
      expect(remote.current().error).toBe("Tailscale을 찾지 못했습니다");
      await tick();
      expect(getState).toHaveBeenCalledTimes(2);
      expect(remote.current().error).toBe("Tailscale을 찾지 못했습니다");
      await act(async () => {
        remote.current().actions.toggle();
      });
      expect(remote.current().error).toBe("");
    } finally {
      remote.unmount();
    }
  });

  it("does not let a reread that started before an action put the old state back", async () => {
    vi.useFakeTimers();
    let answerReread: (value: RemoteAccessState) => void = () => undefined;
    const getState = vi
      .fn<RemoteDesktopBridge["getState"]>()
      .mockResolvedValueOnce(state())
      .mockImplementationOnce(() => new Promise((resolve) => (answerReread = resolve)))
      .mockResolvedValue(state({ enabled: false }));
    const setEnabled = vi.fn(async () => state({ enabled: false }));
    const remote = await hook({ getState, setEnabled });
    try {
      await tick();
      expect(getState).toHaveBeenCalledTimes(2);
      await act(async () => {
        remote.current().actions.toggle();
      });
      expect(remote.current().state?.enabled).toBe(false);
      await act(async () => answerReread(state({ enabled: true })));
      expect(remote.current().state?.enabled).toBe(false);
    } finally {
      remote.unmount();
    }
  });

  it("does not report a failed reread, and takes back a failed first read once one works", async () => {
    vi.useFakeTimers();
    const getState = vi
      .fn<RemoteDesktopBridge["getState"]>()
      .mockRejectedValueOnce(new Error("상태를 읽지 못했습니다"))
      .mockRejectedValueOnce(new Error("다른 오류"))
      .mockResolvedValue(state());
    const remote = await hook({ getState });
    try {
      expect(remote.current().error).toBe("상태를 읽지 못했습니다");
      await tick();
      expect(remote.current().error).toBe("상태를 읽지 못했습니다");
      await tick();
      expect(remote.current().error).toBe("");
      expect(remote.current().state?.enabled).toBe(true);
    } finally {
      remote.unmount();
    }
  });

  it("says whether the host did what it was asked", async () => {
    const revokeDevice = vi
      .fn<RemoteDesktopBridge["revokeDevice"]>()
      .mockRejectedValueOnce(new Error("기기를 찾지 못했습니다"))
      .mockResolvedValue(state());
    const remote = await hook({ getState: vi.fn(async () => state()), revokeDevice });
    try {
      let done = true;
      await act(async () => {
        done = await remote.current().actions.revokeDevice("p1");
      });
      expect(done).toBe(false);
      expect(remote.current().error).toBe("기기를 찾지 못했습니다");
      await act(async () => {
        done = await remote.current().actions.revokeDevice("p1");
      });
      expect(done).toBe(true);
      expect(remote.current().error).toBe("");
    } finally {
      remote.unmount();
    }
  });

  it("does not start a reread while the last one is still out", async () => {
    vi.useFakeTimers();
    let answer: (value: RemoteAccessState) => void = () => undefined;
    const getState = vi
      .fn<RemoteDesktopBridge["getState"]>()
      .mockResolvedValueOnce(state())
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)))
      .mockResolvedValue(state());
    const remote = await hook({ getState });
    try {
      await tick();
      expect(getState).toHaveBeenCalledTimes(2);
      await tick();
      await tick();
      expect(getState).toHaveBeenCalledTimes(2);
      await act(async () => answer(state()));
      await tick();
      expect(getState).toHaveBeenCalledTimes(3);
    } finally {
      remote.unmount();
    }
  });

  it("stops rereading once the page is gone", async () => {
    vi.useFakeTimers();
    const getState = vi.fn(async () => state());
    const remote = await hook({ getState });
    remote.unmount();
    await tick();
    expect(getState).toHaveBeenCalledTimes(1);
  });
});
