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

export const GJC_STEP_LIMIT_ENFORCED: boolean = false

export const AUTOMATION_LAST_STEP_NOTICE =
  '마지막 스텝에서는 도구 없이 지금 가진 걸로 결과를 먼저, 못 한 것과 이유를 이어서 답하라.'

export function isValidMaxSteps(value: unknown): value is number {
  return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= AUTOMATION_MAX_STEPS_CEILING
}

export function resolveMaxSteps(value: number | undefined): number {
  return isValidMaxSteps(value) ? value : AUTOMATION_DEFAULT_MAX_STEPS
}

export function withLastStepNotice(prompt: string): string {
  return `${prompt.trimEnd()}\n\n${AUTOMATION_LAST_STEP_NOTICE}`
}

export function stepLimitOf(maxSteps: number | undefined): AutomationStepLimit {
  return { max: resolveMaxSteps(maxSteps), enforced: GJC_STEP_LIMIT_ENFORCED }
}
