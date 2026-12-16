import { useEffect, useId, useRef } from "react";
import type { KeyboardEvent } from "react";
import { t } from "../i18n";
import "./confirm-dialog.css";

export interface ConfirmDialogProps {
  message: string;
  detail?: string;
  onAnswer: (confirmed: boolean) => void;
}

export function ConfirmDialog({ message, detail, onAnswer }: ConfirmDialogProps) {
  const titleId = useId();
  const detailId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    confirmRef.current?.focus();
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onAnswer(false);
      return;
    }
    if (event.key !== "Tab") return;
    event.preventDefault();
    const next = document.activeElement === confirmRef.current ? cancelRef.current : confirmRef.current;
    next?.focus();
  };

  return (
    <div className="confirm-dialog-backdrop" role="presentation" onMouseDown={() => onAnswer(false)}>
      <div
        className="confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={detail ? detailId : undefined}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <h2 id={titleId}>{message}</h2>
        {detail ? <p id={detailId}>{detail}</p> : null}
        <footer>
          <button ref={cancelRef} type="button" className="confirm-dialog__cancel" onClick={() => onAnswer(false)}>
            {t("취소")}
          </button>
          <button ref={confirmRef} type="button" className="confirm-dialog__confirm" onClick={() => onAnswer(true)}>
            {t("확인")}
          </button>
        </footer>
      </div>
    </div>
  );
}
