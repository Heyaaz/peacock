import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type {
  AgentControlPreferences,
  AgentKindId,
  AgentPreferences,
  AgentPreferencesMap,
  GjcPermissionHandling,
  NewSessionChoice,
  NotificationPreferences,
  ToolViewMode,
  UiLanguage,
} from '../shared/agent-contract.js'
import {
  AGENT_KIND_IDS,
  DEFAULT_MODEL_PRESET,
  DEFAULT_TOOL_VIEW_MODE,
  isAgentKindId,
  isToolViewMode,
  parseNotificationPreferences,
} from '../shared/agent-contract.js'
import { agentSupportsSurface } from '../shared/agent-catalog.js'
import { launchOptionsFault, launchOptions } from '../shared/agent-launch.js'
import {
  parseDesktopIntegration,
  type DesktopIntegrationPreferences,
} from '../shared/desktop-integration.js'

const PERMISSION_MODES = new Set<GjcPermissionHandling>(['prompt', 'auto', 'always-allow'])

function validModelPreset(value: unknown): value is string {
  return typeof value === 'string'
    && value.trim().length > 0
    && value.trim().length <= 128
    && !/[\p{Cc}\p{Cf}]/u.test(value)
}

export function validDirectory(value: unknown): value is string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || !existsSync(value)) return false
  if (value.split(path.sep).some((segment) => segment.toLowerCase().endsWith('.asar'))) return false
  try {
    return statSync(value).isDirectory()
  } catch {
    return false
  }
}

function validExecutable(value: unknown): value is string {
  if (value === '') return true
  if (typeof value !== 'string' || !path.isAbsolute(value)) return false
  try {
    accessSync(value, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function parseNewSessionChoice(value: unknown): NewSessionChoice | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { agentKind, surface } = value as { agentKind?: unknown; surface?: unknown }
  if (!isAgentKindId(agentKind) || (surface !== 'chat' && surface !== 'terminal')) return undefined
  return agentSupportsSurface(agentKind, surface) ? { agentKind, surface } : undefined
}

function parseAgentPreferences(agentKind: AgentKindId, value: unknown): AgentPreferences | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { executable, launch, promptSuggestions, todoReminder } = value as {
    executable?: unknown
    launch?: unknown
    promptSuggestions?: unknown
    todoReminder?: unknown
  }
  const parsed: AgentPreferences = {}
  if (agentKind === 'omp' && typeof promptSuggestions === 'boolean') parsed.promptSuggestions = promptSuggestions
  if (agentKind === 'omp' && typeof todoReminder === 'boolean') parsed.todoReminder = todoReminder
  if (typeof executable === 'string' && executable !== '' && validExecutable(executable)) parsed.executable = executable
  if (launch !== undefined && launchOptionsFault(agentKind, launch) === null) {
    const options = launchOptions(agentKind, launch)
    if (options) parsed.launch = options
  }
  return Object.keys(parsed).length > 0 ? parsed : undefined
}

function parseAgents(candidate: Record<string, unknown>): AgentPreferencesMap {
  const stored = candidate.agents && typeof candidate.agents === 'object' && !Array.isArray(candidate.agents)
    ? candidate.agents as Record<string, unknown>
    : {}
  const agents: AgentPreferencesMap = {}
  for (const id of AGENT_KIND_IDS) {
    const parsed = parseAgentPreferences(id, stored[id])
    if (parsed) agents[id] = parsed
  }
  const legacy = candidate.gjcExecutable
  if (!agents.gjc?.executable && typeof legacy === 'string' && legacy !== '' && validExecutable(legacy))
    agents.gjc = { ...agents.gjc, executable: legacy }
  return agents
}

function parseNewSession(candidate: Record<string, unknown>, stored: boolean): NewSessionChoice | undefined {
  const chosen = parseNewSessionChoice(candidate.newSession)
  if (chosen) return chosen
  const saved = candidate.newSession as { agentKind?: unknown; surface?: unknown } | null | undefined
  if (saved?.agentKind === 'omp' && saved.surface === 'terminal') return { agentKind: 'omp', surface: 'chat' }
  if (candidate.newSession === null) return undefined
  if (candidate.newSessionKind === 'cli') return { agentKind: 'shell', surface: 'terminal' }
  if (candidate.newSessionKind === 'app' || (stored && candidate.newSession === undefined)) return { agentKind: 'gjc', surface: 'chat' }
  return undefined
}

export function parsePreferences(
  value: unknown,
  defaultWorkspace: string,
  firstRunToolView: ToolViewMode = "reasoning",
): AgentControlPreferences {
  const stored = Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0)
  const candidate = value && typeof value === 'object'
    ? value as Partial<AgentControlPreferences>
    : {}
  const record = candidate as Record<string, unknown>
  const newSession = parseNewSession(record, stored)
  return {
    workspace: validDirectory(candidate.workspace)
      ? path.resolve(candidate.workspace)
      : validDirectory(defaultWorkspace)
        ? path.resolve(defaultWorkspace)
        : homedir(),
    workspaceLabel: typeof candidate.workspaceLabel === 'string' && candidate.workspaceLabel.trim() &&
      candidate.workspaceLabel.trim() !== 'Private workspace'
      ? candidate.workspaceLabel.trim().slice(0, 60)
      : '내 작업 공간',
    modelPreset: validModelPreset(candidate.modelPreset)
      ? candidate.modelPreset.trim()
      : DEFAULT_MODEL_PRESET,
    permissionHandling: PERMISSION_MODES.has(candidate.permissionHandling as GjcPermissionHandling)
      ? candidate.permissionHandling as GjcPermissionHandling
      : 'prompt',
    agents: parseAgents(record),
    thoughtsExpanded: candidate.thoughtsExpanded === true,
    toolViewMode: isToolViewMode(candidate.toolViewMode)
      ? candidate.toolViewMode
      : firstRunToolView,
    notificationPreferences: parseNotificationPreferences(
      candidate.notificationPreferences,
    ),
    desktopIntegration: parseDesktopIntegration(candidate.desktopIntegration),
    language: candidate.language === 'en' ? 'en' : 'ko',
    runningSubmission:
      candidate.runningSubmission === "steer" ? "steer" : "queue",
    ...(newSession ? { newSession } : {}),
  }
}

