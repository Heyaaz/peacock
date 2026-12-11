import { useId, useState, type ReactNode } from "react";
import { ArrowLeft, Check, CircleAlert, Copy, Laptop, Link2, Plus, ShieldCheck, Smartphone, X } from "lucide-react";
import type { PairCodeLookupResult } from "../../shared/mesh-ipc";
import { t } from "../i18n";
import { uplinkStatusLabel } from "./device-connections-model";
import { addedMachineId, RELAY_REQUIRED, type MeshConnections } from "./mesh-connections";
import { RelayAddressField } from "./mesh-settings-panel";
import { expiryLabel, expiryRemaining, useCopyFeedback, useNow, type RemoteAccess } from "./remote-access";
import { ConnectionSwitch, RemoteAccessAlerts, RemoteAccessStatus, RemotePairingCodes } from "./remote-access-panel";

/**
 * + 기기 추가, one question at a time: first which kind of device, then only the steps
 * that kind needs. A phone turns on remote access (Tailscale) and gets a code. Another
 * computer either gets connected to from here (its link, or its code checked against
 * its security code) or is let in to this Mac (a QR and code issued here, valid ten
 * minutes). The relay server address only appears when a step needs one.
 */

export type AddKind = "phone" | "computer";
type ComputerMode = "join" | "host";

export interface AddDeviceFlowProps {
  /** The kind chosen (null: still asking). The page holds it, to keep one copy of each alert on screen. */
  kind: AddKind | null;
  onKind: (kind: AddKind | null) => void;
  mesh: MeshConnections | null;
  remote: RemoteAccess | null;
  /** A computer was connected from here: the page closes the flow and shows it on the map. */
  onConnected: (machineId: string | null) => void;
  onClose: () => void;
}

export function AddDeviceFlow({ kind, onKind, mesh, remote, onConnected, onClose }: AddDeviceFlowProps) {
  return (
    <section className="add-device" aria-label={t("기기 추가")} data-add-flow={kind ?? "choose"}>
      <header className="add-device__head">
        <strong>
          <Plus size={14} aria-hidden="true" /> {t("기기 추가")}
        </strong>
        <ol className="add-device__steps">
          <li className={kind === null ? "is-current" : "is-done"}>{t("1. 어떤 기기인가요?")}</li>
          <li className={kind === null ? "" : "is-current"}>{t("2. 연결하기")}</li>
        </ol>
        <button type="button" className="icon-button" aria-label={t("기기 추가 닫기")} onClick={onClose}>
          <X size={14} />
        </button>
      </header>
      {kind === null ? (
        <div className="add-device__choices">
          <button type="button" className="add-device__choice" data-add-kind="phone" onClick={() => onKind("phone")}>
            <Smartphone size={20} aria-hidden="true" />
            <strong>{t("휴대폰")}</strong>
            <small>{t("Tailscale로 이 Mac의 세션을 보고 조작합니다.")}</small>
          </button>
          <button type="button" className="add-device__choice" data-add-kind="computer" onClick={() => onKind("computer")}>
            <Laptop size={20} aria-hidden="true" />
            <strong>{t("다른 컴퓨터")}</strong>
            <small>{t("다른 Mac·Windows·Linux의 터미널과 파일을 쓰거나, 그 컴퓨터가 이 Mac에 접속하게 합니다.")}</small>
          </button>
        </div>
      ) : (
        <>
          <button type="button" className="add-device__back" onClick={() => onKind(null)}>
            <ArrowLeft size={12} aria-hidden="true" /> {t("다른 기기 고르기")}
          </button>
          {kind === "phone" ? (
            <PhoneSteps remote={remote} />
          ) : (
            <ComputerSteps mesh={mesh} onConnected={onConnected} />
          )}
        </>
      )}
    </section>
  );
}

function Step({ index, title, children }: { index: number; title: string; children: ReactNode }) {
  return (
    <li className="add-device__step">
      <span className="add-device__step-index" aria-hidden="true">
        {index}
      </span>
      <div className="add-device__step-body">
        <h4>{title}</h4>
        {children}
      </div>
    </li>
  );
}

