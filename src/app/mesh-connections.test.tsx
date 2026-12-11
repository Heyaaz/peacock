/**
 * @vitest-environment happy-dom
 */
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MeshDesktopBridge, MeshState } from "../../shared/mesh-ipc";
import { setLanguageMode } from "../i18n";
import { useMesh, type MeshConnections } from "./mesh-connections";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => {
  setLanguageMode("ko");
  vi.useRealTimers();
});

function state(relayUrl: string, defaultRelayUrl: string, enabled = false): MeshState {
  return {
    deviceName: "Studio Mac",
    defaultRelayUrl,
    machines: [],
    hostUplink: {
      enabled,
      status: "stopped",
      hostId: "host-self",
      fingerprint: "SELF",
      relayUrl,
      activeSessions: 0,
      activeDeviceIds: [],
      pairedDevices: [],
    },
  };
}

/** Mounts the hook and hands back the latest value it returned. */
async function hook(bridge: Partial<MeshDesktopBridge>): Promise<{ current: () => MeshConnections; unmount: () => void }> {
  let latest: MeshConnections | null = null;
  const report = (value: MeshConnections | null): void => {
    latest = value;
  };
  function Probe({ onValue }: { onValue: (value: MeshConnections | null) => void }) {
    const value = useMesh(bridge as MeshDesktopBridge);
    useEffect(() => onValue(value));
    return null;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(createElement(Probe, { onValue: report })));
  return {
    current: () => latest!,
    unmount: () => act(() => root.unmount()),
  };
}

