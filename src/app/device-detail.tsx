import { useId, useState, type ReactNode } from "react";
import {
  Check,
  CircleAlert,
  Copy,
  FolderOpen,
  Laptop,
  Monitor,
  MonitorSmartphone,
  Smartphone,
  SquareTerminal,
  Trash2,
  Unplug,
  Wifi,
  X,
} from "lucide-react";
import type { MeshPairedDeviceView, RemoteMachineSummary, RemoteTerminalSummary } from "../../shared/mesh-ipc";
import type { RemoteDeviceSummary, RemotePermission } from "../../shared/remote-protocol";
import { locale, t } from "../i18n";
import {
  machineNode,
  machineStatusLabel,
  remoteStatusLabel,
  uplinkStatusLabel,
  type DetailTarget,
  type LinkTone,
} from "./device-connections-model";
import type { MeshConnections } from "./mesh-connections";
import { Dropdown } from "./primitives";
import { relayLabel } from "./relay-label";
import { remoteAddress, useCopyFeedback, type RemoteAccess } from "./remote-access";
import { ConnectionSwitch } from "./remote-access-panel";

/**
 * What opens under the connection map when a node is pressed: the node's state, when it
 * was last connected, its security code (to compare with the other screen), and what can
 * be done with it. Internal identifiers (Host ID, the relay address, herdr-core's
 * version) wait behind 자세히.
 */

function when(value: string | undefined): string {
  if (!value) return t("아직 없음");
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString(locale());
}

export interface DeviceDetailProps {
  target: DetailTarget;
  mesh: MeshConnections | null;
  remote: RemoteAccess | null;
  onOpenSession?: (sessionId: string) => void;
  onOpenFiles?: (machineId: string, machineName: string) => void;
  onClose: () => void;
}

export function DeviceDetail({ target, mesh, remote, onOpenSession, onOpenFiles, onClose }: DeviceDetailProps) {
  return (
    <section className="device-detail" aria-label={t("선택한 기기")} data-detail={target.kind}>
      <button type="button" className="device-detail__close icon-button" aria-label={t("닫기")} onClick={onClose}>
        <X size={14} />
      </button>
      {target.kind === "self" && <SelfDetail mesh={mesh} remote={remote} />}
      {target.kind === "machine" && mesh && (
        <MachineDetail
          machine={target.machine}
          mesh={mesh}
          remote={remote}
          onOpenSession={onOpenSession}
          onOpenFiles={onOpenFiles}
        />
      )}
      {target.kind === "phone" && remote && <PhoneDetail device={target.device} remote={remote} onRevoked={onClose} />}
      {target.kind === "client" && mesh && <ClientDetail device={target.device} mesh={mesh} onRevoked={onClose} />}
    </section>
  );
}

function DetailHead({ icon, name, tone, status }: { icon: ReactNode; name: string; tone?: LinkTone; status?: string }) {
  return (
    <header className="device-detail__head">
      {icon}
      <strong>{name}</strong>
      {status && (
        <span className="device-detail__status">
          {tone && <i className={`devices-dot devices-dot--${tone}`} aria-hidden="true" />}
          {status}
        </span>
      )}
    </header>
  );
}

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="device-detail__row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** One on/off row of the detail (a terminal switch), its label naming the switch for a screen reader. */
function SwitchRow({
  label,
  checked,
  disabled,
  name,
  onToggle,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  name: string;
  onToggle: () => void;
}) {
  const id = useId();
  return (
    <div className="device-detail__row">
      <dt id={id}>{label}</dt>
      <dd>
        <ConnectionSwitch checked={checked} disabled={disabled} labelledBy={id} name={name} onToggle={onToggle} />
      </dd>
    </div>
  );
}

/** A security code in full, with a copy button: the thing to compare with the other screen. */
function SecurityCode({ value }: { value: string }) {
  const { copied, copyError, copy } = useCopyFeedback();
  if (!value) return <span className="device-detail__muted">{t("아직 없음")}</span>;
  return (
    <span className="device-detail__code">
      <code>{value}</code>
      <button
        type="button"
        className={`remote-icon-button${copied === "fingerprint" ? " is-done" : ""}`}
        title={t("보안 확인 코드 복사")}
        aria-label={t("보안 확인 코드 복사")}
        onClick={() => void copy("fingerprint", value)}
      >
        {copied === "fingerprint" ? <Check size={13} /> : <Copy size={13} />}
      </button>
      {copyError && <small className="device-detail__error">{copyError}</small>}
    </span>
  );
}

