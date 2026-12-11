import { X } from "lucide-react";
import { t } from "../i18n";
import { noticeRole, type AppNoticeKind, type ToastPlacement } from "./app-notices";

function AppToast({ kind, message, onDismiss }: { kind: AppNoticeKind; message: string; onDismiss: () => void }) {
  return (
    <div className={`app-toast app-toast--${kind}`} role={noticeRole(kind)}>
      <span className="app-toast__message">{message}</span>
      <button type="button" className="app-toast__close" aria-label={t("이 알림 닫기")} title={t("이 알림 닫기")} onClick={onDismiss}>
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * The notices in the column the person is working in: the error that is waiting to be read, over
 * the announcement that is about to go. Each has the button that closes it.
 *
 * Its classes are `app-toast…`, apart from the crash screen's `app-error…` (app-error-boundary.tsx):
 * two screens sharing one class name had each other's styles.
 */
export function AppToasts({
  placement,
  error,
  notice,
  onDismissError,
  onDismissNotice,
}: {
  /** Where in the window they are drawn; see `ToastPlacement`. */
  placement: ToastPlacement;
  /** What went wrong; stays until it is closed. Empty for none. */
  error: string;
  /** What the app wants to mention; goes by itself. Empty for none. */
  notice: string;
  onDismissError: () => void;
  onDismissNotice: () => void;
}) {
  if (!error && !notice) return null;
  return (
    <div className={`app-toasts app-toasts--${placement}`}>
      {error && <AppToast kind="error" message={error} onDismiss={onDismissError} />}
      {notice && <AppToast kind="info" message={notice} onDismiss={onDismissNotice} />}
    </div>
  );
}
