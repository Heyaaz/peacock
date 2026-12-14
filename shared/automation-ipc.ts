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
  maxSteps?: number
  createdAt: string
  updatedAt: string
  nextRunAt: string | null
  consecutiveFailures?: number
  disabledReason?: AutomationDisabledReason
}

export type AutomationStepLimit = { max: number; enforced: boolean }

export type AutomationRunTrigger = 'scheduled' | 'catch-up' | 'manual'

export type AutomationFailureReport = 'first' | 'repeat' | 'disabled'

export type AutomationRun = {
  id: string
  automationId: string
  status: 'running' | 'completed' | 'failed' | 'skipped'
  trigger?: AutomationRunTrigger
  scheduledFor?: string
  reason?: string
  failureReport?: AutomationFailureReport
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
