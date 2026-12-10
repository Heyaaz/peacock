import type { AutomationFailureReport, AutomationRun } from './automation-ipc.js'

/**
 * The fatigue rule for automations: is this one still worth running?
 *
 * Follows OpenBot's routines ("The fatigue rule" in docs/routines.md, CopilotKit/openbot, MIT).
 * Only the first failure after a success is reported. Ten failures in a row switch
 * the automation off with one last report, and switching it on again starts the
 * count over. It is not a retry policy: an expired token fails the same way every
 * night, and no retry of one night's run fixes that.
 */
export const AUTOMATION_FAILURE_LIMIT = 10

export interface AutomationFatigue {
  /** The count to store once this run has finished. */
  consecutiveFailures: number
  /** Present for a failed run only. */
  report?: AutomationFailureReport
  /** True when this failure reaches the limit on an automation that is still on. */
  disable: boolean
}

function failuresBefore(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * Applies one finished run to an automation's failure count.
 *
 * A success clears the count. A failure on an automation that is already off
 * (a manual run of one the user paused) is counted but never switches anything.
 */
export function applyRunOutcome(
  previous: { consecutiveFailures?: number; enabled: boolean },
  outcome: 'completed' | 'failed',
  limit: number = AUTOMATION_FAILURE_LIMIT,
): AutomationFatigue {
  if (outcome === 'completed') return { consecutiveFailures: 0, disable: false }
  const consecutiveFailures = failuresBefore(previous.consecutiveFailures) + 1
  const disable = previous.enabled && consecutiveFailures >= limit
  return {
    consecutiveFailures,
    disable,
    report: disable ? 'disabled' : consecutiveFailures === 1 ? 'first' : 'repeat',
  }
}

/**
 * Whether a finished run belongs in the inbox. A run recorded before the rule
 * has no report and is shown, as it always was.
 */
export function reachesInbox(run: Pick<AutomationRun, 'status' | 'failureReport'>): boolean {
  return run.status !== 'failed' || run.failureReport !== 'repeat'
}
