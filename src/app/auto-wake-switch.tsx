import { t } from "../i18n";
import { useAutoWake, type AutoWakeTarget } from "./use-auto-wake";

export function AutoWakeMenuItem(target: AutoWakeTarget) {
  const { enabled, saving, change } = useAutoWake(target);
  return (
    <label className="session-context-menu__switch">
      <input
        type="checkbox"
        role="switch"
        checked={enabled}
        disabled={saving}
        onChange={(event) => void change(event.target.checked)}
      />
      <span>{t("일꾼이 끝나면 자동으로 이어가기")}</span>
    </label>
  );
}
