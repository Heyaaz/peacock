/**
 * @vitest-environment happy-dom
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HostUplinkState, MeshPairedDeviceView, RemoteMachineSummary } from "../../shared/mesh-ipc";
import type { RemoteAccessState, RemoteDeviceSummary } from "../../shared/remote-protocol";
import { setLanguageMode } from "../i18n";
import {
  clientNode,
  columnCenters,
  COLUMNS,
  connectionSummary,
  HUB_HEIGHT,
  hubEntry,
  incomingNodes,
  machineNode,
  mapHeight,
  mapLinks,
  NODE_GAP,
  NODE_HEIGHT,
  phoneNode,
  recentlySeen,
  uplinkStatusLabel,
  type MapNode,
} from "./device-connections-model";
import { DevicesMap } from "./devices-map";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => setLanguageMode("ko"));

const NOW = Date.parse("2026-12-11T03:00:00.000Z");
const secondsAgo = (seconds: number): string => new Date(NOW - seconds * 1000).toISOString();

function remote(overrides: Partial<RemoteAccessState> = {}): RemoteAccessState {
  return {
    enabled: true,
    running: true,
    port: 8791,
    tailscale: { installed: true, connected: true, serveEnabled: true },
    devices: [],
    pairing: null,
    ...overrides,
  };
}

function phone(overrides: Partial<RemoteDeviceSummary> = {}): RemoteDeviceSummary {
  return { id: "p1", name: "iPhone", permission: "view", createdAt: secondsAgo(86_400), ...overrides };
}

function uplink(overrides: Partial<HostUplinkState> = {}): HostUplinkState {
  return {
    enabled: true,
    status: "connected",
    hostId: "host-self",
    fingerprint: "AAAA BBBB",
    relayUrl: "wss://relay.example",
    activeSessions: 0,
    activeDeviceIds: [],
    pairedDevices: [],
    ...overrides,
  };
}

function client(overrides: Partial<MeshPairedDeviceView> = {}): MeshPairedDeviceView {
  return { id: "c1", name: "Browser", fingerprint: "CCCC DDDD", pairedAt: secondsAgo(86_400), ...overrides };
}

function machine(overrides: Partial<RemoteMachineSummary> = {}): RemoteMachineSummary {
  return {
    id: "m1",
    hostId: "host-m1",
    name: "Home PC",
    fingerprint: "EEEE FFFF",
    relayUrl: "wss://relay.example",
    status: "connected",
    addedAt: secondsAgo(86_400),
    ...overrides,
  };
}

describe("map nodes", () => {
  it("counts a device seen in the last two minutes as connected", () => {
    expect(recentlySeen(secondsAgo(30), NOW)).toBe(true);
    expect(recentlySeen(secondsAgo(180), NOW)).toBe(false);
    expect(recentlySeen(undefined, NOW)).toBe(false);
    expect(recentlySeen("not a date", NOW)).toBe(false);
  });

  it("draws a phone's line from this Mac's remote access", () => {
    expect(phoneNode(phone(), remote({ enabled: false }), NOW).tone).toBe("off");
    // Access is on, but nothing listens: the phone cannot get in, which is a problem.
    expect(phoneNode(phone(), remote({ running: false }), NOW).tone).toBe("error");
    expect(phoneNode(phone({ lastSeenAt: secondsAgo(10) }), remote(), NOW).tone).toBe("connected");
    const idle = phoneNode(phone({ lastSeenAt: secondsAgo(600) }), remote(), NOW);
    expect(idle.tone).toBe("idle");
    expect(idle.path).toBe("direct");
    expect(idle.status).toBe("Tailscale · 보기 전용 · 접속 가능");
    expect(idle.key).toBe("phone:p1");
  });

  it("draws a relay device's line from this Mac's place on the relay", () => {
    expect(clientNode(client(), uplink({ enabled: false }), NOW).tone).toBe("off");
    expect(clientNode(client(), uplink({ status: "connecting" }), NOW).tone).toBe("connecting");
    expect(clientNode(client(), uplink({ status: "error" }), NOW).tone).toBe("error");
    const idle = clientNode(client(), uplink(), NOW);
    expect(idle.tone).toBe("idle");
    expect(idle.path).toBe("relay");
    expect(idle.status).toBe("중계 서버 · 접속 가능");
  });

  it("does not call an uplink left on with no address on its way, and says what it waits for", () => {
    const waiting = uplink({ status: "stopped", relayUrl: "" });
    expect(uplinkStatusLabel(waiting)).toBe("켜짐 · 중계 서버 주소가 없어 기다리는 중");
    expect(clientNode(client(), waiting, NOW)).toMatchObject({ tone: "error", status: "중계 서버 · 중계 서버 주소 없음" });
    // With an address, a stopped uplink that is on is only between switching on and starting.
    expect(uplinkStatusLabel(uplink({ status: "stopped" }))).toBe("켜는 중…");
    expect(clientNode(client(), uplink({ status: "stopped" }), NOW).tone).toBe("connecting");
  });

  it("calls a relay device 접속 중 only while the host has a session open for it", () => {
    const open = clientNode(client(), uplink({ activeSessions: 1, activeDeviceIds: ["c1"] }), NOW);
    expect(open).toMatchObject({ tone: "connected", status: "중계 서버 · 접속 중" });
    // Its last-seen moved a moment ago, but no session is open: it was here, which is all that is known.
    const recent = clientNode(client({ lastSeenAt: secondsAgo(5) }), uplink(), NOW);
    expect(recent).toMatchObject({ tone: "idle", status: "중계 서버 · 최근 접속" });
    expect(clientNode(client({ lastSeenAt: secondsAgo(600) }), uplink(), NOW).status).toBe("중계 서버 · 접속 가능");
    // Another device's session says nothing about this one.
    expect(clientNode(client(), uplink({ activeSessions: 1, activeDeviceIds: ["c2"] }), NOW).tone).toBe("idle");
  });

  it("follows a computer's own connection state", () => {
    expect(machineNode(machine({ terminalCount: 2 }))).toMatchObject({
      tone: "connected",
      path: "relay",
      status: "연결됨 · 터미널 2개",
      key: "machine:m1",
    });
    expect(machineNode(machine({ status: "connecting" })).tone).toBe("connecting");
    expect(machineNode(machine({ status: "error" })).status).toBe("연결 안 됨 · 다시 연결할 수 있음");
    expect(machineNode(machine({ status: "disconnected" })).tone).toBe("idle");
  });

  it("puts phones over Tailscale before devices from the relay", () => {
    const nodes = incomingNodes(remote({ devices: [phone()] }), uplink({ pairedDevices: [client()] }), NOW);
    expect(nodes.map((node) => node.key)).toEqual(["phone:p1", "client:c1"]);
    expect(incomingNodes(null, undefined, NOW)).toEqual([]);
  });

  it("sums the page up in one line", () => {
    expect(connectionSummary([], [])).toContain("아직 연결된 기기가 없습니다");
    const incoming = [phoneNode(phone(), remote(), NOW)];
    expect(connectionSummary(incoming, [])).toBe("이 Mac에 접속하는 기기 1대 · 다른 컴퓨터 0대");
    expect(connectionSummary(incoming, [machineNode(machine()), machineNode(machine({ id: "m2", status: "error" }))])).toBe(
      "이 Mac에 접속하는 기기 1대 · 다른 컴퓨터 2대 (연결됨 1대)",
    );
    setLanguageMode("en");
    expect(connectionSummary(incoming, [])).toBe("1 devices reach this Mac · 0 other computers");
  });
});

describe("map geometry", () => {
  it("fits the taller column, and never shrinks below the hub", () => {
    expect(mapHeight(1, 1)).toBe(HUB_HEIGHT + 32);
    expect(mapHeight(3, 1)).toBe(3 * NODE_HEIGHT + 2 * NODE_GAP + 32);
  });

  it("stacks a column's nodes around the middle", () => {
    const height = mapHeight(3, 1);
    const centers = columnCenters(3, height);
    expect(centers[1]).toBe(height / 2);
    expect(centers[2]! - centers[1]!).toBe(NODE_HEIGHT + NODE_GAP);
    expect(columnCenters(1, 100)).toEqual([50]);
  });

  it("spreads the lines a little where they meet the hub", () => {
    expect(hubEntry(0, 1, 50)).toBe(50);
    expect(hubEntry(0, 3, 50)).toBeLessThan(50);
    expect(hubEntry(2, 3, 50)).toBeGreaterThan(50);
    expect(hubEntry(0, 3, 50) + hubEntry(2, 3, 50)).toBe(100);
  });

  it("runs left lines into this Mac and right lines out of it", () => {
    const incoming = [phoneNode(phone(), remote(), NOW)];
    const computers = [machineNode(machine())];
    const [left, right] = mapLinks(incoming, computers, 1000, 100);
    expect(left!.d.startsWith(`M ${COLUMNS.leftEnd * 1000} `)).toBe(true);
    expect(left!.d.endsWith(`${COLUMNS.hubStart * 1000} 50`)).toBe(true);
    expect(right!.d.startsWith(`M ${COLUMNS.hubEnd * 1000} 50`)).toBe(true);
    expect(right!.d.endsWith(`${COLUMNS.rightStart * 1000} 50`)).toBe(true);
    // The lock sits halfway along, as a fraction of the width.
    expect(right!.midX).toBeCloseTo((COLUMNS.hubEnd + COLUMNS.rightStart) / 2);
  });
});

describe("DevicesMap", () => {
  const render = (props: Partial<Parameters<typeof DevicesMap>[0]> = {}): string =>
    renderToStaticMarkup(
      createElement(DevicesMap, {
        deviceName: "Studio Mac",
        incoming: [],
        computers: [],
        selected: null,
        onSelect: () => undefined,
        onAdd: () => undefined,
        ...props,
      }),
    );

  it("offers to add a device in each empty column", () => {
    const markup = render();
    expect(markup.match(/아직 없음/gu)).toHaveLength(2);
    expect(markup).toContain('data-add-device="phone"');
    expect(markup).toContain('data-add-device="computer"');
    expect(markup).toContain("이 Mac");
    expect(markup).toContain("Studio Mac");
    // No connection, no line: the map's own SVG is empty (the legend still shows the strokes).
    expect(markup).toMatch(/<svg class="devices-map__lines"[^>]*><\/svg>/u);
  });

  it("draws a solid line for Tailscale and a locked dashed one for the relay, with dots only when connected", () => {
    const incoming: MapNode[] = [phoneNode(phone({ lastSeenAt: secondsAgo(5) }), remote(), NOW)];
    const computers: MapNode[] = [machineNode(machine()), machineNode(machine({ id: "m2", name: "Office", status: "disconnected" }))];
    const markup = render({ incoming, computers, selected: "machine:m1" });
    expect(markup).toContain("devices-link devices-link--direct devices-link--connected");
    expect(markup).toContain("devices-link devices-link--relay devices-link--connected");
    expect(markup).toContain("devices-link devices-link--relay devices-link--idle");
    // One flow per connected line: the phone and the first computer.
    expect(markup.match(/devices-link__flow/gu)).toHaveLength(2);
    // Locks only on the two relay lines.
    expect(markup.match(/class="devices-map__lock/gu)).toHaveLength(2);
    expect(markup).toContain('data-node="machine:m1"');
    expect(markup).toMatch(/aria-pressed="true"[^>]*data-node="machine:m1"/u);
    expect(markup).toContain("직접 연결 · Tailscale(같은 계정 기기끼리 직접 잇는 앱)");
    expect(markup).toContain("중계 서버 경유 (암호화)");
  });

  it("reports presses on nodes, on this Mac, and on an empty column's button", async () => {
    const onSelect = vi.fn();
    const onAdd = vi.fn();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          createElement(DevicesMap, {
            deviceName: "Studio Mac",
            incoming: [phoneNode(phone(), remote(), NOW)],
            computers: [],
            selected: null,
            onSelect,
            onAdd,
          }),
        ),
      );
      await act(async () => host.querySelector<HTMLButtonElement>('[data-node="phone:p1"]')!.click());
      await act(async () => host.querySelector<HTMLButtonElement>('[data-node="self"]')!.click());
      await act(async () => host.querySelector<HTMLButtonElement>('[data-add-device="computer"]')!.click());
      expect(onSelect.mock.calls).toEqual([["phone:p1"], ["self"]]);
      expect(onAdd).toHaveBeenCalledWith("computer");
    } finally {
      act(() => root.unmount());
      host.remove();
    }
  });
});