export class SettingsStore {
  private readonly filePath: string
  private readonly defaultWorkspace: string
  private preferences: AgentControlPreferences

  constructor(userDataDirectory: string, defaultWorkspace: string) {
    this.filePath = path.join(userDataDirectory, 'agent-control-settings.json')
    this.defaultWorkspace = validDirectory(defaultWorkspace) ? path.resolve(defaultWorkspace) : homedir()
    this.preferences = this.read()
  }

  get(): AgentControlPreferences {
    return { ...this.preferences }
  }

  validate(value: unknown): AgentControlPreferences {
    const preferences = parsePreferences(value, this.defaultWorkspace)
    if (!validDirectory((value as Partial<AgentControlPreferences> | null)?.workspace)) {
      throw new Error('Workspace must be an existing absolute directory')
    }
    if (!validModelPreset((value as Partial<AgentControlPreferences> | null)?.modelPreset)) {
      throw new Error('GJC model profile must be a non-empty profile ID of at most 128 characters')
    }
    if (!PERMISSION_MODES.has((value as Partial<AgentControlPreferences> | null)?.permissionHandling as GjcPermissionHandling)) {
      throw new Error('Unsupported GJC permission mode')
    }
    const gjcExecutable = (value as Partial<AgentControlPreferences> | null)?.agents?.gjc?.executable
    if (gjcExecutable !== undefined && !validExecutable(gjcExecutable)) {
      throw new Error('GJC executable must be blank or an executable absolute path')
    }
    const thoughtsExpanded = (value as Partial<AgentControlPreferences> | null)?.thoughtsExpanded
    if (thoughtsExpanded !== undefined && typeof thoughtsExpanded !== 'boolean') {
      throw new Error('Thought card expansion must be a boolean')
    }
    const toolViewMode = (value as Partial<AgentControlPreferences> | null)?.toolViewMode
    if (toolViewMode !== undefined && !isToolViewMode(toolViewMode)) {
      throw new Error('Tool view mode must be reader, basic, reasoning, or detailed')
    }
    const language = (value as Partial<AgentControlPreferences> | null)?.language
    if (language !== undefined && language !== 'ko' && language !== 'en') {
      throw new Error('UI language must be ko or en')
    }

    return preferences
  }

  save(value: unknown): AgentControlPreferences {
    const { workspace, modelPreset, permissionHandling, agents } = this.validate(value)
    const { gjc: _previous, ...others } = this.preferences.agents
    const gjc = agents.gjc?.executable ? { ...this.preferences.agents.gjc, executable: agents.gjc.executable } : this.withoutExecutable(this.preferences.agents.gjc)
    const preferences = {
      ...this.preferences,
      workspace,
      modelPreset,
      permissionHandling,
      agents: { ...others, ...(gjc ? { gjc } : {}) },
    }
    this.persist(preferences)
    this.preferences = preferences
    return this.get()
  }

  private withoutExecutable(value: AgentPreferences | undefined): AgentPreferences | undefined {
    if (!value) return undefined
    const { executable: _executable, ...rest } = value
    return Object.keys(rest).length > 0 ? rest : undefined
  }

  setWorkspaceLabel(value: unknown): string {
    if (typeof value !== 'string' || !value.trim()) throw new Error('Workspace name cannot be empty')
    const preferences = { ...this.preferences, workspaceLabel: value.trim().slice(0, 60) }
    this.persist(preferences)
    this.preferences = preferences
    return this.preferences.workspaceLabel
  }

