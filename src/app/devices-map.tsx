import { useState } from "react";
import { FolderOpen, Laptop, Monitor, Smartphone, SquareTerminal, Unplug, Wifi } from "lucide-react";
import type {
  HostUplinkState,
  MeshPairedDeviceView,
  RemoteMachineSummary,
} from "../../shared/mesh-ipc";
import { relayLabel } from "./relay-label";

export interface DevicesMapProps {
  deviceName: string;
  machines: readonly RemoteMachineSummary[];
  uplink?: HostUplinkState;
  /** The shared default relay, shown to the user as a name rather than its address. */
  defaultRelayUrl?: string;
  busy: string | null;
  onOpenTerminal: (machineId: string) => void;
  onOpenFiles?: (machineId: string, machineName: string) => void;
  onConnect: (machineId: string) => void;
  onDisconnect: (machineId: string) => void;
  onRevokeDevice: (deviceId: string) => void;
}

type SelectedNode =
  | { kind: "self" }
  | { kind: "machine"; machine: RemoteMachineSummary }
  | { kind: "client"; client: MeshPairedDeviceView };

/**
 * Doriterm-inspired Devices visual topology map:
 * Paired clients (left) <--E2EE Relay--> This Device (center) <--E2EE Relay--> Remote Machines (right).
 */
