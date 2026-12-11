import { ChevronRight } from "lucide-react";
import { memo } from "react";
import { t, useLanguage } from "../i18n";
import type { TurnFold } from "../transcript-utils";

export const NO_OPEN_FOLDS: ReadonlySet<string> = new Set();

function turnFoldLabel(minutes: number | null): string {
  if (minutes === null) return t("작업 내역");
  if (minutes < 1) return t("1분 안에 작업함");
  if (minutes < 60) return t`${minutes}분 동안 작업함`;
  return t`${Math.floor(minutes / 60)}시간 ${minutes % 60}분 동안 작업함`;
}

/** `1.3K tok`: a turn's token count, compact enough to sit beside its minutes. */
function tokenLabel(tokens: number): string {
  if (tokens < 1000) return `${tokens} tok`;
  const thousands = tokens / 1000;
  return `${thousands >= 10 ? Math.round(thousands) : Number(thousands.toFixed(1))}K tok`;
}

function moneyLabel(costUsd: number): string {
  return costUsd >= 1 ? `$${costUsd.toFixed(2)}` : `$${costUsd.toFixed(3)}`;
}

/** A finished turn's work between its prompt and final answer, as one line that opens it. */
export const TurnFoldRow = memo(function TurnFoldRow({
  fold,
  open,
  onToggle,
}: {
  fold: TurnFold;
  open: boolean;
  onToggle: (id: string, open: boolean) => void;
}) {
  useLanguage();
  const usage = [
    fold.tokens !== undefined ? tokenLabel(fold.tokens) : undefined,
    fold.costUsd !== undefined ? moneyLabel(fold.costUsd) : undefined,
  ]
    .filter((part): part is string => part !== undefined)
    .join(" · ");
  return (
    <div className={`transcript-entry turn-fold${open ? " is-open" : ""}`}>
      <button type="button" aria-expanded={open} onClick={() => onToggle(fold.id, !open)}>
        <ChevronRight size={13} aria-hidden="true" />
        <span>{turnFoldLabel(fold.minutes)}</span>
        {fold.failedCount > 0 && (
          <span className="turn-fold-failed">{t`실패 ${fold.failedCount}개`}</span>
        )}
        {fold.deniedCount > 0 && (
          <span className="turn-fold-denied">{t`거절 ${fold.deniedCount}개`}</span>
        )}
        {usage && <span className="turn-fold-usage">{usage}</span>}
      </button>
    </div>
  );
});
