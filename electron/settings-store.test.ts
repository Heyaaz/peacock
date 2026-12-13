import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DEFAULT_DESKTOP_INTEGRATION } from '../shared/desktop-integration.js'
import {
  DEFAULT_MODEL_PRESET,
  DEFAULT_NOTIFICATION_PREFERENCES,
} from '../shared/agent-contract.js'
import { SettingsStore, parsePreferences, validDirectory } from './settings-store.js'
import { SessionMetadataStore } from './session-metadata-store.js'
import { fileAttachment, fileMimeType, pickerDirectory } from './settings-ipc-handlers.js'
import { AttachmentStore } from './attachment-store.js'

const temporaryDirectories: string[] = []

function temporaryDirectory(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'agent-control-settings-'))
  temporaryDirectories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe('text file attachments', () => {
  it('uses existing picker directories and falls back from vanished paths', async () => {
    const directory = temporaryDirectory()

    await expect(pickerDirectory(directory)).resolves.toBe(directory)
    await expect(pickerDirectory(path.join(directory, 'vanished'), directory)).resolves.toBe(directory)
  })

  it('returns an opaque capability without exposing the source path', async () => {
    const directory = temporaryDirectory()
    const file = path.join(directory, 'example.ts')
    writeFileSync(file, 'export const value = 1\n')
    const attachments = new AttachmentStore()
    attachments.activateSender(7)

    expect(fileMimeType(file)).toBe('text/typescript')
    const selected = await fileAttachment(file, attachments, 7)
    expect(selected).toMatchObject({
      name: 'example.ts',
      mimeType: 'text/typescript',
      size: 23,
    })
    expect(selected).not.toHaveProperty('path')
    expect(selected.token).toMatch(/^[A-Za-z0-9_-]{40,}$/u)
  })

  it('issues capabilities for supported and arbitrary local file types', async () => {
    const directory = temporaryDirectory()
    const unsupported = path.join(directory, 'archive.zip')
    const binary = path.join(directory, 'binary.txt')
    const oversized = path.join(directory, 'large.md')
    writeFileSync(unsupported, 'not accepted')
    writeFileSync(binary, Buffer.from([0, 1, 2]))
    writeFileSync(oversized, Buffer.alloc(2 * 1024 * 1024 + 1, 97))
    const attachments = new AttachmentStore()
    attachments.activateSender(7)

    await expect(fileAttachment(unsupported, attachments, 7)).resolves.toMatchObject({ mimeType: 'application/octet-stream' })
    await expect(fileAttachment(binary, attachments, 7)).resolves.toMatchObject({ size: 3 })
    await expect(fileAttachment(oversized, attachments, 7)).resolves.toMatchObject({ size: 2 * 1024 * 1024 + 1 })
  })
})

