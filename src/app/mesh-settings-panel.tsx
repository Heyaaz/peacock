import QRCode from "qrcode";
import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  FolderOpen,
  Laptop,
  LayoutList,
  Link2,
  Map as MapIcon,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  SquareTerminal,
  Trash2,
  Unplug,
  Wifi,
} from "lucide-react";
import type {
  MeshState,
  PairCodeLookupResult,
  RemoteMachineSummary,
  RemoteTerminalSummary,
} from "../../shared/mesh-ipc";
import { DevicesMap } from "./devices-map";
import { DEFAULT_RELAY_LABEL, relayLabel } from "./relay-label";
import { SettingsSection } from "./settings-layout";
import { useTerminalRenderer } from "./terminal-renderer-pref";
import { writeClipboard } from "./remote-access-panel";

export interface MeshSettingsPanelProps {
  onOpenSession?: (sessionId: string) => void;
  onOpenFiles?: (machineId: string, machineName: string) => void;
}

export function MeshSettingsPanel({
  onOpenSession,
  onOpenFiles,
}: MeshSettingsPanelProps) {
  const bridge = window.agentControlDesktop?.mesh;
  const [terminalRenderer, setTerminalRenderer] = useTerminalRenderer();
  const [state, setState] = useState<MeshState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [qrSvg, setQrSvg] = useState("");

  // Host uplink relay URL draft
  const [relayDraft, setRelayDraft] = useState("");

  // Add remote machine form state
  const [pairMode, setPairMode] = useState<"link" | "code">("link");
  const [linkInput, setLinkInput] = useState("");
  const [codeInput, setCodeInput] = useState("");
  const [codeLookup, setCodeLookup] = useState<PairCodeLookupResult | null>(null);
  const [fingerprintInput, setFingerprintInput] = useState("");
  const [machineNameInput, setMachineNameInput] = useState("");
  const [pairRelayInput, setPairRelayInput] = useState("");
  const [replaceExisting, setReplaceExisting] = useState(false);

  // Per-machine live terminals expansion & Map/List view toggle
  const [viewMode, setViewMode] = useState<"map" | "list">("map");
  const [expandedMachineId, setExpandedMachineId] = useState<string | null>(null);
  const [remoteTerminals, setRemoteTerminals] = useState<Record<string, RemoteTerminalSummary[]>>({});
  const [mergeJsonDraft, setMergeJsonDraft] = useState("");
  const [mergeNote, setMergeNote] = useState("");

  const refresh = useCallback(async () => {
    if (!bridge) return;
    try {
      const next = await bridge.getState();
      setState(next);
      setRelayDraft(
        (prev) =>
          prev ||
          (relayLabel(next.hostUplink.relayUrl, next.defaultRelayUrl) ===
          DEFAULT_RELAY_LABEL
            ? ""
            : next.hostUplink.relayUrl),
      );
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [bridge]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const qrLink = state?.hostUplink.pairing?.qrLink ?? "";
  useEffect(() => {
    if (!qrLink) {
      setQrSvg("");
      return;
    }
    let active = true;
    void QRCode.toString(qrLink, {
      type: "svg",
      margin: 1,
      width: 164,
      color: { dark: "#111111", light: "#ffffff" },
    })
      .then((svg) => {
        if (active) setQrSvg(svg);
      })
      .catch(() => {
        if (active) setQrSvg("");
      });
    return () => {
      active = false;
    };
  }, [qrLink]);

  const copyText = async (tag: string, value: string): Promise<void> => {
    try {
      await writeClipboard(value);
      setCopied(tag);
      window.setTimeout(() => setCopied(null), 1500);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const runAction = async (label: string, fn: () => Promise<MeshState | void>): Promise<void> => {
    setBusy(label);
    setError("");
    try {
      const next = await fn();
      if (next) setState(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  if (!bridge) {
    return (
      <div className="settings-stack">
        <p className="settings-empty">E2EE 원격 머신·메시 기능은 데스크톱 앱에서만 사용할 수 있습니다.</p>
      </div>
    );
  }

  const uplink = state?.hostUplink;
  const machines = state?.machines ?? [];

  const handleLoadTerminals = async (machine: RemoteMachineSummary): Promise<void> => {
    if (expandedMachineId === machine.id) {
      setExpandedMachineId(null);
      return;
    }
    setExpandedMachineId(machine.id);
    await runAction(`terms:${machine.id}`, async () => {
      const list = await bridge.listTerminals(machine.id);
      setRemoteTerminals((prev) => ({ ...prev, [machine.id]: list }));
      return bridge.getState();
    });
  };

  const handleOpenRemoteTerminal = async (
    machineId: string,
    terminalAddress?: string,
    title?: string,
    cwd?: string,
  ): Promise<void> => {
    await runAction(`open:${machineId}`, async () => {
      const created = await bridge.openRemoteTerminal({
        machineId,
        ...(terminalAddress ? { terminalAddress } : {}),
        ...(title ? { title } : {}),
        ...(cwd ? { cwd } : {}),
      });
      onOpenSession?.(created.sessionId);
    });
  };

  return (
    <div className="settings-stack">
      {error && (
        <div className="diff-error" role="alert">
          {error}
        </div>
      )}

      <SettingsSection
        title="연결된 원격 머신 (Windows · Mac · Linux)"
        description="집 Windows PC나 다른 Mac을 SSH·VPN 없이 E2EE 릴레이로 연결합니다."
        actions={
          <div className="mesh-inline-row">
            <div className="mesh-mode-tabs" role="group" aria-label="기기 보기 전환">
              <button
                type="button"
                className={`button-secondary ${viewMode === "map" ? "is-active" : ""}`}
                onClick={() => setViewMode("map")}
              >
                <MapIcon size={13} aria-hidden="true" /> Map
              </button>
              <button
                type="button"
                className={`button-secondary ${viewMode === "list" ? "is-active" : ""}`}
                onClick={() => setViewMode("list")}
              >
                <LayoutList size={13} aria-hidden="true" /> List
              </button>
            </div>
            <button
              type="button"
              className="button-secondary"
              disabled={busy !== null}
              onClick={() => void runAction("refresh", () => bridge.getState())}
            >
              <RefreshCw size={13} aria-hidden="true" /> 새로고침
            </button>
          </div>
        }
      >
        {viewMode === "map" && (
          <DevicesMap
            deviceName={state?.deviceName ?? "Peacock"}
            machines={machines}
            uplink={uplink}
            defaultRelayUrl={state?.defaultRelayUrl}
            busy={busy}
            onOpenTerminal={(id) => void handleOpenRemoteTerminal(id)}
            onOpenFiles={onOpenFiles}
            onConnect={(id) => void runAction(`conn:${id}`, () => bridge.connectMachine(id))}
            onDisconnect={(id) => void runAction(`disc:${id}`, () => bridge.disconnectMachine(id))}
            onRevokeDevice={(id) => void runAction(`rev:${id}`, () => bridge.revokePairedDevice(id))}
          />
        )}
        <div className="mesh-pair-box">
          <div className="mesh-mode-tabs" role="tablist" aria-label="페어링 방식">
            <button
              type="button"
              role="tab"
              aria-selected={pairMode === "link"}
              className={`button-secondary ${pairMode === "link" ? "is-active" : ""}`}
              onClick={() => setPairMode("link")}
            >
              <Link2 size={13} aria-hidden="true" /> 페어링 링크
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={pairMode === "code"}
              className={`button-secondary ${pairMode === "code" ? "is-active" : ""}`}
              onClick={() => setPairMode("code")}
            >
              <ShieldCheck size={13} aria-hidden="true" /> 8자리 코드 (CPace)
            </button>
          </div>

          <div className="mesh-form-grid">
            <label className="mesh-field">
              <span>머신 별칭 (선택)</span>
              <input
                type="text"
                placeholder="예: 집 Windows PC, 집 Mac mini"
                value={machineNameInput}
                onChange={(e) => setMachineNameInput(e.target.value)}
              />
            </label>

            {pairMode === "link" ? (
              <label className="mesh-field mesh-field--wide">
                <span>페어링 링크 (doriface://pair#… 또는 https://…/pair#…)</span>
                <input
                  type="text"
                  placeholder="원격 머신에서 발급한 페어링 링크를 붙여넣으세요"
                  value={linkInput}
                  onChange={(e) => setLinkInput(e.target.value)}
                />
              </label>
            ) : (
              <>
                <label className="mesh-field">
                  <span>8자리 코드</span>
                  <div className="mesh-inline-row">
                    <input
                      type="text"
                      placeholder="XXXX XXXX"
                      value={codeInput}
                      onChange={(e) => {
                        setCodeInput(e.target.value);
                        setCodeLookup(null);
                      }}
                    />
                    <button
                      type="button"
                      className="button-secondary"
                      disabled={busy !== null || !codeInput.trim()}
                      onClick={() =>
                        void runAction("lookup", async () => {
                          const found = await bridge.lookupCode({
                            code: codeInput.trim(),
                            ...(pairRelayInput.trim() ? { relayUrl: pairRelayInput.trim() } : {}),
                          });
                          setCodeLookup(found);
                          setFingerprintInput(found.fingerprint);
                        })
                      }
                    >
                      조회
                    </button>
                  </div>
                </label>
                <label className="mesh-field">
                  <span>호스트 핑거프린트 확인 (앞 4그룹 이상)</span>
                  <input
                    type="text"
                    placeholder="원격 터미널에 출력된 핑거프린트와 일치하는지 확인"
                    value={fingerprintInput}
                    onChange={(e) => setFingerprintInput(e.target.value)}
                  />
                </label>
                {codeLookup && (
                  <p className="mesh-hint">
                    조회된 호스트: <code>{codeLookup.hostId}</code> · 핑거프린트:{" "}
                    <code>{codeLookup.fingerprint}</code>
                  </p>
                )}
              </>
            )}

            <label className="mesh-field">
              <span>릴레이 URL (비우면 링크, 코드는 내 호스트 릴레이 사용)</span>
              <input
                type="text"
                placeholder={relayLabel(state?.hostUplink.relayUrl, state?.defaultRelayUrl)}
                value={pairRelayInput}
                onChange={(e) => setPairRelayInput(e.target.value)}
              />
            </label>
          </div>

          <div className="mesh-form-actions">
            <label className="mesh-checkbox">
              <input
                type="checkbox"
                checked={replaceExisting}
                onChange={(e) => setReplaceExisting(e.target.checked)}
              />
              <span>기존 키 덮어쓰기 허용</span>
            </label>

            {pairMode === "link" ? (
              <button
                type="button"
                className="button-primary"
                disabled={busy !== null || !linkInput.trim()}
                onClick={() =>
                  void runAction("pair-link", async () => {
                    const next = await bridge.pairByLink({
                      link: linkInput.trim(),
                      ...(machineNameInput.trim() ? { name: machineNameInput.trim() } : {}),
                      ...(pairRelayInput.trim() ? { relayUrl: pairRelayInput.trim() } : {}),
                      replace: replaceExisting,
                    });
                    setLinkInput("");
                    setMachineNameInput("");
                    return next;
                  })
                }
              >
                <Plus size={14} aria-hidden="true" />{" "}
                {busy === "pair-link" ? "페어링 중…" : "머신 연결"}
              </button>
            ) : (
              <button
                type="button"
                className="button-primary"
                disabled={busy !== null || !codeInput.trim() || !fingerprintInput.trim()}
                onClick={() =>
                  void runAction("pair-code", async () => {
                    const next = await bridge.pairByCode({
                      code: codeInput.trim(),
                      fingerprint: fingerprintInput.trim(),
                      ...(machineNameInput.trim() ? { name: machineNameInput.trim() } : {}),
                      ...(pairRelayInput.trim() ? { relayUrl: pairRelayInput.trim() } : {}),
                      replace: replaceExisting,
                    });
                    setCodeInput("");
                    setFingerprintInput("");
                    setCodeLookup(null);
                    setMachineNameInput("");
                    return next;
                  })
                }
              >
                <Plus size={14} aria-hidden="true" />{" "}
                {busy === "pair-code" ? "페어링 중…" : "코드로 연결"}
              </button>
            )}
          </div>
        </div>

        {machines.length === 0 ? (
          <p className="settings-empty">
            연결된 원격 머신이 없습니다. 다른 Mac의 이 화면에서 페어링 QR/코드를 발급하거나, Windows PC에서{" "}
            <code>doriface-host pair</code>로 링크를 발급한 뒤 입력하세요.
          </p>
        ) : (
          <div className="mesh-machine-list">
            {machines.map((machine) => {
              const expanded = expandedMachineId === machine.id;
              const terms = remoteTerminals[machine.id] ?? [];
              return (
                <div className="mesh-machine-card" key={machine.id}>
                  <div className="mesh-machine-card__head">
                    <div className="mesh-machine-card__title">
                      <Laptop size={16} aria-hidden="true" />
                      <strong>{machine.name}</strong>
                      <span className={`mesh-status-pill mesh-status-pill--${machine.status}`}>
                        {machine.status === "connected"
                          ? "연결됨"
                          : machine.status === "connecting"
                            ? "연결 중…"
                            : machine.status === "error"
                              ? "오류"
                              : "대기"}
                      </span>
                      {machine.coreVersion && (
                        <small className="mesh-meta">hc {machine.coreVersion}</small>
                      )}
                    </div>
                    <div className="mesh-machine-card__actions">
                      <button
                        type="button"
                        className="button-primary"
                        disabled={busy !== null}
                        onClick={() => void handleOpenRemoteTerminal(machine.id)}
                      >
                        <SquareTerminal size={13} aria-hidden="true" /> 새 터미널
                      </button>
                      <button
                        type="button"
                        className="button-secondary"
                        disabled={busy !== null}
                        onClick={() => void handleLoadTerminals(machine)}
                      >
                        터미널 목록{machine.terminalCount !== undefined ? ` (${machine.terminalCount})` : ""}
                      </button>
                      {onOpenFiles && (
                        <button
                          type="button"
                          className="button-secondary"
                          disabled={busy !== null}
                          onClick={() => onOpenFiles(machine.id, machine.name)}
                        >
                          <FolderOpen size={13} aria-hidden="true" /> 파일
                        </button>
                      )}
                      {machine.status === "connected" ? (
                        <button
                          type="button"
                          className="button-secondary"
                          disabled={busy !== null}
                          onClick={() =>
                            void runAction(`disc:${machine.id}`, () => bridge.disconnectMachine(machine.id))
                          }
                        >
                          <Unplug size={13} aria-hidden="true" /> 끊기
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="button-secondary"
                          disabled={busy !== null}
                          onClick={() =>
                            void runAction(`conn:${machine.id}`, () => bridge.connectMachine(machine.id))
                          }
                        >
                          <Wifi size={13} aria-hidden="true" /> 연결
                        </button>
                      )}
                      <button
                        type="button"
                        className="icon-button"
                        title="머신 삭제"
                        aria-label="머신 삭제"
                        disabled={busy !== null}
                        onClick={() =>
                          void runAction(`rm:${machine.id}`, () => bridge.removeMachine(machine.id))
                        }
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                  <div className="mesh-machine-card__meta">
                    <span>
                      Host ID: <code>{machine.hostId}</code>
                    </span>
                    <span>
                      Fingerprint: <code>{machine.fingerprint.slice(0, 19)}…</code>
                    </span>
                    <span>
                      Relay: {relayLabel(machine.relayUrl, state?.defaultRelayUrl)}
                    </span>
                  </div>
                  {machine.lastError && (
                    <p className="mesh-error-line">{machine.lastError}</p>
                  )}

                  {expanded && (
                    <div className="mesh-remote-terminals">
                      {terms.length === 0 ? (
                        <p className="mesh-hint">실행 중인 원격 터미널이 없습니다. 위의 ‘새 터미널’로 바로 시작할 수 있습니다.</p>
                      ) : (
                        terms.map((term) => (
                          <div className="mesh-remote-term-row" key={term.address}>
                            <span>
                              <strong>{term.title}</strong>
                              <small>
                                <code>{term.address}</code> · {term.cwd} · {term.state}
                              </small>
                            </span>
                            <button
                              type="button"
                              className="button-secondary"
                              disabled={busy !== null}
                              onClick={() =>
                                void handleOpenRemoteTerminal(
                                  machine.id,
                                  term.address,
                                  `${machine.name} · ${term.title}`,
                                  term.cwd,
                                )
                              }
                            >
                              이어서 열기
                            </button>
                          </div>
                        ))
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </SettingsSection>

      <SettingsSection
        title="이 Mac을 E2EE 호스트로 공유 (Tailscale 없이 외부 접속)"
        description="이 Mac의 herdr-core를 E2EE 릴레이에 올려, 같은 릴레이를 쓰는 다른 Mac·Windows에서 QR·링크·코드로 붙을 수 있게 합니다. 휴대폰은 설정 → 원격·폰에서 Peacock 자체 PWA로 연결합니다."
      >
        <div className="settings-toggle-row">
          <span>
            <strong>E2EE 릴레이 업링크 활성화</strong>
            <small>
              상태:{" "}
              {uplink?.status === "connected"
                ? `연결됨 (활성 세션 ${uplink.activeSessions})`
                : uplink?.status === "connecting"
                  ? "릴레이 연결 중…"
                  : uplink?.status === "error"
                    ? `오류: ${uplink.lastError ?? "연결 실패"}`
                    : "중지됨"}
            </small>
          </span>
          <input
            type="checkbox"
            aria-label="E2EE 릴레이 업링크 활성화"
            checked={uplink?.enabled === true}
            disabled={busy !== null}
            onChange={(e) =>
              void runAction("uplink", () =>
                bridge.setHostUplink({
                  enabled: e.target.checked,
                  relayUrl: relayDraft.trim() || state?.defaultRelayUrl,
                }),
              )
            }
          />
        </div>

        <div className="mesh-uplink-config">
          <label className="mesh-field mesh-field--wide">
            <span>릴레이 서버 URL</span>
            <div className="mesh-inline-row">
              <input
                type="text"
                value={relayDraft}
                placeholder="기본 릴레이"
                onChange={(e) => setRelayDraft(e.target.value)}
              />
              <button
                type="button"
                className="button-secondary"
                disabled={busy !== null}
                onClick={() =>
                  void runAction("relay-save", () =>
                    bridge.setHostUplink({
                      enabled: uplink?.enabled === true,
                      relayUrl: relayDraft.trim() || state?.defaultRelayUrl,
                    }),
                  )
                }
              >
                적용
              </button>
            </div>
          </label>
          {uplink && (
            <div className="mesh-machine-card__meta">
              <span>
                내 Host ID: <code>{uplink.hostId}</code>
              </span>
              <span>
                내 Fingerprint: <code>{uplink.fingerprint}</code>
              </span>
            </div>
          )}

          <div className="mesh-form-actions">
            <button
              type="button"
              className="button-primary"
              disabled={busy !== null}
              onClick={() => void runAction("issue-pair", () => bridge.issueHostPairing())}
            >
              {busy === "issue-pair" ? "발급 중…" : "페어링 QR / 코드 발급 (10분 유효)"}
            </button>
            {uplink?.pairing && (
              <button
                type="button"
                className="button-secondary"
                disabled={busy !== null}
                onClick={() => void runAction("clear-pair", () => bridge.clearHostPairing())}
              >
                코드 취소
              </button>
            )}
          </div>

          {uplink?.pairing && (
            <div className="mesh-pairing-offer">
              {qrSvg && (
                <div
                  className="mesh-qr-box"
                  // Safe locally generated SVG from qrcode package
                  dangerouslySetInnerHTML={{ __html: qrSvg }}
                />
              )}
              <div className="mesh-pairing-details">
                <div>
                  <strong>8자리 코드:</strong>{" "}
                  <code className="mesh-code-large">{uplink.pairing.code}</code>
                  <button
                    type="button"
                    className="icon-button"
                    title="코드 복사"
                    onClick={() => void copyText("code", uplink.pairing!.code)}
                  >
                    {copied === "code" ? <Check size={14} /> : <Copy size={14} />}
                  </button>
                </div>
                <div>
                  <strong>Fingerprint:</strong> <code>{uplink.pairing.fingerprint}</code>
                </div>
                <div className="mesh-inline-row">
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => void copyText("deep", uplink.pairing!.deepLink)}
                  >
                    {copied === "deep" ? "복사됨!" : "데스크톱 페어링 링크 복사"}
                  </button>
                  <button
                    type="button"
                    className="button-secondary"
                    onClick={() => void copyText("web", uplink.pairing!.qrLink)}
                  >
                    {copied === "web" ? "복사됨!" : "웹 페어링 링크 복사"}
                  </button>
                </div>
                <p className="mesh-hint">
                  휴대폰 연결은 설정 → 원격·폰에서 Peacock 자체 PWA로 합니다. 이 QR·웹 링크는 브라우저·데스크톱 페어링용입니다.
                </p>
              </div>
            </div>
          )}

          {uplink && uplink.pairedDevices.length > 0 && (
            <div className="mesh-paired-devices">
              <h4>이 Mac에 페어링된 기기 ({uplink.pairedDevices.length})</h4>
              {uplink.pairedDevices.map((dev) => (
                <div className="mesh-remote-term-row" key={dev.id}>
                  <span>
                    <strong>{dev.name}</strong>
                    <small>
                      Fingerprint: <code>{dev.fingerprint.slice(0, 19)}…</code>
                    </small>
                  </span>
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={busy !== null}
                    onClick={() =>
                      void runAction(`rev:${dev.id}`, () => bridge.revokePairedDevice(dev.id))
                    }
                  >
                    접근 해제
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </SettingsSection>

      <SettingsSection
        title="분산 서명 메시 원장 (Ed25519 Signed Mesh · packages/mesh)"
        description="Ed25519 서명 기반 멤버십 레코드(found / admit / revoke / --compromised 연쇄 폐기)를 관리하고 기기 간 레코드를 병합합니다."
      >
        <div className="mesh-uplink-config">
          {!state?.ledger?.founded ? (
            <div className="mesh-form-actions">
              <p className="mesh-hint">
                아직 서명 메시 원장이 생성되지 않았습니다. 이 Mac을 창립 멤버로 메시를 시작할 수 있습니다.
              </p>
              <button
                type="button"
                className="button-primary"
                disabled={busy !== null}
                onClick={() => void runAction("found-mesh", () => bridge.foundMesh(state?.deviceName))}
              >
                메시 생성 (Found Mesh)
              </button>
            </div>
          ) : (
            <>
              <div className="mesh-machine-card__meta">
                <span>
                  Mesh ID: <code>{state.ledger.meshId}</code>
                </span>
                <span>서명 레코드: {state.ledger.recordCount}개</span>
                <span>활성 멤버: {state.ledger.members.length}대</span>
                <span>폐기된 키: {state.ledger.revoked.length}개</span>
              </div>

              <div className="mesh-paired-devices">
                {state.ledger.members.map((member) => (
                  <div className="mesh-remote-term-row" key={member.signPub}>
                    <span>
                      <strong>
                        {member.name} {member.isSelf ? "(현재 기기)" : ""}
                      </strong>
                      <small>
                        Host ID: <code>{member.hostId}</code> · FP:{" "}
                        <code>{member.fingerprint.slice(0, 19)}…</code>
                      </small>
                    </span>
                    {!member.isSelf && (
                      <div className="mesh-inline-row">
                        <button
                          type="button"
                          className="button-secondary"
                          disabled={busy !== null}
                          onClick={() =>
                            void runAction(`revoke:${member.signPub}`, () =>
                              bridge.revokeMeshMember({ signPub: member.signPub, reason: "revoke" }),
                            )
                          }
                        >
                          폐기
                        </button>
                        <button
                          type="button"
                          className="button-secondary"
                          title="이 기기가 승인한 하위 기기까지 모두 연쇄 폐기 (--compromised)"
                          disabled={busy !== null}
                          onClick={() =>
                            void runAction(`comp:${member.signPub}`, () =>
                              bridge.revokeMeshMember({
                                signPub: member.signPub,
                                reason: "compromised",
                              }),
                            )
                          }
                        >
                          <ShieldAlert size={13} aria-hidden="true" /> 연쇄 폐기
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>

              <div className="mesh-inline-row">
                <button
                  type="button"
                  className="button-secondary"
                  disabled={busy !== null}
                  onClick={() =>
                    void runAction("export-mesh", async () => {
                      const exported = await bridge.exportMeshRecords();
                      await copyText("mesh-records", exported);
                    })
                  }
                >
                  {copied === "mesh-records" ? "레코드 JSON 복사됨!" : "서명 레코드 내보내기 (JSON 복사)"}
                </button>
                <button
                  type="button"
                  className="button-secondary"
                  disabled={busy !== null}
                  onClick={() => void runAction("leave-mesh", () => bridge.leaveMesh())}
                >
                  메시 탈퇴/초기화
                </button>
              </div>

              <label className="mesh-field mesh-field--wide">
                <span>다른 머신의 서명 레코드 병합 (JSON 배열 붙여넣기)</span>
                <div className="mesh-inline-row">
                  <input
                    type="text"
                    placeholder='[{"body":"...","sig":"..."}]'
                    value={mergeJsonDraft}
                    onChange={(e) => setMergeJsonDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={busy !== null || !mergeJsonDraft.trim()}
                    onClick={() =>
                      void runAction("merge-mesh", async () => {
                        const res = await bridge.mergeMeshRecords(mergeJsonDraft.trim());
                        setMergeNote(`${res.added}개 레코드를 검증·병합했습니다.`);
                        setMergeJsonDraft("");
                        return res.state;
                      })
                    }
                  >
                    병합
                  </button>
                </div>
              </label>
              {mergeNote && <p className="mesh-hint">{mergeNote}</p>}
            </>
          )}
        </div>
      </SettingsSection>

      <SettingsSection
        title="터미널 렌더러 엔진 (libghostty WASM · xterm.js)"
        description="Ghostty v1.4.0 WebAssembly (libghostty + WebGL2 + Kitty 그래픽) 렌더러 또는 기존 xterm.js 중 선택합니다."
      >
        <div className="settings-toggle-row">
          <span>
            <strong>터미널 엔진 선택</strong>
            <small>
              현재:{" "}
              {terminalRenderer === "ghostty-wasm"
                ? "libghostty WASM (Ghostty v1.4.0 · WebGL2 · OSC 7501)"
                : "xterm.js 6.0 (기본값)"}
            </small>
          </span>
          <div className="mesh-mode-tabs" role="group" aria-label="터미널 렌더러">
            <button
              type="button"
              className={`button-secondary ${terminalRenderer === "xterm" ? "is-active" : ""}`}
              onClick={() => setTerminalRenderer("xterm")}
            >
              xterm.js
            </button>
            <button
              type="button"
              className={`button-secondary ${terminalRenderer === "ghostty-wasm" ? "is-active" : ""}`}
              onClick={() => setTerminalRenderer("ghostty-wasm")}
            >
              libghostty WASM
            </button>
          </div>
        </div>
      </SettingsSection>
    </div>
  );
}
