import { useState } from "react";
import { CircleAlert, ShieldAlert } from "lucide-react";
import { t } from "../i18n";
import { shortFingerprint, type MeshConnections } from "./mesh-connections";
import { useCopyFeedback } from "./remote-access";

/**
 * The relay-server side of 기기 연결, as drawn: the signed list of trusted devices (under
 * 고급) and the field for this Mac's relay server address. The state behind them is
 * `useMesh` (mesh-connections.ts).
 */

/**
 * 고급 › 기기 신뢰 목록: the signed list of devices this Mac trusts (Ed25519 records).
 *
 * The actions carry plain names; the original terms (found, revoke, --compromised) stay
 * as small print for whoever knows the CLI.
 */
export function DeviceTrustList({ mesh }: { mesh: MeshConnections }) {
  const { bridge, state, busy, run } = mesh;
  const pending = busy !== null;
  const { copied, copyError, copy } = useCopyFeedback();
  const [mergeDraft, setMergeDraft] = useState("");
  const [mergeNote, setMergeNote] = useState("");
  const ledger = state?.ledger;

  if (!ledger?.founded) {
    return (
      <div className="device-trust">
        <p className="device-trust__hint">
          {t("아직 기기 신뢰 목록이 없습니다. 이 Mac을 첫 기기로 목록을 만들 수 있습니다.")}
        </p>
        <div className="device-trust__actions">
          <button
            type="button"
            className="button-secondary"
            disabled={pending || !state}
            onClick={() => void run("found-mesh", () => bridge.foundMesh(state?.deviceName))}
          >
            {t("목록 만들기")} <small className="device-term">found</small>
          </button>
        </div>
      </div>
    );
  }

  const nameOf = (signPub: string | undefined): string | undefined =>
    signPub ? ledger.members.find((member) => member.signPub === signPub)?.name : undefined;

  return (
    <div className="device-trust">
      <p className="device-trust__meta">
        <span>{t`기기 ${ledger.members.length}대`}</span>
        <span>{t`뺀 기기 ${ledger.revoked.length}대`}</span>
        <span>{t`기록 ${ledger.recordCount}개`}</span>
        {ledger.meshId && (
          <span>
            {t("목록 ID")} <code>{ledger.meshId}</code>
          </span>
        )}
      </p>
      <ul className="device-trust__members">
        {ledger.members.map((member) => {
          const admitter = nameOf(member.admitter);
          return (
            <li key={member.signPub}>
              <span className="device-trust__member">
                <strong>
                  {member.name}
                  {member.isSelf ? ` · ${t("이 Mac")}` : ""}
                </strong>
                <small>
                  {t("보안 확인 코드")} <code>{shortFingerprint(member.fingerprint)}</code>
                  {admitter ? ` · ${t`${admitter}이(가) 추가함`}` : ""}
                </small>
              </span>
              {!member.isSelf && (
                <span className="device-trust__actions">
                  <button
                    type="button"
                    className="button-secondary"
                    disabled={pending}
                    onClick={() =>
                      void run(`revoke:${member.signPub}`, () =>
                        bridge.revokeMeshMember({ signPub: member.signPub, reason: "revoke" }),
                      )
                    }
                  >
                    {t("기기 빼기")} <small className="device-term">revoke</small>
                  </button>
                  <button
                    type="button"
                    className="button-secondary"
                    title={t("이 기기가 추가한 기기도 함께 뺍니다.")}
                    disabled={pending}
                    onClick={() =>
                      void run(`comp:${member.signPub}`, () =>
                        bridge.revokeMeshMember({ signPub: member.signPub, reason: "compromised" }),
                      )
                    }
                  >
                    <ShieldAlert size={13} aria-hidden="true" /> {t("분실·유출로 빼기")}{" "}
                    <small className="device-term">--compromised</small>
                  </button>
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <p className="device-trust__hint">
        {t("분실·유출로 빼면 그 기기가 추가한 기기도 함께 빠집니다.")}
      </p>
      <div className="device-trust__actions">
        <button
          type="button"
          className="button-secondary"
          disabled={pending}
          onClick={() =>
            void run("export-mesh", async () => {
              await copy("mesh-records", await bridge.exportMeshRecords());
            })
          }
        >
          {copied === "mesh-records" ? t("기록을 복사했습니다") : t("기록 내보내기 (JSON 복사)")}
        </button>
        <button
          type="button"
          className="button-secondary"
          disabled={pending}
          onClick={() => void run("leave-mesh", () => bridge.leaveMesh())}
        >
          {t("이 Mac을 목록에서 빼고 초기화")} <small className="device-term">leave</small>
        </button>
      </div>
      <label className="device-field">
        <span>{t("다른 컴퓨터의 기록 합치기 (JSON 붙여넣기)")}</span>
        <span className="device-field__row">
          <input
            type="text"
            placeholder='[{"body":"...","sig":"..."}]'
            value={mergeDraft}
            onChange={(event) => setMergeDraft(event.target.value)}
          />
          <button
            type="button"
            className="button-secondary"
            disabled={pending || !mergeDraft.trim()}
            onClick={() =>
              void run("merge-mesh", async () => {
                const merged = await bridge.mergeMeshRecords(mergeDraft.trim());
                setMergeNote(t`기록 ${merged.added}개를 확인하고 합쳤습니다.`);
                setMergeDraft("");
                return merged.state;
              })
            }
          >
            {t("합치기")}
          </button>
        </span>
      </label>
      {mergeNote && <p className="device-trust__hint">{mergeNote}</p>}
      {copyError && (
        <p className="remote-alert" role="alert">
          <CircleAlert size={15} />
          <span>{copyError}</span>
        </p>
      )}
    </div>
  );
}

/**
 * The relay server address this Mac goes on the relay with. Blank means the default
 * when there is one; with no default there is nothing to fall back on, and the
 * placeholder shows the shape of an address instead.
 */
export function RelayAddressField({ mesh, labelledBy }: { mesh: MeshConnections; labelledBy?: string }) {
  const state = mesh.state;
  const hasDefault = Boolean(state?.defaultRelayUrl.trim());
  return (
    <span className="device-field__row">
      <input
        type="text"
        aria-label={labelledBy ? undefined : t("중계 서버 주소")}
        aria-labelledby={labelledBy}
        value={mesh.relayDraft}
        placeholder={hasDefault ? t("비워 두면 기본 중계 서버") : "wss://relay.example.com"}
        spellCheck={false}
        onChange={(event) => mesh.setRelayDraft(event.target.value)}
      />
      <button
        type="button"
        className="button-secondary"
        disabled={mesh.busy !== null || !state || (!mesh.relayDraft.trim() && !hasDefault)}
        onClick={() => void mesh.saveRelay()}
      >
        {mesh.busy === "relay-save" ? t("적용 중…") : t("적용")}
      </button>
    </span>
  );
}