/** 자세히: the identifiers someone debugging a connection asks for, and nobody else needs. */
function MoreDetails({ rows }: { rows: Array<[string, ReactNode]> }) {
  const shown = rows.filter(([, value]) => value !== undefined && value !== null && value !== "");
  if (shown.length === 0) return null;
  return (
    <details className="device-detail__more">
      <summary>{t("자세히")}</summary>
      <dl>
        {shown.map(([label, value]) => (
          <DetailRow key={label} label={label}>
            {value}
          </DetailRow>
        ))}
      </dl>
    </details>
  );
}

function SelfDetail({ mesh, remote }: { mesh: MeshConnections | null; remote: RemoteAccess | null }) {
  const state = mesh?.state ?? null;
  const uplink = state?.hostUplink;
  return (
    <>
      <DetailHead icon={<Monitor size={16} aria-hidden="true" />} name={t("이 Mac")} status={state?.deviceName} />
      <dl className="device-detail__rows">
        {mesh && <DetailRow label={t("다른 기기의 접속 (중계 서버)")}>{uplinkStatusLabel(uplink)}</DetailRow>}
        {remote && <DetailRow label={t("원격 접속 (Tailscale)")}>{remoteStatusLabel(remote.state)}</DetailRow>}
        {uplink && (
          <DetailRow label={t("보안 확인 코드")}>
            <SecurityCode value={uplink.fingerprint} />
          </DetailRow>
        )}
      </dl>
      {uplink && (
        <p className="device-detail__hint">
          {t("다른 기기가 이 Mac에 연결할 때, 그 기기 화면의 보안 확인 코드가 이것과 같은지 확인하세요.")}
        </p>
      )}
      <MoreDetails
        rows={[
          ["Host ID", uplink?.hostId ? <code key="host">{uplink.hostId}</code> : undefined],
          [t("중계 서버"), state ? relayLabel(uplink?.relayUrl, state.defaultRelayUrl) : undefined],
          [t("접속 주소 (Tailscale)"), remoteAddress(remote?.state ?? null) || undefined],
        ]}
      />
    </>
  );
}