function PhoneSteps({ remote }: { remote: RemoteAccess | null }) {
  const switchLabel = useId();
  if (!remote) return <p className="add-device__note">{t("데스크톱 앱에서만 설정할 수 있습니다.")}</p>;
  const { state, busy, error, qr, actions } = remote;
  const pending = busy !== null;
  return (
    <>
      <RemoteAccessAlerts state={state} error={error} />
      <ol className="add-device__list">
        <Step index={1} title={t("원격 접속(Tailscale) 켜기")}>
          <div className="add-device__switch-row">
            <p id={switchLabel}>
              {t("휴대폰과 이 Mac 모두 Tailscale(같은 계정 기기끼리 직접 잇는 앱)에 로그인돼 있어야 합니다.")}
            </p>
            <ConnectionSwitch
              name="remote-access"
              checked={state?.enabled ?? false}
              loading={!state}
              disabled={pending}
              labelledBy={switchLabel}
              onToggle={actions.toggle}
            />
          </div>
          {state && <RemoteAccessStatus state={state} busy={pending} onRefresh={actions.refresh} />}
        </Step>
        <Step index={2} title={t("연결 코드 만들기")}>
          {state && (
            <RemotePairingCodes
              state={state}
              busy={pending}
              qr={qr}
              onIssue={actions.issueCode}
              onClear={actions.clearCode}
            />
          )}
          {state && !state.enabled && (
            <p className="add-device__note">{t("원격 접속을 켜면 코드를 만들 수 있습니다.")}</p>
          )}
        </Step>
      </ol>
    </>
  );
}

function ComputerSteps({
  mesh,
  onConnected,
}: {
  mesh: MeshConnections | null;
  onConnected: (machineId: string | null) => void;
}) {
  const [mode, setMode] = useState<ComputerMode>("join");
  if (!mesh) return <p className="add-device__note">{t("데스크톱 앱에서만 설정할 수 있습니다.")}</p>;
  return (
    <>
      <div className="add-device__modes" role="tablist" aria-label={t("연결 방향")}>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "join"}
          className={mode === "join" ? "is-active" : ""}
          data-computer-mode="join"
          onClick={() => setMode("join")}
        >
          <strong>{t("다른 컴퓨터에 연결")}</strong>
          <small>{t("그 컴퓨터가 만든 연결 링크나 코드를 넣습니다.")}</small>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "host"}
          className={mode === "host" ? "is-active" : ""}
          data-computer-mode="host"
          onClick={() => setMode("host")}
        >
          <strong>{t("다른 컴퓨터가 이 Mac에 접속하게 하기")}</strong>
          <small>{t("이 Mac에서 QR·코드를 만들어 그 컴퓨터에 넣습니다.")}</small>
        </button>
      </div>
      {mesh.error && (
        <p className="remote-alert" role="alert">
          <CircleAlert size={15} />
          <span>{mesh.error}</span>
        </p>
      )}
      {mode === "join" ? <JoinComputer mesh={mesh} onConnected={onConnected} /> : <HostComputer mesh={mesh} />}
    </>
  );
}