describe('SettingsStore', () => {
  it('uses safe defaults for missing or invalid persisted values', () => {
    const workspace = temporaryDirectory()
    expect(parsePreferences({ modelPreset: '', permissionHandling: 'unsafe' }, workspace)).toEqual({
      workspace,
      workspaceLabel: '내 작업 공간',
      modelPreset: 'codex-medium',
      permissionHandling: 'prompt',
      agents: {},
      thoughtsExpanded: false,
      toolViewMode: 'reasoning',
      notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES,
      desktopIntegration: DEFAULT_DESKTOP_INTEGRATION,
      language: 'ko',
      runningSubmission: 'queue',
      // a stored file from before the choice existed: every new session was a GJC chat
      newSession: { agentKind: 'gjc', surface: 'chat' },
    })
  })

  it('leaves a first run with no choice of agent, and keeps it unchosen across a save', () => {
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const store = new SettingsStore(userData, root)
    expect(store.get().newSession).toBeUndefined()
    store.setWorkspaceLabel('Anything')
    expect(JSON.parse(readFileSync(path.join(userData, 'agent-control-settings.json'), 'utf8')).newSession).toBeNull()
    expect(new SettingsStore(userData, root).get().newSession).toBeUndefined()
  })

  it('migrates newSessionKind: app is the GJC chat, cli a shell terminal', () => {
    const root = temporaryDirectory()
    expect(parsePreferences({ newSessionKind: 'app' }, root).newSession).toEqual({ agentKind: 'gjc', surface: 'chat' })
    expect(parsePreferences({ newSessionKind: 'cli' }, root).newSession).toEqual({ agentKind: 'shell', surface: 'terminal' })
    expect(parsePreferences({ newSessionKind: 'cli', newSession: { agentKind: 'omp', surface: 'chat' } }, root).newSession).toEqual({ agentKind: 'omp', surface: 'chat' })
    // Claude Code lost its chat screen: a saved choice of it is dropped, not opened on a screen it lacks
    expect(parsePreferences({ newSession: { agentKind: 'claude', surface: 'chat' } }, root).newSession).toBeUndefined()
    // a screen the agent does not have is no choice: the first installed agent comes first again
    expect(parsePreferences({ newSession: { agentKind: 'gjc', surface: 'terminal' } }, root).newSession).toBeUndefined()
    expect(parsePreferences(undefined, root).newSession).toBeUndefined()
  })

  it('saves what a new session opens on its own channel, and forgets it on null', () => {
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const store = new SettingsStore(userData, root)
    expect(store.setNewSession({ agentKind: 'claude', surface: 'terminal' })).toEqual({ agentKind: 'claude', surface: 'terminal' })
    expect(new SettingsStore(userData, root).get().newSession).toEqual({ agentKind: 'claude', surface: 'terminal' })
    expect(() => store.setNewSession({ agentKind: 'shell', surface: 'chat' })).toThrow(/screen it has/)
    expect(() => store.setNewSession({ agentKind: 'vim', surface: 'terminal' })).toThrow(/screen it has/)
    expect(store.setNewSession(null)).toBeNull()
    expect(new SettingsStore(userData, root).get().newSession).toBeUndefined()
  })

  it('moves the GJC executable to agents.gjc.executable, and keeps each agent apart', () => {
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const gjc = path.join(root, 'gjc')
    const claude = path.join(root, 'claude')
    for (const file of [gjc, claude]) {
      writeFileSync(file, '#!/bin/sh\n')
      chmodSync(file, 0o700)
    }
    mkdirSync(userData, { recursive: true })
    writeFileSync(path.join(userData, 'agent-control-settings.json'), JSON.stringify({ workspace: root, gjcExecutable: gjc, newSessionKind: 'app' }))
    const store = new SettingsStore(userData, root)
    expect(store.get().agents).toEqual({ gjc: { executable: gjc } })
    expect(store.get()).not.toHaveProperty('gjcExecutable')
    expect(store.setAgentPreferences('claude', { executable: claude, launch: { model: 'haiku', permissionMode: 'default' } })).toEqual({
      gjc: { executable: gjc },
      claude: { executable: claude, launch: { model: 'haiku', permissionMode: 'default' } },
    })
    expect(() => store.setAgentPreferences('claude', { launch: { permissionMode: 'yolo' } })).toThrow(/not one claude takes/)
    expect(() => store.setAgentPreferences('omp', { executable: path.join(root, 'missing') })).toThrow(/executable absolute path/)
    expect(() => store.setAgentPreferences('gjc', { executable: gjc })).toThrow(/GJC settings/)
    expect(store.setAgentPreferences('claude', { executable: '', launch: {} })).toEqual({ gjc: { executable: gjc } })
    // GJC's executable is saved with the runtime settings, the other agents' stay as they are
    store.setAgentPreferences('omp', { launch: { permissionMode: 'always-ask' } })
    const saved = store.save({ ...store.get(), agents: {} })
    expect(saved.agents).toEqual({ omp: { launch: { permissionMode: 'always-ask' } } })
    expect(new SettingsStore(userData, root).get().agents).toEqual(saved.agents)
  })

  it('keeps omp\'s prompt suggestion switch and refuses it elsewhere', () => {
    const userData = temporaryDirectory()
    const root = temporaryDirectory()
    const store = new SettingsStore(userData, root)
    expect(store.setAgentPreferences('omp', { promptSuggestions: false })).toEqual({ omp: { promptSuggestions: false } })
    expect(new SettingsStore(userData, root).get().agents.omp).toEqual({ promptSuggestions: false })
    expect(store.setAgentPreferences('omp', { promptSuggestions: true }).omp).toEqual({ promptSuggestions: true })
    expect(() => store.setAgentPreferences('claude', { promptSuggestions: false })).toThrow(/omp setting/)
    expect(() => store.setAgentPreferences('omp', { promptSuggestions: 'no' })).toThrow(/omp setting/)
  })

  it('keeps omp\'s todo reminder switch, on unless saved off, and refuses it elsewhere', () => {
    const userData = temporaryDirectory()
    const root = temporaryDirectory()
    const store = new SettingsStore(userData, root)
    expect(store.get().agents.omp?.todoReminder).toBeUndefined()
    expect(store.setAgentPreferences('omp', { todoReminder: false })).toEqual({ omp: { todoReminder: false } })
    expect(new SettingsStore(userData, root).get().agents.omp).toEqual({ todoReminder: false })
    expect(store.setAgentPreferences('omp', { promptSuggestions: false }).omp).toEqual({ todoReminder: false, promptSuggestions: false })
    expect(store.setAgentPreferences('omp', { todoReminder: true }).omp).toEqual({ todoReminder: true, promptSuggestions: false })
    expect(() => store.setAgentPreferences('claude', { todoReminder: false })).toThrow(/omp setting/)
    expect(() => store.setAgentPreferences('omp', { todoReminder: 'no' })).toThrow(/omp setting/)
  })

  it('accepts a configured custom GJC model profile', () => {
    const workspace = temporaryDirectory()
    expect(parsePreferences({ modelPreset: 'GOAT', workspace }, workspace).modelPreset).toBe('GOAT')
  })

  it('uses an existing directory and the public GJC preset for a fresh store', () => {
    const root = temporaryDirectory()
    const preferences = new SettingsStore(path.join(root, 'user-data'), root).get()

    expect(statSync(preferences.workspace).isDirectory()).toBe(true)
    expect(preferences.workspace).not.toContain('.asar')
    expect(preferences.modelPreset).toBe(DEFAULT_MODEL_PRESET)
  })

  it('rejects an asar path as the default workspace', () => {
    const asarPath = path.join(temporaryDirectory(), 'app.asar')
    // A directory reproduces Electron's fs view of a mounted asar. Existence and
    // isDirectory alone are insufficient even though ordinary Node sees an archive
    // as a file.
    mkdirSync(asarPath)
    const preferences = parsePreferences(undefined, asarPath)

    expect(validDirectory(asarPath)).toBe(false)
    expect(statSync(preferences.workspace).isDirectory()).toBe(true)
    expect(preferences.workspace).not.toBe(path.resolve(asarPath))
  })

  it('persists workspace, preset, permission mode and executable, and leaves field-only values to their channels', () => {
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const workspace = path.join(root, 'workspace')
    const executable = path.join(root, 'gjc')
    mkdirSync(workspace)
    writeFileSync(executable, '#!/bin/sh\n')
    chmodSync(executable, 0o700)

    const store = new SettingsStore(userData, root)
    const saved = store.save({
      workspace,
      workspaceLabel: 'Client projects',
      modelPreset: 'my-custom-profile',
      permissionHandling: 'auto',
      agents: { gjc: { executable } },
      thoughtsExpanded: true,
    })

    expect(saved).toEqual({ workspace, workspaceLabel: '내 작업 공간', modelPreset: 'my-custom-profile', permissionHandling: 'auto', agents: { gjc: { executable } }, thoughtsExpanded: false, toolViewMode: 'reader', notificationPreferences: DEFAULT_NOTIFICATION_PREFERENCES, desktopIntegration: DEFAULT_DESKTOP_INTEGRATION, language: 'ko', runningSubmission: 'queue' })
    expect(new SettingsStore(userData, root).get()).toEqual(saved)
    expect(store.setWorkspaceLabel('Renamed workspace')).toBe('Renamed workspace')
    expect(new SettingsStore(userData, root).get().workspaceLabel).toBe('Renamed workspace')
  })

  it('never lets a whole-object save put back a field-only value from a stale copy', () => {
    // Two windows: one saves a display toggle, the other still holds the copy it
    // read before and saves a runtime setting. The display toggle must survive on
    // disk and in memory, or it reverts on the next launch.
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const store = new SettingsStore(userData, root)
    const stale = store.get()
    store.setWorkspaceLabel('Renamed elsewhere')
    store.setThoughtsExpanded(true)
    store.setToolViewMode('detailed')
    store.setNotificationPreferences({ completed: { enabled: false, sound: 'Glass' } })
    store.setDesktopIntegration({ ...DEFAULT_DESKTOP_INTEGRATION, menuBarStatus: false, dockBadge: false })
    store.setLanguage('en')
    store.setRunningSubmission('steer')
    const fieldOnly = store.get()

    const saved = store.save({ ...stale, modelPreset: 'my-custom-profile' })

    expect(saved).toEqual({ ...fieldOnly, modelPreset: 'my-custom-profile' })
    expect(store.get()).toEqual(saved)
    expect(new SettingsStore(userData, root).get()).toEqual(saved)
  })

  it('persists notification preferences alone without a whole-object save', () => {
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const store = new SettingsStore(userData, root)
    const saved = store.setNotificationPreferences({
      completed: { enabled: false, sound: 'Glass' },
    })
    expect(saved.completed).toEqual({ enabled: false, sound: 'Glass' })
    expect(saved.failed).toEqual(DEFAULT_NOTIFICATION_PREFERENCES.failed)
    expect(new SettingsStore(userData, root).get().notificationPreferences).toEqual(saved)
  })

  it('persists desktop integration alone and refuses a non-object', () => {
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const store = new SettingsStore(userData, root)
    expect(store.get().desktopIntegration.preventSleep).toBe(true)
    expect(store.setDesktopIntegration({ preventSleep: false, dockBadge: false, checkAppUpdates: false, quickInputShortcut: '' })).toEqual({ preventSleep: false, menuBarStatus: true, dockBadge: false, checkAppUpdates: false, quickInputShortcut: '' })
    expect(new SettingsStore(userData, root).get().desktopIntegration).toEqual({ preventSleep: false, menuBarStatus: true, dockBadge: false, checkAppUpdates: false, quickInputShortcut: '' })
    expect(() => store.setDesktopIntegration('off')).toThrow('Desktop integration settings must be an object')
  })

  it('persists the resolved UI language alone', () => {
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const store = new SettingsStore(userData, root)
    expect(store.setLanguage('en')).toBe('en')
    expect(new SettingsStore(userData, root).get().language).toBe('en')
    expect(() => store.setLanguage('fr')).toThrow('UI language must be ko or en')
  })

  it('keeps accepted settings unchanged when persistence fails', () => {
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const store = new SettingsStore(userData, root)
    const original = store.save({
      workspace: root,
      workspaceLabel: 'Accepted workspace',
      modelPreset: 'codex-medium',
      permissionHandling: 'prompt',
      agents: {},
      thoughtsExpanded: false,
    })
    const temporaryPath = path.join(userData, 'agent-control-settings.json.tmp')
    mkdirSync(temporaryPath)

    expect(() => store.setWorkspaceLabel('Rejected workspace')).toThrow()
    expect(store.get()).toEqual(original)
    expect(new SettingsStore(userData, root).get()).toEqual(original)

    rmSync(temporaryPath, { recursive: true })
    expect(store.setWorkspaceLabel('Persisted workspace')).toBe('Persisted workspace')
    expect(store.get().workspaceLabel).toBe('Persisted workspace')
    expect(new SettingsStore(userData, root).get().workspaceLabel).toBe('Persisted workspace')
  })

  it('toggles the reasoning-card preference alone and reads a missing or junk value as collapsed', () => {
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const store = new SettingsStore(userData, root)

    expect(store.get().thoughtsExpanded).toBe(false)
    expect(store.setThoughtsExpanded(true)).toBe(true)
    // The toggle writes one field: the rest of the object survives it untouched.
    expect(new SettingsStore(userData, root).get()).toMatchObject({ thoughtsExpanded: true, workspace: path.resolve(root), modelPreset: DEFAULT_MODEL_PRESET })

    // A file written before this preference existed carries no key at all.
    const file = path.join(userData, 'agent-control-settings.json')
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    delete stored.thoughtsExpanded
    writeFileSync(file, JSON.stringify(stored))
    expect(new SettingsStore(userData, root).get().thoughtsExpanded).toBe(false)

    stored.thoughtsExpanded = 'yes'
    writeFileSync(file, JSON.stringify(stored))
    expect(new SettingsStore(userData, root).get().thoughtsExpanded).toBe(false)

    expect(parsePreferences({}, root).thoughtsExpanded).toBe(false)
    expect(parsePreferences({ thoughtsExpanded: 1 }, root).thoughtsExpanded).toBe(false)
    expect(parsePreferences({ thoughtsExpanded: null }, root).thoughtsExpanded).toBe(false)
  })

  it('saves a settings file that never carried the preference and refuses a junk one', () => {
    const root = temporaryDirectory()
    const store = new SettingsStore(path.join(root, 'user-data'), root)
    const base = { workspace: root, workspaceLabel: 'Private workspace', modelPreset: 'codex-medium', permissionHandling: 'prompt', agents: {} }

    expect(store.validate(base).thoughtsExpanded).toBe(false)
    expect(store.validate({ ...base, thoughtsExpanded: true }).thoughtsExpanded).toBe(true)
    expect(() => store.validate({ ...base, thoughtsExpanded: 'open' })).toThrow('Thought card expansion must be a boolean')
  })

  it('persists the conversation density alone and preserves older files that have none', () => {
    const root = temporaryDirectory()
    const userData = path.join(root, 'user-data')
    const store = new SettingsStore(userData, root)

    expect(store.get().toolViewMode).toBe('reader')
    expect(store.setToolViewMode('detailed')).toBe('detailed')
    // The setter writes one field: the rest of the object survives it untouched.
    expect(new SettingsStore(userData, root).get()).toMatchObject({ toolViewMode: 'detailed', workspace: path.resolve(root), modelPreset: DEFAULT_MODEL_PRESET })

    // A file written before this preference existed carries no key at all.
    const file = path.join(userData, 'agent-control-settings.json')
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    delete stored.toolViewMode
    writeFileSync(file, JSON.stringify(stored))
    expect(new SettingsStore(userData, root).get().toolViewMode).toBe('reasoning')

    stored.toolViewMode = 'compact'
    writeFileSync(file, JSON.stringify(stored))
    expect(new SettingsStore(userData, root).get().toolViewMode).toBe('reasoning')
    expect(parsePreferences({ toolViewMode: 'detailed' }, root).toolViewMode).toBe('detailed')
    expect(parsePreferences({ toolViewMode: 1 }, root).toolViewMode).toBe('reasoning')
    expect(() => store.setToolViewMode('compact')).toThrow('Tool view mode must be reader, basic, reasoning, or detailed')
  })

  it('validates a density value that is present', () => {
    const root = temporaryDirectory()
    const store = new SettingsStore(path.join(root, 'user-data'), root)
    const base = { workspace: root, workspaceLabel: 'Private workspace', modelPreset: 'codex-medium', permissionHandling: 'prompt', agents: {} }

    expect(store.validate(base).toolViewMode).toBe('reasoning')
    expect(store.validate({ ...base, toolViewMode: 'basic' }).toolViewMode).toBe('basic')
    expect(() => store.validate({ ...base, toolViewMode: 'compact' })).toThrow('Tool view mode must be reader, basic, reasoning, or detailed')
  })

  it('rejects invalid workspace scope', () => {
    const root = temporaryDirectory()
    const store = new SettingsStore(path.join(root, 'user-data'), root)
    expect(() => store.save({
      workspace: path.join(root, 'missing'),
      workspaceLabel: 'Private workspace',
      modelPreset: 'codex-medium',
      permissionHandling: 'prompt',
      agents: {},
      thoughtsExpanded: false,
    })).toThrow('Workspace must be an existing absolute directory')
  })
})

describe('SessionMetadataStore', () => {
  it('persists rename aliases and project scopes and removes them on deletion', () => {
    const userData = temporaryDirectory()
    const store = new SessionMetadataStore(userData)
    store.setAlias('session-1', 'Renamed session')
    store.setWorkspace('session-1', '/tmp/project-one')
    expect(new SessionMetadataStore(userData).getAlias('session-1')).toBe('Renamed session')
    expect(new SessionMetadataStore(userData).listWorkspaces()).toEqual(['/tmp/project-one'])

    store.deleteAlias('session-1')
    expect(new SessionMetadataStore(userData).getAlias('session-1')).toBeUndefined()
    expect(new SessionMetadataStore(userData).listWorkspaces()).toEqual([])

    store.hideSession('session-2')
    expect(new SessionMetadataStore(userData).isHidden('session-2')).toBe(true)
  })
})