function MachineDetail({
  machine,
  mesh,
  remote,
  onOpenSession,
  onOpenFiles,
}: {
  machine: RemoteMachineSummary;
  mesh: MeshConnections;
  remote: RemoteAccess | null;
  onOpenSession?: (sessionId: string) => void;
  onOpenFiles?: (machineId: string, machineName: string) => void;
}) {
  const { bridge, run, busy, state } = mesh;
  const pending = busy !== null;
  const [terminals, setTerminals] = useState<RemoteTerminalSummary[] | null>(null);
  const node = machineNode(machine);
  // The host's switch for this computer's shells on phones; only where the host has terminal switches.
  const setTerminalMachine = remote?.state ? remote.actions.setTerminalMachine : undefined;
  const terminalAllowed = (remote?.state?.terminalMachines ?? []).includes(machine.id);

  const openTerminal = (terminal?: RemoteTerminalSummary): void =>
    void run(`open:${machine.id}`, async () => {
      const created = await bridge.openRemoteTerminal({
        machineId: machine.id,
        ...(terminal
          ? { terminalAddress: terminal.address, title: `${machine.name} · ${terminal.title}`, cwd: terminal.cwd }
          : {}),
      });
      onOpenSession?.(created.sessionId);
    });

  const toggleTerminals = (): void => {
    if (terminals) {
      setTerminals(null);
      return;
    }
    void run(`terms:${machine.id}`, async () => {
      setTerminals(await bridge.listTerminals(machine.id));
      return bridge.getState();
    });
  };

  return (
    <>
      <DetailHead
        icon={<Laptop size={16} aria-hidden="true" />}
        name={machine.name}
        tone={node.tone}
        status={machineStatusLabel(machine)}
      />
      <dl className="device-detail__rows">
        <DetailRow label={t("연결 방식")}>{t("중계 서버 경유 (암호화)")}</DetailRow>
        <DetailRow label={t("마지막 연결")}>{when(machine.lastConnectedAt)}</DetailRow>
        <DetailRow label={t("보안 확인 코드")}>
          <SecurityCode value={machine.fingerprint} />
        </DetailRow>
        {setTerminalMachine && (
          <SwitchRow
            label={t("휴대폰에서 이 컴퓨터 터미널 허용")}
            checked={terminalAllowed}
            disabled={remote?.busy != null}
            name="machine-terminal"
            onToggle={() => void setTerminalMachine(machine.id, !terminalAllowed)}
          />
        )}
      </dl>
      {setTerminalMachine && (
        <p className="device-detail__hint">
          {terminalAllowed
            ? t("터미널 권한을 켠 휴대폰이 이 컴퓨터에서 데스크톱으로 연 터미널을 보고 입력할 수 있습니다.")
            : t("켜면 터미널 권한을 켠 휴대폰이 이 컴퓨터의 터미널을 보고 입력할 수 있습니다. 이 Mac 자신의 터미널은 열리지 않습니다.")}
        </p>
      )}
      {machine.lastError && (
        <p className="remote-alert" role="alert">
          <CircleAlert size={14} />
          <span>{t(machine.lastError)}</span>
        </p>
      )}
      <div className="device-detail__actions">
        <button type="button" className="button-primary" disabled={pending} onClick={() => openTerminal()}>
          <SquareTerminal size={13} aria-hidden="true" /> {t("터미널 열기")}
        </button>
        <button type="button" className="button-secondary" disabled={pending} aria-expanded={terminals !== null} onClick={toggleTerminals}>
          {machine.terminalCount !== undefined
            ? t`실행 중인 터미널 (${machine.terminalCount})`
            : t("실행 중인 터미널")}
        </button>
        {onOpenFiles && (
          <button type="button" className="button-secondary" disabled={pending} onClick={() => onOpenFiles(machine.id, machine.name)}>
            <FolderOpen size={13} aria-hidden="true" /> {t("파일 보기")}
          </button>
        )}
        {machine.status === "connected" ? (
          <button
            type="button"
            className="button-secondary"
            disabled={pending}
            onClick={() => void run(`disc:${machine.id}`, () => bridge.disconnectMachine(machine.id))}
          >
            <Unplug size={13} aria-hidden="true" /> {t("연결 끊기")}
          </button>
        ) : (
          <button
            type="button"
            className="button-secondary"
            disabled={pending}
            onClick={() => void run(`conn:${machine.id}`, () => bridge.connectMachine(machine.id))}
          >
            <Wifi size={13} aria-hidden="true" /> {busy === `conn:${machine.id}` ? t("연결 중…") : t("연결")}
          </button>
        )}
        <button
          type="button"
          className="button-secondary device-detail__danger"
          disabled={pending}
          onClick={() => void run(`rm:${machine.id}`, () => bridge.removeMachine(machine.id))}
        >
          <Trash2 size={13} aria-hidden="true" /> {t("삭제")}
        </button>
      </div>
      {terminals && (
        <div className="device-detail__terminals">
          {terminals.length === 0 ? (
            <p className="device-detail__hint">
              {t("실행 중인 터미널이 없습니다. ‘터미널 열기’로 바로 시작할 수 있습니다.")}
            </p>
          ) : (
            terminals.map((terminal) => (
              <div className="device-detail__terminal" key={terminal.address}>
                <span>
                  <strong>{terminal.title}</strong>
                  <small>{`${terminal.cwd} · ${terminal.state}`}</small>
                </span>
                <button type="button" className="button-secondary" disabled={pending} onClick={() => openTerminal(terminal)}>
                  {t("이어서 열기")}
                </button>
              </div>
            ))
          )}
        </div>
      )}
      <MoreDetails
        rows={[
          ["Host ID", <code key="host">{machine.hostId}</code>],
          [t("중계 서버"), relayLabel(machine.relayUrl, state?.defaultRelayUrl)],
          [
            "herdr-core",
            machine.coreVersion ? `${machine.coreName ?? "herdr-core"} ${machine.coreVersion}` : undefined,
          ],
          [t("추가한 날"), when(machine.addedAt)],
        ]}
      />
    </>
  );
}

