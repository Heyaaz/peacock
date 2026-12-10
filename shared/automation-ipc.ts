export const AUTOMATION_IPC = {
  list: 'automation:list',
  create: 'automation:create',
  updateEnabled: 'automation:update-enabled',
  delete: 'automation:delete',
  listRuns: 'automation:list-runs',
  runNow: 'automation:run-now',
} as const

export type AutomationSchedule = {
  kind: 'daily' | 'weekdays' | 'weekly'
  time: `${number}${number}:${number}${number}`
  weekday?: number
}

/** Why the app, not the user, switched an automation off. */
export type AutomationDisabledReason = 'consecutive-failures'

export type Automation = {
  id: string
  name: string
  prompt: string
  workspace: string
  schedule: AutomationSchedule
  enabled: boolean
  modelProfile?: string
  thinking?: string
  worktree: boolean
  /** Step (model response) ceiling for an unattended run. Records from before it lack the field and use the default. */
  maxSteps?: number
  createdAt: string
  updatedAt: string
  nextRunAt: string | null
  /**
   * Failed runs in a row since the last success or the last time it was switched
   * on. Records from before the fatigue rule lack the field and count as zero.
   */
  consecutiveFailures?: number
  /** Set while the app has the automation off; switching it on clears it. */
  disabledReason?: AutomationDisabledReason
}

/**
 * The step ceiling a run started with. `enforced: false` means the GJC CLI has no
 * step limit option, so only the timeout ended the run.
 */
export type AutomationStepLimit = { max: number; enforced: boolean }

export type AutomationRunTrigger = 'scheduled' | 'catch-up' | 'manual'

/**
 * How a failed run is reported. The first failure after a success and the one
 * that switches the automation off reach the inbox; the failures in between stay
 * in the run history only.
 */
export type AutomationFailureReport = 'first' | 'repeat' | 'disabled'

export type AutomationRun = {
  id: string
  automationId: string
  status: 'running' | 'completed' | 'failed' | 'skipped'
  /** How this run was started. Older records lack the field and are manual. */
  trigger?: AutomationRunTrigger
  /** The scheduled occurrence this run covers, for scheduled and catch-up runs. */
  scheduledFor?: string
  /** Human-readable explanation on skipped and catch-up runs. */
  reason?: string
  /** Set on failed runs. Older records lack it and are reported like a first failure. */
  failureReport?: AutomationFailureReport
  /** The step ceiling this run started with; absent on records from before it. */
  stepLimit?: AutomationStepLimit
  startedAt: string
  finishedAt: string | null
  exitCode: number | null
  output: string
  error: string
}

export type AutomationInput = Omit<
  Automation,
  'id' | 'createdAt' | 'updatedAt' | 'nextRunAt' | 'consecutiveFailures' | 'disabledReason'
>

export interface AutomationDesktopBridge {
  list(): Promise<Automation[]>
  create(input: AutomationInput): Promise<Automation>
  updateEnabled(id: string, enabled: boolean): Promise<Automation>
  delete(id: string): Promise<void>
  listRuns(automationId?: string): Promise<AutomationRun[]>
  runNow(id: string): Promise<AutomationRun>
}
