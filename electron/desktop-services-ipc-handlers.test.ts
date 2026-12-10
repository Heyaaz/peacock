import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_SERVICES_IPC } from '../shared/desktop-services-ipc.js'
import type { UsageReport } from '../shared/usage-report.js'
import type { ManagementService } from './desktop-services.js'
import type { IpcSecurity } from './ipc-security.js'

const handled = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handled.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      handled.delete(channel)
    },
  },
}))

import { registerDesktopServicesIpcHandlers } from './desktop-services-ipc-handlers.js'

const REPORT: UsageReport = { available: false, reason: 'no-database' }

function register() {
  const getUsageReport = vi.fn(async (): Promise<UsageReport> => REPORT)
  const management = { getUsageReport } as unknown as ManagementService
  const security = { guarded: (handler: (...args: unknown[]) => unknown) => handler } as unknown as IpcSecurity
  const dispose = registerDesktopServicesIpcHandlers(management, security)
  const call = (...args: unknown[]) => {
    const handler = handled.get(DESKTOP_SERVICES_IPC.management.getUsageReport)
    if (!handler) throw new Error('getUsageReport is not registered')
    return handler({}, ...args)
  }
  return { getUsageReport, dispose, call }
}

afterEach(() => {
  handled.clear()
})

describe('usage report channel', () => {
  it('hands a valid query to the service with only its three fields', async () => {
    const { call, getUsageReport } = register()
    await expect(call('/Users/me/work', { range: '90d', interval: 'week', groupBy: 'project', injected: true })).resolves.toEqual(REPORT)
    expect(getUsageReport).toHaveBeenCalledWith('/Users/me/work', { range: '90d', interval: 'week', groupBy: 'project' })
  })

  it.each([
    ['a range outside the presets', { range: '1y', interval: 'day', groupBy: 'model' }],
    ['an interval outside the choices', { range: '7d', interval: 'hour', groupBy: 'model' }],
    ['a grouping outside the choices', { range: '7d', interval: 'day', groupBy: 'person' }],
    ['a missing field', { range: '7d', interval: 'day' }],
    ['a query that is not an object', 'model'],
    ['no query', undefined],
  ])('rejects %s without reading anything', async (_name, query) => {
    const { call, getUsageReport } = register()
    await expect(Promise.resolve().then(() => call('/Users/me/work', query))).rejects.toThrow(/Usage report/)
    expect(getUsageReport).not.toHaveBeenCalled()
  })

  it.each([
    ['a relative workspace', 'work'],
    ['an empty workspace', ''],
    ['a workspace that is not a string', 7],
    ['a workspace with a NUL', '/work\0/x'],
  ])('rejects %s', async (_name, workspace) => {
    const { call, getUsageReport } = register()
    await expect(Promise.resolve().then(() => call(workspace, { range: '7d', interval: 'day', groupBy: 'model' }))).rejects.toThrow()
    expect(getUsageReport).not.toHaveBeenCalled()
  })

  it('is removed with the rest of the management channels', () => {
    const { dispose } = register()
    expect(handled.has(DESKTOP_SERVICES_IPC.management.getUsageReport)).toBe(true)
    dispose()
    expect(handled.has(DESKTOP_SERVICES_IPC.management.getUsageReport)).toBe(false)
  })
})
