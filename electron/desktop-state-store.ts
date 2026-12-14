import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export interface DesktopState {
  announcedAppVersion?: string
  environmentReady?: boolean
  onboarded?: boolean
}

export class DesktopStateStore {
  private readonly filePath: string
  private state: DesktopState

  constructor(userDataDirectory: string) {
    this.filePath = path.join(userDataDirectory, 'agent-control-desktop-state.json')
    this.state = this.read()
  }

  get(): DesktopState {
    return { ...this.state }
  }

  update(patch: Partial<DesktopState>): void {
    const next = { ...this.state, ...patch }
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    const temporaryPath = `${this.filePath}.tmp`
    writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
    renameSync(temporaryPath, this.filePath)
    this.state = next
  }

  private read(): DesktopState {
    try {
      const value = JSON.parse(readFileSync(this.filePath, 'utf8')) as Record<string, unknown>
      return {
        ...(typeof value.announcedAppVersion === 'string'
          ? { announcedAppVersion: value.announcedAppVersion }
          : {}),
        ...(value.environmentReady === true ? { environmentReady: true } : {}),
        ...(value.onboarded === true ? { onboarded: true } : {}),
      }
    } catch {
      return {}
    }
  }
}
