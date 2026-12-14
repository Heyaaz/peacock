import { AUTOMATION_FAILURE_LIMIT } from "../../shared/automation-fatigue";
import type {
  Automation,
  AutomationDisabledReason,
  AutomationRun,
  AutomationStepLimit,
} from "../../shared/automation-ipc";
import { locale, t } from "../i18n";

export function disabledReasonText(reason: AutomationDisabledReason): string {
  switch (reason) {
    case "consecutive-failures":
      return t`${AUTOMATION_FAILURE_LIMIT}번 연속 실패해 껐습니다`;
  }
}

export function stepLimitText(limit: AutomationStepLimit): string {
  return limit.enforced
    ? t`스텝 상한 ${limit.max}`
    : t`스텝 상한 ${limit.max} · 상한 미지원`;
}

export const AUTOMATION_RUN_STALE_MS = 60 * 60 * 1000;

/*
 * rowFact, band and sortedAutomations follow OpenBot's routine list (rowFact, band
 * and sortedRows in app/src/lib/routines/by-bot.ts, and "One list" in
 * docs/routines.md; CopilotKit/openbot, MIT).
 */

export type AutomationFactKind =
  | "running"
  | "failed"
  | "disabled"
  | "off"
  | "next"
  | "no-start";

export type AutomationFactTone = "running" | "warning" | "muted" | "normal";

export interface AutomationFact {
  kind: AutomationFactKind;
  text: string;
  tone: AutomationFactTone;
}

function runsOf(
  automation: Automation,
  runs: readonly AutomationRun[],
): AutomationRun[] {
  return runs.filter((run) => run.automationId === automation.id);
}

function isRunning(own: readonly AutomationRun[], now: number): boolean {
  return own.some((run) => {
    if (run.status !== "running") return false;
    const started = Date.parse(run.startedAt);
    return Number.isFinite(started) && now - started < AUTOMATION_RUN_STALE_MS;
  });
}

function lastFinished(own: readonly AutomationRun[]): AutomationRun | undefined {
  let latest: AutomationRun | undefined;
  for (const run of own) {
    if (run.status !== "completed" && run.status !== "failed") continue;
    if (!latest || run.startedAt.localeCompare(latest.startedAt) > 0)
      latest = run;
  }
  return latest;
}

function warning(
  automation: Automation,
  own: readonly AutomationRun[],
): { kind: "failed" | "disabled"; text: string } | null {
  if (automation.disabledReason)
    return { kind: "disabled", text: disabledReasonText(automation.disabledReason) };
  if (lastFinished(own)?.status === "failed")
    return { kind: "failed", text: t("지난번 실행 실패") };
  return null;
}

function nextRunAt(automation: Automation): number | null {
  if (!automation.enabled || !automation.nextRunAt) return null;
  const at = Date.parse(automation.nextRunAt);
  return Number.isFinite(at) ? at : null;
}

function defaultTimeFormat(iso: string): string {
  return new Date(iso).toLocaleString(locale(), {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function rowFact(
  automation: Automation,
  runs: readonly AutomationRun[],
  now: number,
  formatTime: (iso: string) => string = defaultTimeFormat,
): AutomationFact {
  const own = runsOf(automation, runs);
  if (isRunning(own, now))
    return { kind: "running", text: t("실행 중"), tone: "running" };
  const problem = warning(automation, own);
  if (problem) return { ...problem, tone: "warning" };
  if (!automation.enabled) return { kind: "off", text: t("꺼짐"), tone: "muted" };
  if (nextRunAt(automation) === null || !automation.nextRunAt)
    return { kind: "no-start", text: t("예약 없음"), tone: "normal" };
  return {
    kind: "next",
    text: t`다음 실행 ${formatTime(automation.nextRunAt)}`,
    tone: "normal",
  };
}

export function band(
  automation: Automation,
  runs: readonly AutomationRun[],
  now: number,
): 0 | 1 | 2 | 3 | 4 {
  const own = runsOf(automation, runs);
  if (isRunning(own, now)) return 0;
  if (warning(automation, own)) return 1;
  if (!automation.enabled) return 4;
  return nextRunAt(automation) === null ? 3 : 2;
}

export function sortedAutomations(
  automations: readonly Automation[],
  runs: readonly AutomationRun[],
  now: number,
): Automation[] {
  return automations
    .map((automation, index) => ({
      automation,
      index,
      band: band(automation, runs, now),
      start: nextRunAt(automation),
    }))
    .sort(
      (a, b) =>
        a.band - b.band ||
        (a.band === 2 ? (a.start ?? 0) - (b.start ?? 0) : 0) ||
        a.index - b.index,
    )
    .map(({ automation }) => automation);
}
