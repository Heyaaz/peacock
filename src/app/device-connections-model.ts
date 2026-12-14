import type {
  HostUplinkState,
  MeshPairedDeviceView,
  MeshState,
  RemoteMachineSummary,
} from "../../shared/mesh-ipc";
import {
  remotePermissionLabel,
  type RemoteAccessState,
  type RemoteDeviceSummary,
} from "../../shared/remote-protocol";
import { t } from "../i18n";
import { remoteReachable } from "./remote-access";


export type LinkTone = "connected" | "connecting" | "idle" | "error" | "off";
export type LinkPath = "direct" | "relay";
export type MapNodeKind = "phone" | "client" | "machine";

export interface MapNode {
  key: string;
  kind: MapNodeKind;
  id: string;
  name: string;
  path: LinkPath;
  tone: LinkTone;
  status: string;
}

export const RECENTLY_SEEN_MS = 2 * 60_000;

export function recentlySeen(lastSeenAt: string | undefined, now: number): boolean {
  if (!lastSeenAt) return false;
  const at = Date.parse(lastSeenAt);
  return Number.isFinite(at) && now - at < RECENTLY_SEEN_MS;
}

export function phoneNode(device: RemoteDeviceSummary, remote: RemoteAccessState | null, now: number): MapNode {
  const tone: LinkTone = !remote?.enabled
    ? "off"
    : !remoteReachable(remote)
      ? "error"
      : recentlySeen(device.lastSeenAt, now)
        ? "connected"
        : "idle";
  const state =
    tone === "off"
      ? t("원격 접속 꺼짐")
      : tone === "error"
        ? t("지금 접속할 수 없음")
        : tone === "connected"
          ? t("접속 중")
          : t("접속 가능");
  return {
    key: `phone:${device.id}`,
    kind: "phone",
    id: device.id,
    name: device.name,
    path: "direct",
    tone,
    status: `Tailscale · ${t(remotePermissionLabel(device.permission))} · ${state}`,
  };
}

export function clientNode(device: MeshPairedDeviceView, uplink: HostUplinkState | undefined, now: number): MapNode {
  const tone: LinkTone = !uplink?.enabled
    ? "off"
    : uplink.status === "error" || waitsForAddress(uplink)
      ? "error"
      : uplink.status !== "connected"
        ? "connecting"
        : (uplink.activeDeviceIds ?? []).includes(device.id)
          ? "connected"
          : "idle";
  const state =
    tone === "off"
      ? t("접속 허용 꺼짐")
      : tone === "error"
        ? waitsForAddress(uplink)
          ? t("중계 서버 주소 없음")
          : t("중계 서버 연결 오류")
        : tone === "connecting"
          ? t("중계 서버에 연결 중")
          : tone === "connected"
            ? t("접속 중")
            : recentlySeen(device.lastSeenAt, now)
              ? t("최근 접속")
              : t("접속 가능");
  return {
    key: `client:${device.id}`,
    kind: "client",
    id: device.id,
    name: device.name,
    path: "relay",
    tone,
    status: `${t("중계 서버")} · ${state}`,
  };
}

function waitsForAddress(uplink: HostUplinkState | undefined): boolean {
  return uplink?.enabled === true && uplink.status === "stopped" && !uplink.relayUrl.trim();
}

export function machineNode(machine: RemoteMachineSummary): MapNode {
  const tone: LinkTone =
    machine.status === "connected"
      ? "connected"
      : machine.status === "connecting"
        ? "connecting"
        : machine.status === "error"
          ? "error"
          : "idle";
  return {
    key: `machine:${machine.id}`,
    kind: "machine",
    id: machine.id,
    name: machine.name,
    path: "relay",
    tone,
    status: machineStatusLabel(machine),
  };
}

export function machineStatusLabel(machine: RemoteMachineSummary): string {
  switch (machine.status) {
    case "connected":
      return machine.terminalCount !== undefined
        ? t`연결됨 · 터미널 ${machine.terminalCount}개`
        : t("연결됨");
    case "connecting":
      return t("연결 중…");
    case "error":
      return t("연결 안 됨 · 다시 연결할 수 있음");
    default:
      return t("연결 안 됨");
  }
}

export function incomingNodes(
  remote: RemoteAccessState | null,
  uplink: HostUplinkState | undefined,
  now: number,
): MapNode[] {
  return [
    ...(remote?.devices ?? []).map((device) => phoneNode(device, remote, now)),
    ...(uplink?.pairedDevices ?? []).map((device) => clientNode(device, uplink, now)),
  ];
}

export function connectionSummary(incoming: readonly MapNode[], computers: readonly MapNode[]): string {
  if (incoming.length === 0 && computers.length === 0)
    return t("아직 연결된 기기가 없습니다. ‘+ 기기 추가’로 휴대폰이나 다른 컴퓨터를 연결하세요.");
  const live = computers.filter((node) => node.tone === "connected").length;
  return computers.length === 0
    ? t`이 Mac에 접속하는 기기 ${incoming.length}대 · 다른 컴퓨터 ${computers.length}대`
    : t`이 Mac에 접속하는 기기 ${incoming.length}대 · 다른 컴퓨터 ${computers.length}대 (연결됨 ${live}대)`;
}

