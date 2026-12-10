import { CloudOff } from "lucide-react";
import { t } from "../i18n";
import type { MachineConnectionNotice } from "./machine-connection";

/**
 * One line above the workspace saying the remote machine the screen belongs to cannot be reached.
 *
 * It is the update button's shape (a tinted row, an icon, one line of 12px text) so it reads as the
 * app's own. The screens under it wait for the machine and say nothing of their own failures; they
 * fill in once it answers, and the line goes with them.
 */
export function MachineConnectionBanner({
  notice,
  onReconnect,
}: {
  notice: MachineConnectionNotice;
  /** Asks the machine to connect now. Offered only while nothing is already connecting. */
  onReconnect?: () => void;
}) {
  const said = notice.reconnecting
    ? t`${notice.machineName}에 연결할 수 없습니다 · 다시 연결 중`
    : t`${notice.machineName}에 연결할 수 없습니다`;
  return (
    <div className="connection-banner" role="status" title={notice.detail}>
      <CloudOff size={16} aria-hidden="true" />
      <span className="connection-banner__text">{said}</span>
      {!notice.reconnecting && onReconnect && (
        <button type="button" className="connection-banner__retry" onClick={onReconnect}>
          {t("다시 연결")}
        </button>
      )}
    </div>
  );
}