function JoinComputer({ mesh, onConnected }: { mesh: MeshConnections; onConnected: (machineId: string | null) => void }) {
  const { bridge, busy, state, run } = mesh;
  const pending = busy !== null;
  const [joinMode, setJoinMode] = useState<"link" | "code">("link");
  const [link, setLink] = useState("");
  const [code, setCode] = useState("");
  const [lookup, setLookup] = useState<PairCodeLookupResult | null>(null);
  const [fingerprint, setFingerprint] = useState("");
  const [name, setName] = useState("");
  const [relayInput, setRelayInput] = useState("");
  const [replace, setReplace] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);

  // A link carries its own relay; a code is looked up on one, so it needs an address.
  const relayForCode = relayInput.trim() || mesh.relay;
  const relayMissing = joinMode === "code" && !relayForCode;
  // Once something is typed the field stays, or the first character would hide it again.
  const showRelay = moreOpen || relayMissing || relayInput !== "";
  const optional = {
    ...(name.trim() ? { name: name.trim() } : {}),
    ...(relayInput.trim() ? { relayUrl: relayInput.trim() } : {}),
  };

  const connect = (): void => {
    const before = state;
    void run(joinMode === "link" ? "pair-link" : "pair-code", async () => {
      const next =
        joinMode === "link"
          ? await bridge.pairByLink({ link: link.trim(), ...optional, replace })
          : await bridge.pairByCode({ code: code.trim(), fingerprint: fingerprint.trim(), ...optional, replace });
      onConnected(addedMachineId(before, next));
      return next;
    });
  };

  return (
    <div className="add-device__form">
      <div className="add-device__tabs" role="tablist" aria-label={t("연결 방식")}>
        <button
          type="button"
          role="tab"
          aria-selected={joinMode === "link"}
          className={`button-secondary${joinMode === "link" ? " is-active" : ""}`}
          onClick={() => setJoinMode("link")}
        >
          <Link2 size={13} aria-hidden="true" /> {t("연결 링크 붙여넣기")}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={joinMode === "code"}
          className={`button-secondary${joinMode === "code" ? " is-active" : ""}`}
          onClick={() => setJoinMode("code")}
        >
          <ShieldCheck size={13} aria-hidden="true" /> {t("연결 코드 입력")}
        </button>
      </div>

      {joinMode === "link" ? (
        <label className="device-field">
          <span>{t("연결 링크")}</span>
          <input
            type="text"
            placeholder={t("다른 컴퓨터에서 받은 연결 링크를 붙여넣으세요")}
            value={link}
            spellCheck={false}
            onChange={(event) => setLink(event.target.value)}
          />
        </label>
      ) : (
        <>
          <label className="device-field">
            <span>{t("연결 코드")}</span>
            <span className="device-field__row">
              <input
                type="text"
                placeholder="XXXX XXXX"
                value={code}
                spellCheck={false}
                onChange={(event) => {
                  setCode(event.target.value);
                  setLookup(null);
                }}
              />
              <button
                type="button"
                className="button-secondary"
                disabled={pending || !code.trim() || relayMissing}
                onClick={() =>
                  void run("lookup", async () => {
                    const found = await bridge.lookupCode({
                      code: code.trim(),
                      ...(relayInput.trim() ? { relayUrl: relayInput.trim() } : {}),
                    });
                    setLookup(found);
                    setFingerprint(found.fingerprint);
                  })
                }
              >
                {busy === "lookup" ? t("확인 중…") : t("확인")}
              </button>
            </span>
          </label>
          {lookup && (
            <label className="device-field">
              <span>{t("보안 확인 코드")}</span>
              <input
                type="text"
                value={fingerprint}
                spellCheck={false}
                onChange={(event) => setFingerprint(event.target.value)}
              />
              <small>{t("다른 컴퓨터 화면에 보이는 보안 확인 코드와 같은지 확인하세요. 다르면 연결하지 마세요.")}</small>
            </label>
          )}
        </>
      )}

      <label className="device-field">
        <span>{t("이름 (선택)")}</span>
        <input
          type="text"
          placeholder={t("예: 집 Windows PC, 사무실 Mac mini")}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>

      {relayMissing && (
        <p className="remote-alert remote-alert--warning" role="status">
          <CircleAlert size={15} />
          <span>{t(RELAY_REQUIRED)}</span>
        </p>
      )}
      {showRelay && (
        <label className="device-field">
          <span>{t("중계 서버 주소")}</span>
          <input
            type="text"
            placeholder="wss://relay.example.com"
            value={relayInput}
            spellCheck={false}
            onChange={(event) => {
              setRelayInput(event.target.value);
              // A code looked up on one relay says nothing about the same code on another: look it up again.
              setLookup(null);
            }}
          />
          <small>{t("비워 두면 연결 링크에 든 주소나 이 Mac의 중계 서버를 씁니다.")}</small>
        </label>
      )}
      {moreOpen && (
        <label className="device-check">
          <input type="checkbox" checked={replace} onChange={(event) => setReplace(event.target.checked)} />
          <span>{t("이미 연결한 컴퓨터면 저장된 연결 정보를 덮어쓰기")}</span>
        </label>
      )}

      <div className="add-device__actions">
        <button type="button" className="settings-link add-device__more" aria-expanded={moreOpen} onClick={() => setMoreOpen((open) => !open)}>
          {moreOpen ? t("자세히 접기") : t("자세히 (중계 서버 주소·덮어쓰기)")}
        </button>
        <button
          type="button"
          className="button-primary"
          disabled={
            pending ||
            (joinMode === "link" ? !link.trim() : !code.trim() || !fingerprint.trim() || !lookup || relayMissing)
          }
          onClick={connect}
        >
          {busy === "pair-link" || busy === "pair-code" ? t("연결 중…") : t("연결")}
        </button>
      </div>
      {moreOpen && (
        <p className="add-device__note">
          {t("Windows에서는 doriface-host pair로 연결 링크를 만듭니다.")}
        </p>
      )}
    </div>
  );
}

