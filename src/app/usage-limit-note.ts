import type { AgentKindId } from "../../shared/agent-contract";
import type { ModelUsageProviderId, ModelUsageSource } from "../../shared/model-usage";
import { t } from "../i18n";
import { liveWindow, resetCountdown, shownRows, usageLevel } from "./usage-footer";
import { windowLabel } from "./usage-window";

export function usageProviderOf(agentKind: AgentKindId | undefined): ModelUsageProviderId | undefined {
  return agentKind === "claude" || agentKind === "codex" || agentKind === "antigravity" ? agentKind : undefined;
}

export interface LimitNote {
  window: string;
  percent: number;
  resetIn: string;
}

export function limitNote(source: ModelUsageSource, now: number): LimitNote | undefined {
  const windows = shownRows(source)
    .flatMap((row) => row.windows)
    .map((window) => liveWindow(window, now));
  const general = windows.filter((window) => window.kind !== "scoped");
  let tightest: (typeof windows)[number] | undefined;
  for (const window of general.length > 0 ? general : windows) {
    if (!tightest || window.remainingPercent < tightest.remainingPercent) tightest = window;
  }
  if (!tightest || usageLevel(tightest.remainingPercent) !== "low") return undefined;
  return {
    window: windowLabel(tightest),
    percent: Math.round(Math.max(0, Math.min(100, tightest.remainingPercent))),
    resetIn: resetCountdown(tightest.resetsAt, now),
  };
}

export function limitNoteText(source: ModelUsageSource, note: LimitNote): string {
  const left = t`${source.label} ${note.window} 한도 ${note.percent}% 남음`;
  if (!note.resetIn) return left;
  const reset = t`${note.resetIn} 뒤 초기화`;
  return `${left} · ${reset}`;
}
