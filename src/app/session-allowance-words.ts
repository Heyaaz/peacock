import type { SessionAllowance } from "../../shared/agent-contract";
import { t } from "../i18n";
import { toolDisplayName } from "./format";

/** One allowance as a few words: the folder it covers, or the tool and what of it. */
export function describeAllowance(allowance: SessionAllowance): string {
  const tool = toolDisplayName(allowance.tool);
  if (allowance.scope === "folder") return t`폴더 ${allowance.target ?? ""}`;
  if (allowance.scope === "target") return allowance.files ? t`파일 (${tool})` : t`같은 대상 (${tool})`;
  return t`${tool} 도구 전체`;
}