describe("useMesh", () => {
  it("is absent without a bridge", async () => {
    const onValue = vi.fn();
    function Probe() {
      const value = useMesh(undefined);
      useEffect(() => onValue(value));
      return null;
    }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    expect(onValue).toHaveBeenLastCalledWith(null);
    act(() => root.unmount());
  });

  it("has no relay when the host has neither a saved nor a default one", async () => {
    const mesh = await hook({ getState: vi.fn(async () => state("", "")) });
    try {
      expect(mesh.current().relay).toBe("");
      expect(mesh.current().relayDraft).toBe("");
    } finally {
      mesh.unmount();
    }
  });

  it("puts a custom relay in the field but leaves the default as a blank", async () => {
    const custom = await hook({ getState: vi.fn(async () => state("wss://mine.example", "https://relay.example")) });
    const fallback = await hook({ getState: vi.fn(async () => state("wss://relay.example/", "https://relay.example")) });
    try {
      expect(custom.current().relayDraft).toBe("wss://mine.example");
      expect(custom.current().relay).toBe("wss://mine.example");
      expect(fallback.current().relayDraft).toBe("");
    } finally {
      custom.unmount();
      fallback.unmount();
    }
  });

  it("sends no relay address it does not have, and the typed one when there is", async () => {
    const setHostUplink = vi.fn(async () => state("wss://typed.example", "", true));
    const mesh = await hook({ getState: vi.fn(async () => state("", "")), setHostUplink });
    try {
      await act(async () => void (await mesh.current().setAllowed(true)));
      expect(setHostUplink).toHaveBeenLastCalledWith({ enabled: true, relayUrl: undefined });
      await act(async () => mesh.current().setRelayDraft("  wss://typed.example "));
      // Saving the address keeps the switch where the host last left it (on, here).
      await act(async () => void (await mesh.current().saveRelay()));
      expect(setHostUplink).toHaveBeenLastCalledWith({ enabled: true, relayUrl: "wss://typed.example" });
      // Switching off leaves the saved address alone, whatever is typed in the field.
      await act(async () => mesh.current().setRelayDraft("wss://half.typ"));
      await act(async () => void (await mesh.current().setAllowed(false)));
      expect(setHostUplink.mock.lastCall).toEqual([{ enabled: false }]);
    } finally {
      mesh.unmount();
    }
  });

  it("shows the host's refusal in the page's language", async () => {
    setLanguageMode("en");
    const setHostUplink = vi.fn(async () => {
      throw new Error("중계 서버 주소를 먼저 입력해 주세요.");
    });
    const mesh = await hook({ getState: vi.fn(async () => state("", "")), setHostUplink });
    try {
      let worked = true;
      await act(async () => {
        worked = await mesh.current().setAllowed(true);
      });
      expect(worked).toBe(false);
      expect(mesh.current().error).toBe("Enter a relay server address first.");
      expect(mesh.current().busy).toBeNull();
    } finally {
      mesh.unmount();
    }
  });

  it("rereads the state while the page is open, so a connecting line turns green on its own", async () => {
    vi.useFakeTimers();
    const getState = vi
      .fn<() => Promise<MeshState>>()
      .mockResolvedValueOnce(state("", ""))
      .mockResolvedValue({ ...state("", ""), deviceName: "Renamed" });
    const mesh = await hook({ getState });
    try {
      expect(getState).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(getState).toHaveBeenCalledTimes(2);
      expect(mesh.current().state?.deviceName).toBe("Renamed");
    } finally {
      mesh.unmount();
    }
  });

  it("says once why an update switched the uplink off, and tells the host it was said", async () => {
    vi.useFakeTimers();
    const dismissRelayNotice = vi.fn(async () => state("", ""));
    const getState = vi
      .fn<() => Promise<MeshState>>()
      .mockResolvedValueOnce({ ...state("", ""), relayNotice: "legacy-default-off" })
      .mockResolvedValue(state("", ""));
    const mesh = await hook({ getState, dismissRelayNotice });
    try {
      expect(mesh.current().relayNotice).toBe(true);
      expect(dismissRelayNotice).toHaveBeenCalledOnce();
      // The host no longer reports it, but this visit keeps showing it until it is closed.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(mesh.current().relayNotice).toBe(true);
      await act(async () => mesh.current().closeRelayNotice());
      expect(mesh.current().relayNotice).toBe(false);
      expect(dismissRelayNotice).toHaveBeenCalledOnce();
    } finally {
      mesh.unmount();
    }
  });

  it("keeps an action's error through the rereads, until the next action", async () => {
    vi.useFakeTimers();
    const getState = vi.fn(async () => state("", ""));
    const setHostUplink = vi
      .fn<MeshDesktopBridge["setHostUplink"]>()
      .mockRejectedValueOnce(new Error("중계 서버 주소를 먼저 입력해 주세요."))
      .mockResolvedValue(state("", "", true));
    const mesh = await hook({ getState, setHostUplink });
    try {
      await act(async () => void (await mesh.current().setAllowed(true)));
      expect(mesh.current().error).toBe("중계 서버 주소를 먼저 입력해 주세요.");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(getState).toHaveBeenCalledTimes(2);
      expect(mesh.current().error).toBe("중계 서버 주소를 먼저 입력해 주세요.");
      await act(async () => void (await mesh.current().setAllowed(true)));
      expect(mesh.current().error).toBe("");
    } finally {
      mesh.unmount();
    }
  });

  it("does not report a failed reread on the timer, and takes back a failed first read once one works", async () => {
    vi.useFakeTimers();
    const getState = vi
      .fn<() => Promise<MeshState>>()
      .mockRejectedValueOnce(new Error("호스트에 닿지 않습니다"))
      .mockRejectedValueOnce(new Error("다른 오류"))
      .mockResolvedValue(state("", ""));
    const mesh = await hook({ getState });
    try {
      expect(mesh.current().error).toBe("호스트에 닿지 않습니다");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(mesh.current().error).toBe("호스트에 닿지 않습니다");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(getState).toHaveBeenCalledTimes(3);
      expect(mesh.current().error).toBe("");
      expect(mesh.current().state?.deviceName).toBe("Studio Mac");
    } finally {
      mesh.unmount();
    }
  });
});
