import { Check, CircleAlert, Copy, ExternalLink, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { remotePermissionLabel, type RemoteAccessState, type RemotePermission } from "../../shared/remote-protocol";
import { t } from "../i18n";
import { expiryLabel, expiryRemaining, remoteAddress, useCopyFeedback, useNow } from "./remote-access";

/**
 * Remote access over Tailscale, as the 기기 연결 page draws it: the part a phone uses.
 *
 * The page asks two separate questions of it: can this Mac be reached at all (the
 * switch under 이 Mac 설정, the Tailscale status), and which devices are allowed in (the
 * phones on the connection map). Each piece renders straight from its props, so the
 * page can put it where the user looks for it, and the loading, error, disabled, and
 * paired states can be rendered without an Electron bridge. The state behind them is
 * `useRemoteAccess` (remote-access.ts).
 */

/**
 * An on/off control that reads as one: a real switch, never a squeezed button label.
 * Both of this Mac's doors (Tailscale and the relay server) use it.
 */
export function ConnectionSwitch({
  checked,
  disabled,
  loading = false,
  labelledBy,
  onToggle,
  name,
}: {
  checked: boolean;
  disabled: boolean;
  /** No state yet: the switch says so instead of inventing "off". */
  loading?: boolean;
  labelledBy: string;
  onToggle: () => void;
  /** A stable hook for the smoke scripts (`data-switch`). */
  name?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      className={`remote-switch${checked ? " is-on" : ""}`}
      disabled={disabled || loading}
      data-switch={name}
      onClick={onToggle}
    >
      <span className="remote-switch__track" aria-hidden="true">
        <span className="remote-switch__thumb" />
      </span>
      <span className="remote-switch__state">
        {loading ? t("불러오는 중") : checked ? t("켜짐") : t("꺼짐")}
      </span>
    </button>
  );
}

/** Loading, a failed read, and the host's own error, above whatever shows the state. */
export function RemoteAccessAlerts({ state, error }: { state: RemoteAccessState | null; error: string }) {
  return (
    <>
      {error && (
        <p className="remote-alert" role="alert">
          <CircleAlert size={15} />
          <span>{error}</span>
        </p>
      )}
      {state?.error && (
        <p className="remote-alert" role="alert">
          <CircleAlert size={15} />
          <span>{state.error}</span>
        </p>
      )}
      {!state && !error && (
        <p className="remote-alert remote-alert--pending" role="status">
          <span className="mini-spinner" aria-hidden="true" />
          <span>{t("원격 접속 상태를 불러오는 중입니다.")}</span>
        </p>
      )}
    </>
  );
}

/** Tailscale's state, the address a phone opens, and who can open it without a code. */
export function RemoteAccessStatus({
  state,
  busy,
  onRefresh,
}: {
  state: RemoteAccessState;
  busy: boolean;
  onRefresh: () => void;
}) {
  const { copied, copyError, copy } = useCopyFeedback();
  const tailscale = state.tailscale;
  const address = remoteAddress(state);
  const statusTone = !tailscale.installed ? "is-off" : tailscale.connected ? "is-on" : "is-warn";
  const statusTitle = !tailscale.installed
    ? t("Tailscale이 설치되어 있지 않습니다")
    : tailscale.connected
      ? t`Tailscale 연결됨${tailscale.version ? ` · ${tailscale.version}` : ""}`
      : t("Tailscale에 연결되어 있지 않습니다");

  return (
    <div className="remote-status">
      <div className="remote-card__head">
        <div className="remote-status__line">
          <span className={`remote-status__dot ${statusTone}`} aria-hidden="true" />
          <span className="remote-status__text">
            <strong>{statusTitle}</strong>
            {/* The fallback says the check failed, which a connected Tailscale plainly did not. */}
            {(tailscale.detail || !tailscale.connected) && (
              <small>{tailscale.detail || t("Tailscale 상태를 확인하지 못했습니다.")}</small>
            )}
          </span>
        </div>
        <button
          type="button"
          className="remote-icon-button"
          title={t("상태 다시 확인")}
          aria-label={t("상태 다시 확인")}
          disabled={busy}
          onClick={onRefresh}
        >
          <RefreshCw size={14} />
        </button>
      </div>
      <div className="remote-address">
        <span className={`remote-address__value${address ? "" : " is-empty"}`}>
          {address || t("아직 접속 주소가 없습니다")}
        </span>
        {address && (
          <span className="remote-address__actions">
            <button
              type="button"
              className={`remote-icon-button${copied === "address" ? " is-done" : ""}`}
              title={t("주소 복사")}
              aria-label={t("주소 복사")}
              onClick={() => void copy("address", address)}
            >
              {copied === "address" ? <Check size={14} /> : <Copy size={14} />}
            </button>
            <a
              className="remote-icon-button"
              href={address}
              target="_blank"
              rel="noreferrer"
              title={t("주소 열기")}
              aria-label={t("주소 열기")}
            >
              <ExternalLink size={14} />
            </a>
          </span>
        )}
      </div>
      <ul className="remote-guidance">
        <li>
          <strong>{t("같은 Tailscale 계정")}</strong>
          <span>{t("위 주소를 열면 바로 연결됩니다.")}</span>
        </li>
        <li>
          <strong>{t("다른 계정·기기")}</strong>
          <span>{t("연결 코드를 입력하거나 QR을 스캔하세요.")}</span>
        </li>
      </ul>
      {state.enabled && !state.running && (
        <p className="remote-alert remote-alert--warning" role="status">
          <CircleAlert size={15} />
          <span>{t("원격 접속이 켜져 있지만 서버가 실행되지 않았습니다.")}</span>
        </p>
      )}
      {copyError && (
        <p className="remote-alert" role="alert">
          <CircleAlert size={15} />
          <span>{copyError}</span>
        </p>
      )}
    </div>
  );
}

/** The view-only and control codes, the live one with its time left, and its QR. */
export function RemotePairingCodes({
  state,
  busy,
  qr,
  onIssue,
  onClear,
}: {
  state: RemoteAccessState;
  busy: boolean;
  qr: string;
  onIssue: (permission: RemotePermission) => void;
  onClear: () => void;
}) {
  const { copied, copyError, copy } = useCopyFeedback();
  const now = useNow(state.pairing ? 15_000 : null);
  const pairing = state.pairing;
  const pairingExpired = pairing !== null && expiryRemaining(pairing.expiresAt, now) <= 0;

  return (
    <div className="remote-pairing">
      <p>
        {t("코드는 5분 동안 한 번만 사용할 수 있습니다. 코드를 만든 뒤 휴대폰에서 입력하거나 QR을 스캔하세요.")}
      </p>
      <div className="remote-pairing__actions">
        <button
          type="button"
          className="button-secondary"
          disabled={busy || !state.enabled}
          onClick={() => onIssue("view")}
        >
          <Plus size={14} /> {t("보기 전용 코드")}
        </button>
        <button
          type="button"
          className="button-primary"
          disabled={busy || !state.enabled}
          onClick={() => onIssue("control")}
        >
          <ShieldCheck size={14} /> {t("조작 가능 코드")}
        </button>
      </div>
      {pairing && (
        <div className={`remote-code${pairingExpired ? " is-expired" : ""}`}>
          <span className="remote-code__value">
            <code>{pairing.code}</code>
            <small>{`${t(remotePermissionLabel(pairing.permission))} · ${expiryLabel(pairing.expiresAt, now)}`}</small>
          </span>
          <span className="remote-code__actions">
            <button
              type="button"
              className={`remote-icon-button${copied === "code" ? " is-done" : ""}`}
              title={t("연결 코드 복사")}
              aria-label={t("연결 코드 복사")}
              onClick={() => void copy("code", pairing.code)}
            >
              {copied === "code" ? <Check size={14} /> : <Copy size={14} />}
            </button>
            <button
              type="button"
              className="remote-icon-button remote-icon-button--danger"
              title={t("연결 코드 취소")}
              aria-label={t("연결 코드 취소")}
              disabled={busy}
              onClick={onClear}
            >
              <Trash2 size={14} />
            </button>
          </span>
        </div>
      )}
      {pairing && pairingExpired && (
        <p className="remote-hint">{t("코드가 만료되었습니다. 위에서 새 코드를 만들어 주세요.")}</p>
      )}
      {pairing && !pairingExpired && qr && (
        <div
          className="remote-qr"
          role="img"
          aria-label={t("기기 연결 QR 코드")}
          dangerouslySetInnerHTML={{ __html: qr }}
        />
      )}
      {copyError && (
        <p className="remote-alert" role="alert">
          <CircleAlert size={15} />
          <span>{copyError}</span>
        </p>
      )}
    </div>
  );
}

/** The loopback port Serve forwards to: reachable, but out of the way. */
export function RemotePortField({
  state,
  busy,
  portDraft,
  onEdit,
  onApply,
}: {
  state: RemoteAccessState;
  busy: boolean;
  portDraft: string;
  onEdit: (value: string) => void;
  onApply: () => void;
}) {
  return (
    <div className="remote-advanced__body">
      <span className="remote-advanced__text">
        <strong>{t("포트")}</strong>
        <small>{t("호스트의 loopback 포트입니다. Tailscale Serve가 이 포트로 연결합니다.")}</small>
      </span>
      <span className="remote-port">
        <input
          value={portDraft}
          inputMode="numeric"
          aria-label={t("원격 접속 포트")}
          placeholder="8791"
          onChange={(event) => onEdit(event.target.value)}
        />
        <button
          type="button"
          className="button-secondary"
          disabled={busy || portDraft === String(state.port)}
          onClick={onApply}
        >
          {t("적용")}
        </button>
      </span>
    </div>
  );
}
