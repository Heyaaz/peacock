import { X } from "lucide-react";
import type { RejectedFile } from "../composer-attach";
import { t } from "../i18n";

/**
 * One line per file that did not attach, with its reason, and one button to clear the list.
 *
 * Not a single message for the batch: two bad files dropped together are two problems, and folding
 * them into one sentence (or letting the second reason overwrite the first) leaves the person
 * unable to tell which file failed for what. A refusal has no natural end of its own -- an
 * attachment leaves when it is sent or removed, a refusal never was one -- so the list can always
 * be dismissed, and sending clears it too.
 */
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