export function DevicesMap({
  deviceName,
  machines,
  uplink,
  defaultRelayUrl,
  busy,
  onOpenTerminal,
  onOpenFiles,
  onConnect,
  onDisconnect,
  onRevokeDevice,
}: DevicesMapProps) {
  const [selected, setSelected] = useState<SelectedNode>({ kind: "self" });
  const clients = uplink?.pairedDevices ?? [];
  const reachable = machines.filter((m) => m.status === "connected").length;
  const totalTerminals = machines.reduce((acc, m) => acc + (m.terminalCount ?? 0), 0);

  return (
    <div className="devices-map">
      <div className="devices-map__summary">
        <span>
          <strong>{reachable}</strong> / {machines.length} 원격 머신 연결됨
        </span>
        <span>
          <strong>{totalTerminals}</strong> 원격 터미널
        </span>
        <span>
          <strong>{clients.length}</strong> 페어링된 클라이언트
        </span>
        <span className="devices-map__relay-tag">
          Encrypted Relay · {uplink?.status === "connected" ? "Uplink 활성" : "클라이언트 대기"}
        </span>
      </div>

      <div className="devices-map__canvas" role="group" aria-label="기기 토폴로지 맵">
        {/* Left column: paired phones / browsers */}
        <div className="devices-map__col">
          <span className="devices-map__col-label">페어링된 기기 (폰·브라우저)</span>
          {clients.length === 0 ? (
            <div className="devices-map__empty-node">페어링된 기기 없음</div>
          ) : (
            clients.map((client) => {
              const active = selected.kind === "client" && selected.client.id === client.id;
              return (
                <button
                  type="button"
                  key={client.id}
                  className={`devices-map__node devices-map__node--client ${active ? "is-selected" : ""}`}
                  onClick={() => setSelected({ kind: "client", client })}
                >
                  <Smartphone size={15} aria-hidden="true" />
                  <span>
                    <strong>{client.name}</strong>
                    <small>E2EE 페어링됨</small>
                  </span>
                </button>
              );
            })
          )}
        </div>

        {/* Center hub: This Mac */}
        <div className="devices-map__hub">
          <div className="devices-map__connector devices-map__connector--left" aria-hidden="true" />
          <button
            type="button"
            className={`devices-map__node devices-map__node--self ${selected.kind === "self" ? "is-selected" : ""}`}
            onClick={() => setSelected({ kind: "self" })}
          >
            <Monitor size={18} aria-hidden="true" />
            <span>
              <strong>{deviceName}</strong>
              <small>
                {uplink?.status === "connected"
                  ? `이 Mac · 호스트 활성 (${uplink.activeSessions})`
                  : "이 Mac · 컨트롤러"}
              </small>
            </span>
          </button>
          <div className="devices-map__connector devices-map__connector--right" aria-hidden="true" />
        </div>

        {/* Right column: remote host machines (Windows / Mac / Linux) */}
        <div className="devices-map__col">
          <span className="devices-map__col-label">원격 머신 (Windows · Mac · 서버)</span>
          {machines.length === 0 ? (
            <div className="devices-map__empty-node">연결된 원격 머신 없음</div>
          ) : (
            machines.map((machine) => {
              const active = selected.kind === "machine" && selected.machine.id === machine.id;
              return (
                <button
                  type="button"
                  key={machine.id}
                  className={`devices-map__node devices-map__node--${machine.status} ${active ? "is-selected" : ""}`}
                  onClick={() => setSelected({ kind: "machine", machine })}
                >
                  <Laptop size={15} aria-hidden="true" />
                  <span>
                    <strong>{machine.name}</strong>
                    <small>
                      {machine.status === "connected"
                        ? `연결됨${machine.terminalCount !== undefined ? ` · 터미널 ${machine.terminalCount}` : ""}`
                        : machine.status === "connecting"
                          ? "연결 중…"
                          : machine.status === "error"
                            ? "연결 불가 · 재연결 가능"
                            : "대기 중"}
                    </small>
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* Selected node quick-action card */}
      <div className="devices-map__inspector">
        {selected.kind === "self" && (
          <div className="devices-map__inspector-row">
            <div>
              <strong>{deviceName} (현재 기기)</strong>
              <small>
                Host ID: <code>{uplink?.hostId ?? "-"}</code> · Relay: {relayLabel(uplink?.relayUrl, defaultRelayUrl)}
              </small>
            </div>
          </div>
        )}
        {selected.kind === "machine" && (
          <div className="devices-map__inspector-row">
            <div>
              <strong>{selected.machine.name}</strong>
              <small>
                Host ID: <code>{selected.machine.hostId}</code> · Encrypted Relay (E2EE)
                {selected.machine.lastError ? ` · ${selected.machine.lastError}` : ""}
              </small>
            </div>
            <div className="mesh-machine-card__actions">
              <button
                type="button"
                className="button-primary"
                disabled={busy !== null}
                onClick={() => onOpenTerminal(selected.machine.id)}
              >
                <SquareTerminal size={13} aria-hidden="true" /> 새 터미널
              </button>
              {onOpenFiles && (
                <button
                  type="button"
                  className="button-secondary"
                  disabled={busy !== null}
                  onClick={() => onOpenFiles(selected.machine.id, selected.machine.name)}
                >
                  <FolderOpen size={13} aria-hidden="true" /> 파일
                </button>
              )}
              {selected.machine.status === "connected" ? (
                <button
                  type="button"
                  className="button-secondary"
                  disabled={busy !== null}
                  onClick={() => onDisconnect(selected.machine.id)}
                >
                  <Unplug size={13} aria-hidden="true" /> 끊기
                </button>
              ) : (
                <button
                  type="button"
                  className="button-secondary"
                  disabled={busy !== null}
                  onClick={() => onConnect(selected.machine.id)}
                >
                  <Wifi size={13} aria-hidden="true" /> Reconnect
                </button>
              )}
            </div>
          </div>
        )}
        {selected.kind === "client" && (
          <div className="devices-map__inspector-row">
            <div>
              <strong>{selected.client.name}</strong>
              <small>
                Fingerprint: <code>{selected.client.fingerprint.slice(0, 19)}…</code>
              </small>
            </div>
            <button
              type="button"
              className="button-secondary"
              disabled={busy !== null}
              onClick={() => {
                onRevokeDevice(selected.client.id);
                setSelected({ kind: "self" });
              }}
            >
              접근 해제
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