  setThoughtsExpanded(value: boolean): boolean {
    const preferences = { ...this.preferences, thoughtsExpanded: value }
    this.persist(preferences)
    this.preferences = preferences
    return this.preferences.thoughtsExpanded
  }

  setToolViewMode(value: unknown): ToolViewMode {
    if (!isToolViewMode(value))
      throw new Error('Tool view mode must be reader, basic, reasoning, or detailed')
    const preferences = { ...this.preferences, toolViewMode: value }
    this.persist(preferences)
    this.preferences = preferences
    return this.preferences.toolViewMode
  }

  setRunningSubmission(value: unknown): "queue" | "steer" {
    if (value !== "queue" && value !== "steer")
      throw new Error("Running submission must be queue or steer")
    const runningSubmission: "queue" | "steer" = value
    const preferences = { ...this.preferences, runningSubmission }
    this.persist(preferences)
    this.preferences = preferences
    return this.preferences.runningSubmission
  }

  setNewSession(value: unknown): NewSessionChoice | null {
    if (value === null) {
      const { newSession: _forgotten, ...rest } = this.preferences
      this.persist(rest)
      this.preferences = rest
      return null
    }
    const newSession = parseNewSessionChoice(value)
    if (!newSession) throw new Error('New session must name an agent and a screen it has')
    const preferences = { ...this.preferences, newSession }
    this.persist(preferences)
    this.preferences = preferences
    return newSession
  }

  setAgentPreferences(agentKind: unknown, value: unknown): AgentPreferencesMap {
    if (!isAgentKindId(agentKind)) throw new Error('Unknown agent')
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Agent settings must be an object')
    const { executable, launch, promptSuggestions, todoReminder } = value as {
      executable?: unknown
      launch?: unknown
      promptSuggestions?: unknown
      todoReminder?: unknown
    }
    if (executable !== undefined && executable !== '' && !validExecutable(executable))
      throw new Error('Executable must be blank or an executable absolute path')
    if (agentKind === 'gjc' && executable !== undefined) throw new Error('GJC executable is saved with the GJC settings')
    const fault = launch === undefined ? null : launchOptionsFault(agentKind, launch)
    if (fault) throw new Error(fault)
    if (promptSuggestions !== undefined && (agentKind !== 'omp' || typeof promptSuggestions !== 'boolean'))
      throw new Error('Prompt suggestions are an omp setting and must be true or false')
    if (todoReminder !== undefined && (agentKind !== 'omp' || typeof todoReminder !== 'boolean'))
      throw new Error('The todo reminder is an omp setting and must be true or false')
    const next: AgentPreferences = { ...this.preferences.agents[agentKind] }
    if (executable !== undefined) {
      if (executable === '') delete next.executable
      else next.executable = executable as string
    }
    if (launch !== undefined) {
      const options = launchOptions(agentKind, launch)
      if (options) next.launch = options
      else delete next.launch
    }
    if (typeof promptSuggestions === 'boolean') next.promptSuggestions = promptSuggestions
    if (typeof todoReminder === 'boolean') next.todoReminder = todoReminder
    const agents = { ...this.preferences.agents }
    if (Object.keys(next).length > 0) agents[agentKind] = next
    else delete agents[agentKind]
    const preferences = { ...this.preferences, agents }
    this.persist(preferences)
    this.preferences = preferences
    return { ...agents }
  }

  setLanguage(value: unknown): UiLanguage {
    if (value !== 'ko' && value !== 'en')
      throw new Error('UI language must be ko or en')
    const language: UiLanguage = value
    const preferences = { ...this.preferences, language }
    this.persist(preferences)
    this.preferences = preferences
    return this.preferences.language
  }

  setNotificationPreferences(value: unknown): NotificationPreferences {
    const preferences = {
      ...this.preferences,
      notificationPreferences: parseNotificationPreferences(value),
    }
    this.persist(preferences)
    this.preferences = preferences
    return this.preferences.notificationPreferences
  }

  setDesktopIntegration(value: unknown): DesktopIntegrationPreferences {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Desktop integration settings must be an object')
    const preferences = {
      ...this.preferences,
      desktopIntegration: parseDesktopIntegration(value),
    }
    this.persist(preferences)
    this.preferences = preferences
    return this.preferences.desktopIntegration
  }

  private persist(preferences: AgentControlPreferences): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    const temporaryPath = `${this.filePath}.tmp`
    writeFileSync(temporaryPath, `${JSON.stringify({ ...preferences, newSession: preferences.newSession ?? null }, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporaryPath, this.filePath)
  }

  private read(): AgentControlPreferences {
    try {
      return parsePreferences(JSON.parse(readFileSync(this.filePath, 'utf8')), this.defaultWorkspace)
    } catch (error) {
      const firstRun = error instanceof Error && 'code' in error && error.code === 'ENOENT'
      return parsePreferences(
        undefined,
        this.defaultWorkspace,
        firstRun ? DEFAULT_TOOL_VIEW_MODE : 'reasoning',
      )
    }
  }
}