function HostComputer({ mesh }: { mesh: MeshConnections }) {
  const { bridge, busy, state, run, hostQr } = mesh;
  const pending = busy !== null;
  const switchLabel = useId();
  const relayLabelId = useId();
  const uplink = state?.hostUplink;
  const offer = uplink?.pairing;
  const now = useNow(offer ? 15_000 : null);
  const { copied, copyError, copy } = useCopyFeedback();
  const canTurnOn = Boolean(mesh.relayDraft.trim() || mesh.relay);
  const expired = offer ? expiryRemaining(offer.expiresAt, now) <= 0 : false;

  return (
    <ol className="add-device__list">
      <Step index={1} title={t("다른 기기가 이 Mac에 접속하도록 허용")}>
        <div className="add-device__switch-row">
          <p id={switchLabel}>
            {t("중계 서버를 거쳐 연결됩니다. 내용은 암호화돼 서버도 못 봅니다.")}
            <small>{uplinkStatusLabel(uplink)}</small>
          </p>
          <ConnectionSwitch
            name="relay-host"
            checked={uplink?.enabled === true}
            loading={!state}
            disabled={pending || (!uplink?.enabled && !canTurnOn)}
            labelledBy={switchLabel}
            onToggle={() => void mesh.setAllowed(!uplink?.enabled)}
          />
        </div>
        {!mesh.relay && (
          <div className="add-device__relay">
            <p className="remote-alert remote-alert--warning" role="status">
              <CircleAlert size={15} />
              <span>{t(RELAY_REQUIRED)}</span>
            </p>
            <span className="device-field">
              <span id={relayLabelId}>{t("중계 서버 주소")}</span>
              <RelayAddressField mesh={mesh} labelledBy={relayLabelId} />
            </span>
          </div>
        )}
      </Step>
      <Step index={2} title={t("연결 QR·코드 만들기")}>
        <div className="add-device__actions add-device__actions--start">
          <button
            type="button"
            className="button-primary"
            disabled={pending || !mesh.relay}
            onClick={() => void run("issue-pair", () => bridge.issueHostPairing())}
          >
            {busy === "issue-pair" ? t("만드는 중…") : offer ? t("새로 만들기 (10분 유효)") : t("QR·코드 만들기 (10분 유효)")}
          </button>
          {offer && (
            <button
              type="button"
              className="button-secondary"
              disabled={pending}
              onClick={() => void run("clear-pair", () => bridge.clearHostPairing())}
            >
              {t("코드 취소")}
            </button>
          )}
        </div>
        {offer && (
          <div className={`host-offer${expired ? " is-expired" : ""}`} data-host-offer>
            {hostQr && !expired && (
              <div
                className="host-offer__qr"
                role="img"
                aria-label={t("기기 연결 QR 코드")}
                dangerouslySetInnerHTML={{ __html: hostQr }}
              />
            )}
            <dl className="host-offer__details">
              <div>
                <dt>{t("연결 코드")}</dt>
                <dd>
                  <code className="host-offer__code">{offer.code}</code>
                  <button
                    type="button"
                    className={`remote-icon-button${copied === "code" ? " is-done" : ""}`}
                    title={t("연결 코드 복사")}
                    aria-label={t("연결 코드 복사")}
                    onClick={() => void copy("code", offer.code)}
                  >
                    {copied === "code" ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                  <small>{expiryLabel(offer.expiresAt, now)}</small>
                </dd>
              </div>
              <div>
                <dt>{t("보안 확인 코드")}</dt>
                <dd>
                  <code>{offer.fingerprint}</code>
                  <small>{t("상대 컴퓨터 화면에 같은 코드가 보이는지 확인하세요.")}</small>
                </dd>
              </div>
            </dl>
            <div className="host-offer__links">
              <button type="button" className="button-secondary" onClick={() => void copy("deep", offer.deepLink)}>
                {copied === "deep" ? t("복사했습니다") : t("연결 링크 복사 (데스크톱)")}
              </button>
              <button type="button" className="button-secondary" onClick={() => void copy("web", offer.qrLink)}>
                {copied === "web" ? t("복사했습니다") : t("웹 연결 링크 복사")}
              </button>
            </div>
            {expired && <p className="add-device__note">{t("코드가 만료되었습니다. 위에서 새 코드를 만들어 주세요.")}</p>}
          </div>
        )}
        <p className="add-device__note">
          {t("상대 컴퓨터의 Peacock에서 설정 › 기기 연결 › + 기기 추가 › 다른 컴퓨터 › 다른 컴퓨터에 연결을 고르고, 이 코드를 입력하거나 연결 링크를 붙여넣으세요.")}
        </p>
        {copyError && (
          <p className="remote-alert" role="alert">
            <CircleAlert size={15} />
            <span>{copyError}</span>
          </p>
        )}
      </Step>
    </ol>
  );
}
