import { app, dialog, ipcMain } from 'electron'
import { open, stat } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { gjcExecutableOf, type AgentControlPreferences, type FileAttachment, type ImageAttachment, type UiLanguage } from '../shared/agent-contract.js'
import { SETTINGS_IPC, type SystemInfo, type WorkspaceInspection } from '../shared/settings-ipc.js'
import { isGitRepository } from './git-exclude.js'
import { broadFolders, isBroadWorkspace } from './workspace-scope.js'
import type { DesktopIntegrationPreferences } from '../shared/desktop-integration.js'
import type { SettingsStore } from './settings-store.js'
import type { AttachmentStore } from './attachment-store.js'
import type { IpcSecurity } from './ipc-security.js'
import { checkGjcUpdate, installGjcUpdate } from './gjc-updater.js'
import { applyGjcSettings, listGjcSettings } from './gjc-config.js'
import type { GjcSettingChange } from '../shared/gjc-settings.js'
import type { CommandRuleStore } from './command-rule-store.js'
import type { ProjectSettingsStore } from './project-settings-store.js'
import { parseProjectSettings, projectSettingsFault } from '../shared/project-settings.js'
import type { AppUpdateMonitor } from './app-update.js'
import type { AppUpdateInstallResult } from '../shared/app-update.js'
import type { EnvironmentReport } from '../shared/environment-check.js'
import type { QuickInputShortcutStatus } from '../shared/quick-input.js'
import { hostText, setHostLanguage } from './host-text.js'

const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])
const MAX_IMAGE_COUNT = 6
const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_FILE_COUNT = 5
const MAX_FILE_BYTES = 25 * 1024 * 1024
const FILE_MIME_TYPES: Readonly<Record<string, string>> = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.json': 'application/json', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.toml': 'application/toml', '.xml': 'application/xml', '.csv': 'text/csv',
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.scss': 'text/x-scss',
  '.js': 'text/javascript', '.jsx': 'text/javascript', '.mjs': 'text/javascript', '.cjs': 'text/javascript',
  '.ts': 'text/typescript', '.tsx': 'text/typescript', '.py': 'text/x-python', '.rb': 'text/x-ruby',
  '.go': 'text/x-go', '.rs': 'text/x-rust', '.java': 'text/x-java-source', '.kt': 'text/x-kotlin', '.kts': 'text/x-kotlin',
  '.swift': 'text/x-swift', '.c': 'text/x-c', '.h': 'text/x-c', '.cc': 'text/x-c++', '.cpp': 'text/x-c++', '.hpp': 'text/x-c++',
  '.sh': 'text/x-shellscript', '.bash': 'text/x-shellscript', '.zsh': 'text/x-shellscript', '.fish': 'text/x-shellscript',
  '.sql': 'application/sql', '.graphql': 'application/graphql', '.ini': 'text/plain', '.conf': 'text/plain',
  '.config': 'text/plain', '.properties': 'text/plain',
}

/** Electron's own answer decides alongside $HOME, since the default workspace comes from `app.getPath('documents')`. */
function knownBroadFolders(): string[] {
  const reported = ['home', 'documents', 'desktop', 'downloads'].flatMap((name) => {
    try {
      return [app.getPath(name as 'home')]
    } catch {
      return []
    }
  })
  return [...reported, ...broadFolders(homedir())]
}

export async function pickerDirectory(candidate: unknown, fallbackDirectory?: string): Promise<string> {
  if (typeof candidate === 'string' && path.isAbsolute(candidate)) {
    try {
      if ((await stat(candidate)).isDirectory()) return path.resolve(candidate)
    } catch {
      // Fall through when a previous workspace or attachment directory vanished.
    }
  }
  const fallback = fallbackDirectory ?? app?.getPath?.('downloads') ?? homedir()
  try {
    if ((await stat(fallback)).isDirectory()) return path.resolve(fallback)
  } catch {
    // Home is the final local fallback.
  }
  return app?.getPath?.('home') ?? homedir()
}

