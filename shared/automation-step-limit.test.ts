import { describe, expect, it } from 'vitest'
import {
  AUTOMATION_DEFAULT_MAX_STEPS,
  AUTOMATION_LAST_STEP_NOTICE,
  AUTOMATION_MAX_STEPS_CEILING,
  GJC_STEP_LIMIT_ENFORCED,
  isValidMaxSteps,
  resolveMaxSteps,
  stepLimitOf,
  withLastStepNotice,
} from './automation-step-limit.js'

describe('automation step limit', () => {
  it('defaults to 100 steps and accepts a whole number up to the ceiling', () => {
    expect(AUTOMATION_DEFAULT_MAX_STEPS).toBe(100)
    expect(resolveMaxSteps(undefined)).toBe(100)
    expect(resolveMaxSteps(25)).toBe(25)
    expect(isValidMaxSteps(1)).toBe(true)
    expect(isValidMaxSteps(AUTOMATION_MAX_STEPS_CEILING)).toBe(true)
    for (const bad of [0, -3, 1.5, AUTOMATION_MAX_STEPS_CEILING + 1, Number.NaN, '10', null]) expect(isValidMaxSteps(bad)).toBe(false)
  })

  it('falls back to the default for a stored value that is no longer valid', () => {
    expect(resolveMaxSteps(0)).toBe(100)
    expect(resolveMaxSteps(Number.NaN)).toBe(100)
  })

  it('puts the last-step sentence at the end of the prompt on its own paragraph', () => {
    expect(withLastStepNotice('Review changes')).toBe(`Review changes\n\n${AUTOMATION_LAST_STEP_NOTICE}`)
    expect(withLastStepNotice('Review changes\n\n')).toBe(`Review changes\n\n${AUTOMATION_LAST_STEP_NOTICE}`)
    expect(AUTOMATION_LAST_STEP_NOTICE).toBe('마지막 스텝에서는 도구 없이 지금 가진 걸로 결과를 먼저, 못 한 것과 이유를 이어서 답하라.')
  })

  it('records the ceiling together with whether the CLI can enforce it', () => {
    expect(GJC_STEP_LIMIT_ENFORCED).toBe(false)
    expect(stepLimitOf(undefined)).toEqual({ max: 100, enforced: false })
    expect(stepLimitOf(12)).toEqual({ max: 12, enforced: false })
  })
})
