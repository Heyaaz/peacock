import { describe, expect, it } from 'vitest'
import { AUTOMATION_FAILURE_LIMIT, applyRunOutcome, reachesInbox } from './automation-fatigue.js'

describe('automation fatigue rule', () => {
  it('reports the first failure after a success and keeps the next ones in the history', () => {
    expect(applyRunOutcome({ enabled: true }, 'failed')).toEqual({ consecutiveFailures: 1, disable: false, report: 'first' })
    expect(applyRunOutcome({ enabled: true, consecutiveFailures: 1 }, 'failed')).toEqual({ consecutiveFailures: 2, disable: false, report: 'repeat' })
    expect(applyRunOutcome({ enabled: true, consecutiveFailures: AUTOMATION_FAILURE_LIMIT - 2 }, 'failed')).toMatchObject({ report: 'repeat', disable: false })
  })

  it('switches the automation off on the tenth failure in a row with one final report', () => {
    expect(AUTOMATION_FAILURE_LIMIT).toBe(10)
    expect(applyRunOutcome({ enabled: true, consecutiveFailures: 9 }, 'failed')).toEqual({ consecutiveFailures: 10, disable: true, report: 'disabled' })
  })

  it('starts over after a success, so the next failure is a first failure again', () => {
    expect(applyRunOutcome({ enabled: true, consecutiveFailures: 7 }, 'completed')).toEqual({ consecutiveFailures: 0, disable: false })
    expect(applyRunOutcome({ enabled: true, consecutiveFailures: 0 }, 'failed').report).toBe('first')
  })

  it('treats a record from before the rule, or a damaged count, as zero failures', () => {
    expect(applyRunOutcome({ enabled: true }, 'failed').consecutiveFailures).toBe(1)
    expect(applyRunOutcome({ enabled: true, consecutiveFailures: Number.NaN }, 'failed').consecutiveFailures).toBe(1)
    expect(applyRunOutcome({ enabled: true, consecutiveFailures: -4 }, 'failed').consecutiveFailures).toBe(1)
  })

  it('counts a failure of an automation that is already off without switching anything', () => {
    expect(applyRunOutcome({ enabled: false, consecutiveFailures: 12 }, 'failed')).toEqual({ consecutiveFailures: 13, disable: false, report: 'repeat' })
  })

  it('keeps only repeated failures out of the inbox', () => {
    expect(reachesInbox({ status: 'completed' })).toBe(true)
    expect(reachesInbox({ status: 'failed', failureReport: 'first' })).toBe(true)
    expect(reachesInbox({ status: 'failed', failureReport: 'disabled' })).toBe(true)
    expect(reachesInbox({ status: 'failed', failureReport: 'repeat' })).toBe(false)
    // Runs recorded before the rule have no report and stay visible.
    expect(reachesInbox({ status: 'failed' })).toBe(true)
  })
})