export async function imageAttachment(filePath: string, store: AttachmentStore, senderId: number): Promise<ImageAttachment> {
  const extension = path.extname(filePath).toLowerCase()
  if (!IMAGE_EXTENSIONS.has(extension)) throw new Error(`${path.basename(filePath)}은(는) 지원하는 이미지 형식이 아닙니다`)
  const handle = await open(filePath, 'r')
  try {
    const before = await handle.stat()
    if (!before.isFile()) throw new Error(`${path.basename(filePath)}은(는) 파일이 아닙니다`)
    if (before.size > MAX_IMAGE_BYTES) throw new Error(`${path.basename(filePath)}은(는) 10 MiB 제한을 초과합니다`)
    const buffer = Buffer.alloc(before.size)
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0)
    const after = await handle.stat()
    if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new Error(`${path.basename(filePath)}이(가) 읽는 동안 변경되었습니다`)
    }
    const mimeType = extension === '.png' ? 'image/png'
      : extension === '.webp' ? 'image/webp'
        : extension === '.gif' ? 'image/gif'
          : 'image/jpeg'
    const metadata = { name: path.basename(filePath), mimeType, size: before.size, mtimeMs: before.mtimeMs }
    const record = await store.issue(senderId, 'image', filePath, metadata)
    // Unique by itself: a clock reading and a position repeat when images are prepared one at a time.
    return { id: `image-${randomUUID()}`, name: metadata.name, mimeType, token: record.token, data: buffer.toString('base64') }
  } finally {
    await handle.close()
  }
}

/** Issues every file or none: tokens already issued are revoked when one fails. */
export async function imageAttachments(filePaths: readonly string[], store: AttachmentStore, senderId: number): Promise<ImageAttachment[]> {
  const prepared: ImageAttachment[] = []
  try {
    for (const filePath of filePaths) prepared.push(await imageAttachment(filePath, store, senderId))
    return prepared
  } catch (error) {
    const tokens = prepared.flatMap((attachment) => attachment.token ? [attachment.token] : [])
    if (tokens.length > 0) store.revoke(senderId, tokens)
    throw error
  }
}

export function fileMimeType(filePath: string): string | undefined {
  return FILE_MIME_TYPES[path.extname(filePath).toLowerCase()]
}

export async function fileAttachment(filePath: string, store: AttachmentStore, senderId: number): Promise<FileAttachment> {
  const resolved = path.resolve(filePath)
  if (/[\0\r\n]/u.test(resolved)) throw new Error(`${path.basename(filePath)}의 경로에 지원하지 않는 문자가 있습니다`)
  const info = await stat(resolved)
  if (!info.isFile()) throw new Error(`${path.basename(filePath)} is not a file`)
  if (info.size > MAX_FILE_BYTES) throw new Error(`${path.basename(filePath)} exceeds the 25 MiB limit`)
  const name = path.basename(resolved)
  const mimeType = fileMimeType(resolved) ?? 'application/octet-stream'
  const record = await store.issue(senderId, 'file', resolved, { name, mimeType, size: info.size, mtimeMs: info.mtimeMs })
  return { id: `file-${randomUUID()}`, name, mimeType, size: info.size, token: record.token }
}

function confirmationText(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum) throw new Error(`${label} is invalid`)
  return value
}

