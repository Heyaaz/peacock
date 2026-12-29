import { ChevronDown, ChevronUp, Pencil, X } from "lucide-react";
import type { PendingRequest } from "../composer-utils";
import { t } from "../i18n";

export interface QueueChipProps {
  entry: PendingRequest;
  onPull: () => void;
  onDiscard: () => void;
  onSendNow?: () => void;
  onMoveUp?: () => void;
  onMoveDown?: () => void;
  reorderable?: boolean;
  disabled?: boolean;
  enterHint?: boolean;
  onDeliverNow?: () => void;
}

function EnterHint() {
  return (
    <kbd className="composer-queue-enter" title={t("입력창이 비어 있을 때 Enter를 누르면 지금 단계를 멈추고 바로 반영합니다")}
      aria-label={t("입력창이 비어 있을 때 Enter를 누르면 지금 단계를 멈추고 바로 반영합니다")}>↵ Enter</kbd>
  );
}

export function QueueChip({ entry, onPull, onDiscard, onSendNow, onMoveUp, onMoveDown, reorderable = false, disabled = false, enterHint = false, onDeliverNow }: QueueChipProps) {
  if (entry.delivered)
    return (
      <span className="composer-queue-item composer-queue-item--steer composer-queue-item--delivered"
        title={t("에이전트가 이 메시지를 읽으면 사라집니다")}>
        <em>{t("전달 대기")}</em>
        <span className="composer-queue-text">{entry.text}</span>
        {enterHint && <EnterHint />}
        {onDeliverNow && (
          <button type="button" className="composer-queue-send composer-queue-deliver" disabled={disabled}
            title={t("지금 단계를 멈추고 바로 반영합니다")} onClick={onDeliverNow}>{t("지금 반영")}</button>
        )}
      </span>
    );
  const missing = entry.missingAttachments ?? [];
  return (
    <span className={`composer-queue-item composer-queue-item--${entry.mode}${entry.blocked ? " composer-queue-item--blocked" : ""}`}>
      {reorderable && (
        <span className="composer-queue-reorder">
          <button type="button" disabled={disabled || !onMoveUp} aria-label={t("앞으로 옮기기")}
            onClick={onMoveUp}><ChevronUp size={12} /></button>
          <button type="button" disabled={disabled || !onMoveDown} aria-label={t("뒤로 옮기기")}
            onClick={onMoveDown}><ChevronDown size={12} /></button>
        </span>
      )}
      <button type="button" className="composer-queue-pull" onClick={onPull} disabled={disabled}
        title={missing.length > 0
          ? t`다시 첨부해야 합니다: ${missing.join(", ")}`
          : entry.blocked
            ? t("이미 처리됐을 수 있습니다. 대화 기록을 확인한 뒤 입력창으로 꺼내세요.")
            : undefined}>
        {missing.length > 0 ? <em>{t("첨부 필요")}</em>
          : entry.blocked ? <em>{t("확인 필요")}</em>
          : entry.held && <em>{t("보류")}</em>}
        <span className="composer-queue-text">{entry.text}</span>
      </button>
      <button
        type="button"
        className="composer-queue-discard"
        disabled={disabled}
        aria-label={t("대기 항목 버리기")}
        onClick={onDiscard}
      >
        <X size={10} />
      </button>
      {enterHint && <EnterHint />}
      {onSendNow && (
        <button type="button" className="composer-queue-send" disabled={disabled || entry.blocked}
          onClick={onSendNow}>{t("지금 보내기")}</button>
      )}
      <button type="button" className="composer-queue-edit" disabled={disabled}
        aria-label={t("대기 메시지 수정")} onClick={onPull}><Pencil size={12} /></button>
    </span>
  );
}