export const NODE_HEIGHT = 46;
export const NODE_GAP = 10;
export const HUB_HEIGHT = 64;
export const CANVAS_PAD = 16;
export const COLUMNS = { leftEnd: 0.3, hubStart: 0.38, hubEnd: 0.62, rightStart: 0.7 } as const;

export function mapHeight(leftRows: number, rightRows: number): number {
  const rows = Math.max(leftRows, rightRows, 1);
  return Math.max(rows * NODE_HEIGHT + (rows - 1) * NODE_GAP, HUB_HEIGHT) + CANVAS_PAD * 2;
}

export function columnCenters(count: number, height: number): number[] {
  const stack = count * NODE_HEIGHT + Math.max(count - 1, 0) * NODE_GAP;
  const top = (height - stack) / 2;
  return Array.from({ length: count }, (_, index) => top + index * (NODE_HEIGHT + NODE_GAP) + NODE_HEIGHT / 2);
}

export function hubEntry(index: number, count: number, hubY: number): number {
  if (count <= 1) return hubY;
  const spread = Math.min(10, (HUB_HEIGHT - 24) / (count - 1));
  return hubY + (index - (count - 1) / 2) * spread;
}

const round = (value: number): number => Math.round(value * 10) / 10;

export function linkPath(x1: number, y1: number, x2: number, y2: number): string {
  const mid = round((x1 + x2) / 2);
  return `M ${round(x1)} ${round(y1)} C ${mid} ${round(y1)}, ${mid} ${round(y2)}, ${round(x2)} ${round(y2)}`;
}

interface Link {
  node: MapNode;
  d: string;
  midX: number;
  midY: number;
}

export function mapLinks(incoming: readonly MapNode[], computers: readonly MapNode[], width: number, height: number): Link[] {
  const hubY = height / 2;
  const leftY = columnCenters(incoming.length, height);
  const rightY = columnCenters(computers.length, height);
  const x = (fraction: number): number => fraction * width;
  const link = (node: MapNode, x1: number, y1: number, x2: number, y2: number): Link => ({
    node,
    d: linkPath(x1, y1, x2, y2),
    midX: (x1 + x2) / 2 / width,
    midY: round((y1 + y2) / 2),
  });
  return [
    ...incoming.map((node, index) =>
      link(node, x(COLUMNS.leftEnd), leftY[index] ?? hubY, x(COLUMNS.hubStart), hubEntry(index, incoming.length, hubY)),
    ),
    ...computers.map((node, index) =>
      link(node, x(COLUMNS.hubEnd), hubEntry(index, computers.length, hubY), x(COLUMNS.rightStart), rightY[index] ?? hubY),
    ),
  ];
}

export type DetailTarget =
  | { kind: "self" }
  | { kind: "machine"; machine: RemoteMachineSummary }
  | { kind: "phone"; device: RemoteDeviceSummary }
  | { kind: "client"; device: MeshPairedDeviceView };

export function resolveTarget(
  key: string | null,
  mesh: MeshState | null,
  remote: RemoteAccessState | null,
): DetailTarget | null {
  if (!key) return null;
  if (key === "self") return { kind: "self" };
  const [kind, ...rest] = key.split(":");
  const id = rest.join(":");
  if (kind === "machine") {
    const machine = mesh?.machines.find((entry) => entry.id === id);
    return machine ? { kind, machine } : null;
  }
  if (kind === "phone") {
    const device = remote?.devices.find((entry) => entry.id === id);
    return device ? { kind, device } : null;
  }
  if (kind === "client") {
    const device = mesh?.hostUplink.pairedDevices.find((entry) => entry.id === id);
    return device ? { kind, device } : null;
  }
  return null;
}

export function uplinkStatusLabel(uplink: HostUplinkState | undefined): string {
  if (!uplink?.enabled) return t("꺼짐");
  switch (uplink.status) {
    case "connected":
      return uplink.activeSessions > 0
        ? t`켜짐 · 지금 접속 ${uplink.activeSessions}개`
        : t("켜짐 · 접속을 기다리는 중");
    case "connecting":
      return t("중계 서버에 연결 중…");
    case "error":
      return t`오류: ${uplink.lastError ? t(uplink.lastError) : t("연결 실패")}`;
    default:
      return waitsForAddress(uplink) ? t("켜짐 · 중계 서버 주소가 없어 기다리는 중") : t("켜는 중…");
  }
}

export function remoteStatusLabel(remote: RemoteAccessState | null): string {
  if (!remote) return t("확인하는 중");
  if (!remote.enabled) return t("꺼짐");
  return remoteReachable(remote) ? t("켜짐 · 접속 가능") : t("켜짐 · 지금 접속할 수 없음");
}