function PhoneDetail({
  device,
  remote,
  onRevoked,
}: {
  device: RemoteDeviceSummary;
  remote: RemoteAccess;
  onRevoked: () => void;
}) {
  const pending = remote.busy !== null;
  return (
    <>
      <DetailHead icon={<Smartphone size={16} aria-hidden="true" />} name={device.name} />
      <dl className="device-detail__rows">
        <DetailRow label={t("연결 방식")}>{t("Tailscale로 직접 연결")}</DetailRow>
        <DetailRow label={t("권한")}>
          <Dropdown<RemotePermission>
            value={device.permission}
            ariaLabel={t`${device.name} 권한`}
            options={[
              { value: "view", label: t("보기 전용") },
              { value: "control", label: t("조작 가능") },
            ]}
            onChange={(permission) => {
              if (!pending) void remote.actions.setDevicePermission(device.id, permission);
            }}
          />
        </DetailRow>
        {remote.actions.setDeviceTerminal && (
          <SwitchRow
            label={t("터미널 권한")}
            checked={device.terminal === true}
            disabled={pending || (device.permission !== "control" && device.terminal !== true)}
            name="device-terminal"
            onToggle={() => void remote.actions.setDeviceTerminal!(device.id, device.terminal !== true)}
          />
        )}
        <DetailRow label={t("마지막 사용")}>{device.lastSeenAt ? when(device.lastSeenAt) : t("아직 사용되지 않음")}</DetailRow>
        <DetailRow label={t("연결한 날")}>{when(device.createdAt)}</DetailRow>
      </dl>
      {remote.actions.setDeviceTerminal && (
        <p className="device-detail__hint">
          {device.permission !== "control"
            ? t("터미널 권한은 조작 가능 기기만 켤 수 있습니다.")
            : device.terminal === true
              ? t("이 기기는 허용한 다른 컴퓨터의 터미널을 보고 입력할 수 있습니다. 이미 본 화면은 권한을 거둬도 지워지지 않습니다.")
              : t("켜면 이 기기가 허용한 다른 컴퓨터의 터미널을 보고 입력할 수 있습니다. 입력 전송이 실패하면 실행됐는지 확정할 수 없습니다.")}
        </p>
      )}
      <div className="device-detail__actions">
        <button
          type="button"
          className="button-danger"
          aria-label={t`${device.name} 접근 해제`}
          disabled={pending}
          onClick={() =>
            // Closed only once the host has let it go: a refusal keeps the detail, with the reason above the map.
            void remote.actions.revokeDevice(device.id).then((done) => {
              if (done) onRevoked();
            })
          }
        >
          {t("접근 해제")}
        </button>
      </div>
      <p className="device-detail__hint">{t("접근을 해제한 기기는 열려 있던 실시간 연결도 함께 끊깁니다.")}</p>
      <MoreDetails rows={[[t("접속한 주소"), device.clientAddress]]} />
    </>
  );
}

function ClientDetail({
  device,
  mesh,
  onRevoked,
}: {
  device: MeshPairedDeviceView;
  mesh: MeshConnections;
  onRevoked: () => void;
}) {
  const pending = mesh.busy !== null;
  return (
    <>
      <DetailHead icon={<MonitorSmartphone size={16} aria-hidden="true" />} name={device.name} />
      <dl className="device-detail__rows">
        <DetailRow label={t("연결 방식")}>{t("중계 서버 경유 (암호화)")}</DetailRow>
        <DetailRow label={t("마지막 접속")}>{when(device.lastSeenAt)}</DetailRow>
        <DetailRow label={t("연결한 날")}>{when(device.pairedAt)}</DetailRow>
        <DetailRow label={t("보안 확인 코드")}>
          <SecurityCode value={device.fingerprint} />
        </DetailRow>
      </dl>
      <div className="device-detail__actions">
        <button
          type="button"
          className="button-danger"
          aria-label={t`${device.name} 접근 해제`}
          disabled={pending}
          onClick={() =>
            void mesh.run(`rev:${device.id}`, () => mesh.bridge.revokePairedDevice(device.id)).then((done) => {
              if (done) onRevoked();
            })
          }
        >
          {t("접근 해제")}
        </button>
      </div>
    </>
  );
}
