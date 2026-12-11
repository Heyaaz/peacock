import type { ModelUsageWindow } from "../../shared/model-usage";
import { t } from "../i18n";

/** What a window is called wherever it is shown: the card's bar, a ring's label, the line under the composer. */
export function windowLabel(window: ModelUsageWindow): string {
  if (window.kind === "five_hour") return t("5시간");
  if (window.kind === "weekly") return t("주간");
  return window.label ?? t("모델");
}
