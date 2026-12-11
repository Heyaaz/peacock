import type { AgentKindId } from "../../shared/agent-contract";
import type { ModelUsageProviderId, ModelUsageSource } from "../../shared/model-usage";
import { t } from "../i18n";
import { liveWindow, resetCountdown, shownRows, usageLevel } from "./usage-footer";
import { windowLabel } from "./usage-window";

/**
 * The provider whose limits an agent's session runs against, for the agents the rail meters.
 * GJC, omp and a shell have no limit of their own to read here.
 */
export function usageProviderOf(agentKind: AgentKindId | undefined): ModelUsageProviderId | undefined {
  return agentKind === "claude" || agentKind === "codex" || agentKind === "antigravity" ? agentKind : undefined;
}

export interface LimitNote {
  /** "5시간", "주간", or a model's name. */
  window: string;
  /** Left of that window, rounded as the rail's card rounds it. */
  percent: number;
  /** "1시간 20분"; empty when the provider named no reset time. */
  resetIn: string;
}

/**
 * The window of a provider that is about to run out, or nothing while every one has room: the
 * tightest of the five-hour and weekly windows once it has a fifth or less left, as the ring
 * turns red. A model's own limit (Claude's Fable) says nothing about the model this session
 * runs, so it counts only for a provider that names no other.
 */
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

/** "Claude 5시간 한도 14% 남음 · 1시간 20분 뒤 초기화" */
export function limitNoteText(source: ModelUsageSource, note: LimitNote): string {
  const left = t`${source.label} ${note.window} 한도 ${note.percent}% 남음`;
  if (!note.resetIn) return left;
  const reset = t`${note.resetIn} 뒤 초기화`;
  return `${left} · ${reset}`;
}
