import { CloudOff } from "lucide-react";
import { t } from "../i18n";
import type { MachineConnectionNotice } from "./machine-connection";

export function MachineConnectionBanner({
  notice,
  onReconnect,
}: {
  notice: MachineConnectionNotice;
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
