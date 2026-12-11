import { useId, useState } from "react";
import { ChevronDown, CircleAlert, Lock, Monitor, Plus, RefreshCw, Server, Smartphone, X } from "lucide-react";
import { t } from "../i18n";
import { AddDeviceFlow, type AddKind } from "./add-device-flow";
import { Collapse } from "./collapse";
import {
  connectionSummary,
  incomingNodes,
  machineNode,
  remoteStatusLabel,
  resolveTarget,
  uplinkStatusLabel,
} from "./device-connections-model";
import { DeviceDetail } from "./device-detail";
import { DevicesMap } from "./devices-map";
import { RELAY_REQUIRED, useMesh, type MeshConnections } from "./mesh-connections";
import { DeviceTrustList, RelayAddressField } from "./mesh-settings-panel";
import { relayLabel } from "./relay-label";
import { useNow, useRemoteAccess, type RemoteAccess } from "./remote-access";
import { ConnectionSwitch, RemoteAccessAlerts, RemoteAccessStatus, RemotePortField } from "./remote-access-panel";
import { SettingsSection } from "./settings-layout";

/**
 * Settings › 기기 연결: phones and other computers, and how each reaches this Mac.
 *
 * It replaces two pages that split one question in half (원격·폰 for Tailscale, 원격
 * 머신·메시 for the relay server) and spoke in protocol names. From the top: one line of
 * counts, the connection map with the pressed node's detail, how a connection works,
 * + 기기 추가, this Mac's two doors, and the signed device list folded under 고급.
 *
 * `DeviceConnectionsTab` owns the two bridges; `DeviceConnectionsView` renders from the
 * controllers they produce, so tests drive it with plain objects.
 */

export interface DeviceConnectionsTabProps {
  onOpenSession?: (sessionId: string) => void;
  onOpenFiles?: (machineId: string, machineName: string) => void;
}

export function DeviceConnectionsTab({ onOpenSession, onOpenFiles }: DeviceConnectionsTabProps) {
  const desktop = window.agentControlDesktop;
  const mesh = useMesh(desktop?.mesh);
  const remote = useRemoteAccess(desktop?.remote);
  return <DeviceConnectionsView mesh={mesh} remote={remote} onOpenSession={onOpenSession} onOpenFiles={onOpenFiles} />;
}

export interface DeviceConnectionsViewProps extends DeviceConnectionsTabProps {
  mesh: MeshConnections | null;
  remote: RemoteAccess | null;
}

