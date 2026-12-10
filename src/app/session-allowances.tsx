import { ShieldCheck } from "lucide-react";
import type { SessionAllowance } from "../../shared/agent-contract";
import { t, useLanguage } from "../i18n";
import { describeAllowance } from "./session-allowance-words";

export interface SessionAllowancesLineProps {
  allowances: readonly SessionAllowance[];
  /**
   * Takes every allowance back. Given only where the runtime can: omp keeps what it was
   * allowed and has no call to withdraw it, so there the line says what was answered and
   * offers no way to undo it from here.
   */
  onTurnOff?: () => void;
}

/**
 * One line above the composer naming what the person allowed for this session on
 * approval cards, as Peacock recorded the answers. Nothing when nothing was allowed.
 */
export function SessionAllowancesLine({ allowances, onTurnOff }: SessionAllowancesLineProps) {
  useLanguage();
  if (allowances.length === 0) return null;
  return (
    <div
      className="session-allowances"
      role="status"
      title={onTurnOff ? undefined : t("에이전트가 허용을 기억하고 있어 여기서는 끌 수 없습니다.")}
    >
      <ShieldCheck size={14} aria-hidden="true" />
      <span>
        {t("이 세션에서 허용됨")}: {allowances.map(describeAllowance).join(", ")}
      </span>
      {onTurnOff && (
        <button type="button" className="session-allowances-off" onClick={onTurnOff}>
          {t("끄기")}
        </button>
      )}
    </div>
  );
}
