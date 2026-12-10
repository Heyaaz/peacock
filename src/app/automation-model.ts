import { AUTOMATION_FAILURE_LIMIT } from "../../shared/automation-fatigue";
import type { AutomationDisabledReason, AutomationStepLimit } from "../../shared/automation-ipc";
import { t } from "../i18n";

/** Why the app switched an automation off, in a sentence for the list and the inbox. */
export function disabledReasonText(reason: AutomationDisabledReason): string {
  switch (reason) {
    case "consecutive-failures":
      return t`${AUTOMATION_FAILURE_LIMIT}번 연속 실패해 껐습니다`;
  }
}

/** The step ceiling of an automation, and when the GJC CLI cannot enforce it, that it cannot. */
export function stepLimitText(limit: AutomationStepLimit): string {
  return limit.enforced
    ? t`스텝 상한 ${limit.max}`
    : t`스텝 상한 ${limit.max} · 상한 미지원`;
}
