import type { ModelUsageWindow } from "../../shared/model-usage";
import { t } from "../i18n";

export function windowLabel(window: ModelUsageWindow): string {
  if (window.kind === "five_hour") return t("5시간");
  if (window.kind === "weekly") return t("주간");
  return window.label ?? t("모델");
}
