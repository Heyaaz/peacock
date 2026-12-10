import type { AutomationStepLimit } from './automation-ipc.js'

/**
 * The step ceiling of an unattended automation run (#245).
 *
 * Nobody watches a scheduled run, so one that cannot finish would spend model
 * usage until the timeout. OpenBot stops an unattended run after 100 steps and
 * gives its last step an answer with no tools (docs/routines.md "A run that stops
 * by itself" and shared/run-notices.ts, CopilotKit/openbot, MIT); the last-step
 * sentence below is that notice, adapted.
 */
export const AUTOMATION_DEFAULT_MAX_STEPS = 100
export const AUTOMATION_MAX_STEPS_CEILING = 1000

/**
 * Whether the GJC CLI can end a print run after a number of steps. It cannot:
 * gjc v0.22.3 has no --max-turns (or any other) option for it. Until it does, a
 * run is bounded by its timeout alone, and the limit is only recorded and shown.
 */
export const GJC_STEP_LIMIT_ENFORCED: boolean = false

/** Appended to every automation prompt. */
export const AUTOMATION_LAST_STEP_NOTICE =
  '마지막 스텝에서는 도구 없이 지금 가진 걸로 결과를 먼저, 못 한 것과 이유를 이어서 답하라.'

export function isValidMaxSteps(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= AUTOMATION_MAX_STEPS_CEILING
}

/** The ceiling an automation runs with: its own, or the default when it has none. */
export function resolveMaxSteps(value: number | undefined): number {
  return isValidMaxSteps(value) ? value : AUTOMATION_DEFAULT_MAX_STEPS
}

export function withLastStepNotice(prompt: string): string {
  return `${prompt.trimEnd()}\n\n${AUTOMATION_LAST_STEP_NOTICE}`
}

/** What a run records about its ceiling. */
export function stepLimitOf(maxSteps: number | undefined): AutomationStepLimit {
  return { max: resolveMaxSteps(maxSteps), enforced: GJC_STEP_LIMIT_ENFORCED }
}
