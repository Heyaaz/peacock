import { Repeat2 } from "lucide-react";
import { t, useLanguage } from "../i18n";
import type { RepeatedCall } from "./repeated-calls";

/**
 * Beside the turn's status line while the agent repeats one call with one result: stop the turn,
 * or tell it which way to go. Nothing is stopped for the user, because a terminal agent's turn is
 * not Peacock's to end. A button the session cannot honor (no cancel, a view-only device) is left out.
 */
export function RepeatedCallChip({
  repeat,
  onStop,
  onSteer,
}: {
  repeat: RepeatedCall;
  onStop?: () => void;
  onSteer?: () => void;
}) {
  useLanguage();
  return (
    <div className="repeat-call-chip" role="status" title={`${repeat.tool}: ${repeat.summary}`}>
      <Repeat2 size={12} aria-hidden="true" />
      <span className="repeat-call-chip-text">{t("같은 호출을 반복 중")}</span>
      <span className="repeat-call-chip-meta">{t`${repeat.tool} ${repeat.count}회 연속`}</span>
      {onStop && (
        <button type="button" className="repeat-call-chip-action repeat-call-chip-action--stop" onClick={onStop}>
          {t("중단")}
        </button>
      )}
      {onSteer && (
        <button type="button" className="repeat-call-chip-action" onClick={onSteer}>
          {t("방향 알려주기")}
        </button>
      )}
    </div>
  );
}
