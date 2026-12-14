import type { AgentKindId } from "../../shared/agent-contract";
import type { AgentControlPreferences } from "../backend/types";
import { t } from "../i18n";

export const SETTINGS_AGENTS = ["claude", "omp", "codex", "antigravity", "gjc"] as const satisfies readonly AgentKindId[];
export type SettingsAgent = (typeof SETTINGS_AGENTS)[number];

export function gjcApprovalLabel(value: AgentControlPreferences["permissionHandling"]): string {
  if (value === "auto") return t("GJC 스마트 정책");
  if (value === "always-allow") return t("항상 허용");
  return t("명령 실행만 확인");
}
