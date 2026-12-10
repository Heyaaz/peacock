import { AUTOMATION_FAILURE_LIMIT } from "../../shared/automation-fatigue";
import type { AutomationDisabledReason } from "../../shared/automation-ipc";
import { t } from "../i18n";

/** Why the app switched an automation off, in a sentence for the list and the inbox. */
export function disabledReasonText(reason: AutomationDisabledReason): string {
  switch (reason) {
    case "consecutive-failures":
      return t`${AUTOMATION_FAILURE_LIMIT}번 연속 실패해 껐습니다`;
  }
}