export function DeviceConnectionsView({ mesh, remote, onOpenSession, onOpenFiles }: DeviceConnectionsViewProps) {
  const [selected, setSelected] = useState<string | null>(null);
  // null: the add-device flow is closed; a null kind: open on its first question.
  const [adding, setAdding] = useState<{ kind: AddKind | null } | null>(null);
  // A phone's 접속 중 and a relay device's 최근 접속 count the last two minutes; the page rereads the clock for them.
  const now = useNow(30_000);

  if (!mesh && !remote) {
    return (
      <div className="settings-stack">
        <p className="settings-empty">{t("기기 연결은 데스크톱 앱에서만 설정할 수 있습니다.")}</p>
      </div>
    );
  }

  const meshState = mesh?.state ?? null;
  const remoteState = remote?.state ?? null;
  const incoming = incomingNodes(remoteState, meshState?.hostUplink, now);
  const computers = (meshState?.machines ?? []).map(machineNode);
  const target = resolveTarget(selected, meshState, remoteState);
  const loading = (mesh !== null && !meshState) || (remote !== null && !remoteState);
  const busy = (mesh?.busy ?? null) !== null || (remote?.busy ?? null) !== null;

  const openAdd = (kind: AddKind | null): void => {
    setSelected(null);
    setAdding({ kind });
  };

  return (
    <div className="settings-stack device-connections">
      {mesh?.error && adding?.kind !== "computer" && (
        <p className="remote-alert" role="alert">
          <CircleAlert size={15} />
          <span>{mesh.error}</span>
        </p>
      )}
      {remote && adding?.kind !== "phone" && <RemoteAccessAlerts state={remoteState} error={remote.error} />}
      {mesh?.relayNotice && !meshState?.hostUplink.enabled && (
        <p className="remote-alert remote-alert--warning" role="status" data-relay-notice="legacy-default-off">
          <CircleAlert size={15} />
          <span>
            {t("예전 기본 중계 서버(공용)를 더 쓰지 않아 접속 허용을 껐습니다. 중계 서버 주소를 넣고 다시 켜 주세요.")}
          </span>
          <button type="button" className="icon-button remote-alert__close" aria-label={t("닫기")} onClick={mesh.closeRelayNotice}>
            <X size={13} aria-hidden="true" />
          </button>
        </p>
      )}

      <SettingsSection
        title={t("연결 지도")}
        description={loading && incoming.length === 0 && computers.length === 0 ? t("불러오는 중…") : connectionSummary(incoming, computers)}
        className="device-connections__map"
        plain
        actions={
          <>
            <button
              type="button"
              className="button-secondary"
              disabled={busy}
              onClick={() => {
                void mesh?.refresh();
                void remote?.actions.refresh();
              }}
            >
              <RefreshCw size={13} aria-hidden="true" /> {t("새로고침")}
            </button>
            <button type="button" className="button-primary" data-add-device="choose" onClick={() => openAdd(null)}>
              <Plus size={13} aria-hidden="true" /> {t("기기 추가")}
            </button>
          </>
        }
      >
        <DevicesMap
          deviceName={meshState?.deviceName ?? "Peacock"}
          incoming={incoming}
          computers={computers}
          selected={target ? selected : null}
          onSelect={(key) => {
            setAdding(null);
            setSelected((current) => (current === key ? null : key));
          }}
          onAdd={openAdd}
        />
        {adding ? (
          <AddDeviceFlow
            kind={adding.kind}
            onKind={(kind) => setAdding({ kind })}
            mesh={mesh}
            remote={remote}
            onClose={() => setAdding(null)}
            onConnected={(machineId) => {
              setAdding(null);
              if (machineId) setSelected(`machine:${machineId}`);
            }}
          />
        ) : target ? (
          <DeviceDetail
            key={selected}
            target={target}
            mesh={mesh}
            remote={remote}
            onOpenSession={onOpenSession}
            onOpenFiles={onOpenFiles}
            onClose={() => setSelected(null)}
          />
        ) : (
          <p className="device-connections__hint">{t("기기를 누르면 상태와 할 수 있는 일이 열립니다.")}</p>
        )}
      </SettingsSection>

      <HowItConnects />

      <ThisMacSettings mesh={mesh} remote={remote} />

      {mesh && (
        <details className="device-advanced">
          <summary>
            <ChevronDown size={14} className="device-advanced__chevron" aria-hidden="true" />
            <span>{t("고급 › 기기 신뢰 목록")}</span>
            <small>{t("서명 원장")}</small>
          </summary>
          <p className="device-advanced__intro">
            {t("이 Mac이 믿는 기기를 서명된 기록으로 관리하고, 다른 컴퓨터와 기록을 맞춥니다. 보통은 건드리지 않아도 됩니다.")}
          </p>
          <DeviceTrustList mesh={mesh} />
        </details>
      )}
    </div>
  );
}

const HOW_OPEN_KEY = "peacock.devices.howOpen";

