import { X } from "lucide-react";
import type { RejectedFile } from "../composer-attach";
import { t } from "../i18n";

export function RejectedFiles({
  rejected,
  onDismiss,
}: {
  rejected: readonly RejectedFile[];
  onDismiss: () => void;
}) {
  if (rejected.length === 0) return null;
  return (
    <div className="composer-rejected" role="alert">
      <ul>
        {rejected.map((file) => (
          <li key={file.id}>
            <span className="composer-rejected-name" title={file.name}>
              {file.name}
            </span>
            <span className="composer-rejected-colon">: </span>
            <span className="composer-rejected-reason">{file.reason}</span>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="composer-rejected-dismiss"
        aria-label={
          rejected.length === 1
            ? t("이 알림 닫기")
            : t`첨부하지 못한 파일 알림 ${rejected.length}개 닫기`
        }
        onClick={onDismiss}
      >
        <X size={13} />
      </button>
    </div>
  );
}