export function registerSettingsIpcHandlers(
  store: SettingsStore,
  attachments: AttachmentStore,
  security: IpcSecurity,
  onPreferencesSaved?: (preferences: AgentControlPreferences) => Promise<boolean>,
  onGjcUpdated?: () => Promise<void>,
  onViewedSession?: (senderId: number, sessionId: string | null) => void,
  onDesktopIntegration?: (preferences: DesktopIntegrationPreferences) => void,
  appUpdates?: Pick<AppUpdateMonitor, 'status' | 'check'>,
  environment?: { check(): Promise<EnvironmentReport>; due(): boolean },
  quickInputShortcut?: { status(): QuickInputShortcutStatus },
  onLanguage?: (language: UiLanguage) => void,
  onGjcSettingsApplied?: (changes: readonly GjcSettingChange[]) => Promise<void>,
  commandRules?: Pick<CommandRuleStore, 'list' | 'remove'>,
  system?: { info(): Promise<SystemInfo>; revealDataFolder(): Promise<void> },
  installAppUpdate?: () => Promise<AppUpdateInstallResult>,
  projectSettings?: Pick<ProjectSettingsStore, 'list' | 'get' | 'set' | 'lookup'>,
): () => void {
  ipcMain.handle(SETTINGS_IPC.getPreferences, security.guarded(() => store.get()))
  ipcMain.handle(SETTINGS_IPC.chooseWorkspace, security.guarded(async (event, currentPath: unknown) => {
    const current = typeof currentPath === 'string' && path.isAbsolute(currentPath) ? path.dirname(currentPath) : undefined
    const defaultPath = await pickerDirectory(current)
    const selected = await dialog.showOpenDialog(security.owner(event), {
      title: hostText('프로젝트 폴더 선택'),
      defaultPath,
      properties: ['openDirectory', 'dontAddToRecent'],
    })
    return selected.canceled ? null : selected.filePaths[0] ?? null
  }))
  ipcMain.handle(SETTINGS_IPC.inspectWorkspace, security.guarded(async (_event, workspace: unknown): Promise<WorkspaceInspection> => {
    if (typeof workspace !== 'string' || !path.isAbsolute(workspace)) return { broad: false, git: false }
    const broad = isBroadWorkspace(workspace, knownBroadFolders())
    const git = await isGitRepository(workspace)
    // a project that starts new sessions in a worktree by default says so here, with the
    // main working tree the worktree is made from: one answer for the dialog and for ⌘T
    const project = git && projectSettings ? await projectSettings.lookup(workspace).catch(() => undefined) : undefined
    return { broad, git, ...(project?.settings.newSessionWorktree ? { newSessionWorktreeRoot: project.root } : {}) }
  }))
  ipcMain.handle(SETTINGS_IPC.prepareImages, security.guarded(async (event, records: unknown) => {
    if (!Array.isArray(records) || records.some((value) => !value || typeof value !== 'object' || typeof (value as { path?: unknown }).path !== 'string' || !path.isAbsolute((value as { path: string }).path))) {
      throw new Error('이미지 파일이 올바르지 않습니다')
    }
    if (records.length > MAX_IMAGE_COUNT) throw new Error(`이미지는 메시지당 최대 ${MAX_IMAGE_COUNT}장까지 첨부할 수 있습니다`)
    const prepared: ImageAttachment[] = []
    try {
      for (const record of records) {
        const filePath = (record as { path: string }).path
        try { prepared.push(await imageAttachment(filePath, attachments, event.sender.id)) }
        catch (error) {
          console.error(`Image attachment preparation failed for ${path.basename(filePath)}`, error)
          throw new Error(`${path.basename(filePath)}: 이미지를 준비하지 못했습니다`)
        }
      }
      return prepared
    } catch (error) {
      const tokens = prepared.flatMap((attachment) => attachment.token ? [attachment.token] : [])
      if (tokens.length > 0) attachments.revoke(event.sender.id, tokens)
      throw error
    }
  }))
  ipcMain.handle(SETTINGS_IPC.prepareFiles, security.guarded(async (event, records: unknown) => {
    if (!Array.isArray(records) || records.some((value) => !value || typeof value !== 'object' || typeof (value as { path?: unknown }).path !== 'string' || !path.isAbsolute((value as { path: string }).path))) {
      throw new Error('파일이 올바르지 않습니다')
    }
    if (records.length > MAX_FILE_COUNT) throw new Error(`파일은 메시지당 최대 ${MAX_FILE_COUNT}개까지 첨부할 수 있습니다`)
    const prepared: FileAttachment[] = []
    try {
      for (const value of records) {
        const filePath = (value as { path: string }).path
        try { prepared.push(await fileAttachment(filePath, attachments, event.sender.id)) }
        catch (error) {
          console.error(`File attachment preparation failed for ${path.basename(filePath)}`, error)
          throw new Error(`${path.basename(filePath)}: 파일을 준비하지 못했습니다`)
        }
      }
      return prepared
    } catch (error) {
      if (prepared.length > 0)
        attachments.revoke(event.sender.id, prepared.map((attachment) => attachment.token))
      throw error
    }
  }))
  ipcMain.handle(SETTINGS_IPC.discardAttachments, security.guarded((event, tokens: unknown) => {
    if (
      !Array.isArray(tokens) ||
      tokens.length === 0 ||
      tokens.length > MAX_IMAGE_COUNT + MAX_FILE_COUNT ||
      tokens.some((token) => typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/u.test(token))
    ) throw new Error('첨부 권한이 올바르지 않습니다')
    attachments.revoke(event.sender.id, [...new Set(tokens)])
  }))
  ipcMain.handle(SETTINGS_IPC.confirm, security.guarded((event, message: unknown, detail: unknown) =>
    security.confirm(event, {
      message: confirmationText(message, 'Confirmation message', 500),
      detail: detail === undefined ? undefined : confirmationText(detail, 'Confirmation detail', 2000),
    })))
  ipcMain.handle(SETTINGS_IPC.setWorkspaceLabel, security.guarded((_event, label: unknown) => store.setWorkspaceLabel(label)))
  // A reading preference, not a runtime change: it is saved on its own so toggling a
  // reasoning card never raises the whole-settings confirmation a savePreferences
  // call would.
  ipcMain.handle(SETTINGS_IPC.setThoughtsExpanded, security.guarded((_event, expanded: unknown) => {
    if (typeof expanded !== 'boolean') throw new Error('Thought card expansion must be a boolean')
    return store.setThoughtsExpanded(expanded)
  }))
  ipcMain.handle(SETTINGS_IPC.setToolViewMode, security.guarded((_event, mode: unknown) =>
    store.setToolViewMode(mode)))
  ipcMain.handle(SETTINGS_IPC.setNotificationPreferences, security.guarded((_event, value: unknown) =>
    store.setNotificationPreferences(value)))
  ipcMain.handle(SETTINGS_IPC.setDesktopIntegration, security.guarded((_event, value: unknown) => {
    const saved = store.setDesktopIntegration(value)
    onDesktopIntegration?.(saved)
    return saved
  }))
  ipcMain.handle(SETTINGS_IPC.setLanguage, security.guarded((_event, value: unknown) => {
    const saved = store.setLanguage(value)
    setHostLanguage(saved)
    onLanguage?.(saved)
    return saved
  }))
  ipcMain.handle(SETTINGS_IPC.setRunningSubmission, security.guarded((_event, value: unknown) =>
    store.setRunningSubmission(value)))
  // read again where they are used: the agent detector, the environment check, onboarding
  ipcMain.handle(SETTINGS_IPC.setNewSession, security.guarded((_event, value: unknown) =>
    store.setNewSession(value)))
  ipcMain.handle(SETTINGS_IPC.setAgentPreferences, security.guarded((_event, agentKind: unknown, value: unknown) =>
    store.setAgentPreferences(agentKind, value)))
  ipcMain.handle(SETTINGS_IPC.setViewedSession, security.guarded((event, sessionId: unknown) => {
    if (sessionId !== null && (typeof sessionId !== 'string' || !sessionId))
      throw new Error('Viewed session must be a session ID or null')
    onViewedSession?.(event.sender.id, sessionId)
  }))
  ipcMain.handle(SETTINGS_IPC.savePreferences, security.guarded(async (event, preferences: AgentControlPreferences) => {
    const validated = store.validate(preferences)
    await security.authorizeDestructive(event, {
      message: '런타임 설정을 적용할까요? GJC 연결이 다시 시작될 수 있습니다.',
      detail: `${validated.workspace} · ${validated.modelPreset} · ${validated.permissionHandling}`,
      confirmLabel: '적용',
    })
    const saved = store.save(validated)
    const runtimeReconnected = await onPreferencesSaved?.(saved) ?? false
    return { preferences: saved, runtimeReconnected }
  }))
  const executable = () => gjcExecutableOf(store.get(), process.env) || 'gjc'
  ipcMain.handle(SETTINGS_IPC.checkGjcUpdate, security.guarded(() => checkGjcUpdate(executable())))
  ipcMain.handle(SETTINGS_IPC.listGjcSettings, security.guarded(() => listGjcSettings(executable())))
  ipcMain.handle(SETTINGS_IPC.applyGjcSettings, security.guarded(async (event, changes: unknown) => {
    const parsed = gjcSettingChanges(changes)
    // `gjc config set` changes what every GJC session does, the terminal's
    // included, so the batch is confirmed once rather than per toggle.
    await security.authorizeDestructive(event, {
      message: 'GJC 설정을 바꿀까요?',
      detail: [
        hostText('터미널의 GJC에도 같이 적용됩니다.'),
        parsed.map((change) => `${change.key} = ${change.value}`).join('\n'),
      ].join('\n\n'),
      confirmLabel: '적용',
    })
    const listing = await applyGjcSettings(executable(), parsed)
    await onGjcSettingsApplied?.(parsed)
    return listing
  }))
  if (commandRules) {
    ipcMain.handle(SETTINGS_IPC.listCommandRules, security.guarded(() => commandRules.list()))
    ipcMain.handle(SETTINGS_IPC.removeCommandRule, security.guarded((_event, root: unknown, prefix: unknown) => {
      if (typeof root !== 'string' || !root || root.length > 4096) throw new Error('Command rule project is invalid')
      if (typeof prefix !== 'string' || !prefix || prefix.length > 200) throw new Error('Command rule prefix is invalid')
      commandRules.remove(root, prefix)
      return commandRules.list()
    }))
  }
  if (projectSettings) {
    ipcMain.handle(SETTINGS_IPC.listProjectSettings, security.guarded(() => projectSettings.list()))
    ipcMain.handle(SETTINGS_IPC.setProjectSettings, security.guarded(async (event, projectPath: unknown, value: unknown) => {
      if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath) || projectPath.length > 4096 || /[\0\r\n]/u.test(projectPath))
        throw new Error('Project path is invalid')
      const fault = projectSettingsFault(value)
      if (fault) throw new Error(fault)
      const next = parseProjectSettings(value)
      // The script runs commands whenever a worktree of this project is made, so a new or
      // changed one is shown to the user before it is saved, as the host's own prompt.
      if (next.setupScript && next.setupScript !== (await projectSettings.get(projectPath)).setupScript) {
        await security.authorizeDestructive(event, {
          message: 'setup 스크립트를 저장할까요? 이 프로젝트의 새 worktree를 만들 때마다 실행됩니다.',
          detail: `${projectPath}\n\n${next.setupScript.length > 1500 ? `${next.setupScript.slice(0, 1500)}…` : next.setupScript}`,
          confirmLabel: '저장',
        })
      }
      await projectSettings.set(projectPath, next)
      return projectSettings.list()
    }))
  }
  ipcMain.handle(SETTINGS_IPC.installGjcUpdate, security.guarded(async (event) => {
    await security.authorizeDestructive(event, {
      message: 'GJC를 업데이트할까요? 업데이트 후 GJC runtime이 다시 연결됩니다.',
      confirmLabel: '업데이트',
    })
    const status = await installGjcUpdate(executable())
    await onGjcUpdated?.()
    return status
  }))
  if (appUpdates) {
    ipcMain.handle(SETTINGS_IPC.getAppUpdateStatus, security.guarded(() => appUpdates.status()))
    // The user is looking at the answer, so it is shown in the panel rather than
    // announced again as a notification.
    ipcMain.handle(SETTINGS_IPC.checkAppUpdate, security.guarded(() => appUpdates.check({ notify: false })))
    if (installAppUpdate) {
      ipcMain.handle(SETTINGS_IPC.installAppUpdate, security.guarded(async (event) => {
        await security.authorizeDestructive(event, {
          message: 'Peacock을 새 버전으로 바꾸고 앱을 다시 열까요? 지금 열린 세션은 앱이 다시 뜬 뒤에도 남아 있습니다.',
          confirmLabel: '업데이트',
        })
        return installAppUpdate()
      }))
    }
  }
  if (quickInputShortcut)
    ipcMain.handle(SETTINGS_IPC.quickInputShortcutStatus, security.guarded(() => quickInputShortcut.status()))
  if (environment) {
    ipcMain.handle(SETTINGS_IPC.checkEnvironment, security.guarded(() => environment.check()))
    ipcMain.handle(SETTINGS_IPC.environmentCheckDue, security.guarded(() => environment.due()))
  }
  if (system) {
    ipcMain.handle(SETTINGS_IPC.getSystemInfo, security.guarded(() => system.info()))
    ipcMain.handle(SETTINGS_IPC.revealDataFolder, security.guarded(() => system.revealDataFolder()))
  }

  return () => {
    for (const channel of Object.values(SETTINGS_IPC)) ipcMain.removeHandler(channel)
  }
}

function gjcSettingChanges(value: unknown): GjcSettingChange[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100)
    throw new Error('GJC setting changes must be a non-empty list')
  return value.map((entry) => {
    const { key, value: setting } = (entry ?? {}) as Record<string, unknown>
    if (typeof key !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(key))
      throw new Error('Invalid GJC setting key')
    if (typeof setting !== 'boolean' && !(typeof setting === 'number' && Number.isFinite(setting)))
      throw new Error(`Invalid value for GJC setting ${key}`)
    return { key, value: setting }
  })
}