function readHowOpen(): boolean {
  try {
    return window.localStorage.getItem(HOW_OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}

/**
 * 어떻게 연결되나요?: the relay path in three steps, then the direct one. Open until the
 * user folds it, and folded from then on (the choice is kept), since it is for the
 * first visit more than the tenth.
 */
export function HowItConnects() {
  const [open, setOpen] = useState(readHowOpen);
  const bodyId = useId();
  const toggle = (): void => {
    const next = !open;
    setOpen(next);
    try {
      window.localStorage.setItem(HOW_OPEN_KEY, next ? "1" : "0");
    } catch {
      // A disabled storage only forgets the choice.
    }
  };
  return (
    <section className="device-how" aria-label={t("어떻게 연결되나요?")}>
      <button type="button" className="device-how__toggle" aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
        <ChevronDown size={14} className="device-how__chevron" aria-hidden="true" />
        <strong>{t("어떻게 연결되나요?")}</strong>
      </button>
      <Collapse open={open}>
        <div className="device-how__body" id={bodyId}>
          <ol className="device-how__flow" aria-label={t("중계 서버를 거치는 연결")}>
            <li className="device-how__stage">
              <span className="device-how__icon">
                <Smartphone size={18} aria-hidden="true" />
              </span>
              <strong>{t("1. 기기")}</strong>
              <small>{t("처음 연결할 때 보안 확인 코드로 서로를 확인합니다")}</small>
            </li>
            <li className="device-how__edge device-how__edge--relay" aria-hidden="true">
              <Lock size={10} />
            </li>
            <li className="device-how__stage">
              <span className="device-how__icon device-how__icon--relay">
                <Server size={18} aria-hidden="true" />
                <Lock size={10} className="device-how__badge" aria-hidden="true" />
              </span>
              <strong>{t("2. 중계 서버")}</strong>
              <small>{t("암호화된 내용을 전달만 하고, 내용은 못 봅니다")}</small>
            </li>
            <li className="device-how__edge device-how__edge--relay" aria-hidden="true">
              <Lock size={10} />
            </li>
            <li className="device-how__stage">
              <span className="device-how__icon">
                <Monitor size={18} aria-hidden="true" />
              </span>
              <strong>{t("3. 이 Mac")}</strong>
              <small>{t("양쪽 기기만 내용을 풀어 봅니다")}</small>
            </li>
          </ol>
          <div className="device-how__direct" aria-label={t("Tailscale 직접 연결")} role="group">
            <span className="device-how__mini">
              <Smartphone size={14} aria-hidden="true" />
              <span className="device-how__edge device-how__edge--direct" aria-hidden="true" />
              <Monitor size={14} aria-hidden="true" />
            </span>
            <p>
              {t("휴대폰과 이 Mac이 같은 Tailscale(같은 계정 기기끼리 직접 잇는 앱) 계정이면, 중계 서버 없이 직접 연결됩니다.")}
            </p>
          </div>
        </div>
      </Collapse>
    </section>
  );
}

/** This Mac's two doors (the relay server and Tailscale), the relay's address, and the port behind 고급. */
function ThisMacSettings({ mesh, remote }: { mesh: MeshConnections | null; remote: RemoteAccess | null }) {
  const relayHeading = useId();
  const relayAddressHeading = useId();
  const remoteHeading = useId();
  const meshState = mesh?.state ?? null;
  const uplink = meshState?.hostUplink;
  const remoteState = remote?.state ?? null;
  const canTurnOn = mesh ? Boolean(mesh.relayDraft.trim() || mesh.relay) : false;

  return (
    <SettingsSection
      title={t("이 Mac 설정")}
      description={t("다른 기기가 이 Mac에 들어오는 두 가지 길입니다. 바꾸면 바로 적용됩니다.")}
      className="device-connections__this-mac"
    >
      {mesh && (
        <div className="settings-toggle-row">
          <span>
            <strong id={relayHeading}>{t("다른 기기가 이 Mac에 접속하도록 허용")}</strong>
            <small>{t("중계 서버를 거쳐 다른 컴퓨터와 브라우저가 접속합니다. 내용은 암호화돼 서버도 못 봅니다.")}</small>
            <small>{t`상태: ${uplinkStatusLabel(uplink)}`}</small>
            {!uplink?.enabled && !canTurnOn && meshState && (
              <small className="device-connections__warn">{t(RELAY_REQUIRED)}</small>
            )}
          </span>
          <ConnectionSwitch
            name="relay-host"
            checked={uplink?.enabled === true}
            loading={!meshState}
            disabled={mesh.busy !== null || (!uplink?.enabled && !canTurnOn)}
            labelledBy={relayHeading}
            onToggle={() => void mesh.setAllowed(!uplink?.enabled)}
          />
        </div>
      )}
      {mesh && (
        <div className="settings-toggle-row device-connections__relay">
          <span>
            <strong id={relayAddressHeading}>{t("중계 서버 주소")}</strong>
            <small>
              {mesh.relay
                ? t`지금: ${relayLabel(uplink?.relayUrl, meshState?.defaultRelayUrl)}`
                : t("아직 설정 안 됨. 중계 서버로 연결하려면 주소를 입력하세요.")}
            </small>
          </span>
          <RelayAddressField mesh={mesh} labelledBy={relayAddressHeading} />
        </div>
      )}
      {remote && (
        <div className="settings-toggle-row">
          <span>
            <strong id={remoteHeading}>{t("원격 접속 (Tailscale)")}</strong>
            <small>{t("Tailscale(같은 계정 기기끼리 직접 잇는 앱)로 휴대폰이 이 Mac에 바로 접속합니다.")}</small>
            <small>{t`상태: ${remoteStatusLabel(remoteState)}`}</small>
          </span>
          <ConnectionSwitch
            name="remote-access"
            checked={remoteState?.enabled ?? false}
            loading={!remoteState}
            disabled={remote.busy !== null}
            labelledBy={remoteHeading}
            onToggle={remote.actions.toggle}
          />
        </div>
      )}
      {remote && remoteState?.enabled && (
        <section className="device-connections__block">
          <RemoteAccessStatus state={remoteState} busy={remote.busy !== null} onRefresh={remote.actions.refresh} />
        </section>
      )}
      {remote && remoteState && (
        <details className="device-connections__more">
          <summary>
            <ChevronDown size={14} className="device-advanced__chevron" aria-hidden="true" />
            <span>{t("고급")}</span>
            <small>{t`loopback 포트 ${remoteState.port}`}</small>
          </summary>
          <RemotePortField
            state={remoteState}
            busy={remote.busy !== null}
            portDraft={remote.portDraft}
            onEdit={remote.actions.editPort}
            onApply={remote.actions.applyPort}
          />
        </details>
      )}
    </SettingsSection>
  );
}
