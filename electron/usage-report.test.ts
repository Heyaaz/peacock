import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const opened = vi.hoisted(() => [] as unknown[])

// Records how the report opens the log, while still using the real SQLite.
vi.mock('node:sqlite', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:sqlite')>()
  class RecordingDatabase extends actual.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof actual.DatabaseSync>) {
      opened.push(args[1])
      super(...args)
    }
  }
  return { ...actual, DatabaseSync: RecordingDatabase }
})

import { DatabaseSync } from 'node:sqlite'
import type { UsageReportQuery } from '../shared/usage-report.js'
import { ManagementService } from './desktop-services.js'
import { gjcStatsDatabasePath, readUsageReport, UsageReportService } from './usage-report.js'

const SCHEMA = `CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_file TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  model TEXT NOT NULL,
  provider TEXT NOT NULL,
  api TEXT NOT NULL DEFAULT 'x',
  timestamp INTEGER NOT NULL,
  stop_reason TEXT NOT NULL,
  error_message TEXT,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL,
  total_tokens INTEGER NOT NULL,
  cost_total REAL NOT NULL,
  agent TEXT NOT NULL DEFAULT 'unknown',
  UNIQUE(session_file, entry_id)
)`

interface Call {
  at: Date
  stop?: string
  folder?: string
  model?: string
  provider?: string
  agent?: string
  input?: number
  output?: number
  read?: number
  write?: number
  cost?: number
}

const directories: string[] = []
const originalZone = process.env.TZ

function scratch(): string {
  const directory = mkdtempSync(path.join(tmpdir(), 'gajae-usage-report-'))
  directories.push(directory)
  return directory
}

function makeLog(calls: Call[], schema = SCHEMA): string {
  const file = path.join(scratch(), 'stats.db')
  const database = new DatabaseSync(file)
  database.exec(schema)
  if (calls.length === 0) {
    database.close()
    return file
  }
  const insert = database.prepare(
    'INSERT INTO messages (session_file, entry_id, folder, model, provider, timestamp, stop_reason, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cost_total, agent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  )
  calls.forEach((call, index) => {
    const input = call.input ?? 10
    const output = call.output ?? 5
    const read = call.read ?? 0
    const write = call.write ?? 0
    insert.run(
      'session.jsonl',
      String(index),
      call.folder ?? '/work/alpha',
      call.model ?? 'gpt-5.5',
      call.provider ?? 'openai-codex',
      call.at.getTime(),
      call.stop ?? 'stop',
      input,
      output,
      read,
      write,
      input + output + read + write,
      call.cost ?? 0.1,
      call.agent ?? 'default',
    )
  })
  database.close()
  return file
}

const query = (overrides: Partial<UsageReportQuery> = {}): UsageReportQuery => ({
  range: '7d',
  interval: 'day',
  groupBy: 'model',
  ...overrides,
})

/** Friday 2026-12-11 at noon, wherever the machine is. */
const now = (): Date => new Date(2026, 11, 11, 12, 0, 0)

beforeEach(() => {
  opened.length = 0
})

afterEach(() => {
  if (originalZone === undefined) delete process.env.TZ
  else process.env.TZ = originalZone
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('gjcStatsDatabasePath', () => {
  const exists = (...present: string[]) => (file: string) => present.includes(file)

  it('sits beside the agent directory', () => {
    expect(gjcStatsDatabasePath({ GJC_CODING_AGENT_DIR: '/data/gjc/agent' }, '/home/me', exists('/data/gjc/stats.db'))).toBe('/data/gjc/stats.db')
    expect(gjcStatsDatabasePath({}, '/home/me', exists('/home/me/.gjc/stats.db'))).toBe('/home/me/.gjc/stats.db')
  })

  it('falls back to the older location when there is none beside the agent directory', () => {
    expect(gjcStatsDatabasePath({ GJC_CODING_AGENT_DIR: '/data/gjc/agent' }, '/home/me', exists('/home/me/.gjc/stats.db'))).toBe('/home/me/.gjc/stats.db')
  })

  it('names the expected place when neither exists', () => {
    expect(gjcStatsDatabasePath({ GJC_CODING_AGENT_DIR: '  ' }, '/home/me', exists())).toBe('/home/me/.gjc/stats.db')
    expect(gjcStatsDatabasePath({ GJC_CODING_AGENT_DIR: '/data/gjc/agent' }, '/home/me', exists())).toBe('/data/gjc/stats.db')
  })
})

describe.each(['Asia/Seoul', 'America/Los_Angeles', 'UTC'])('readUsageReport in %s', (zone) => {
  beforeEach(() => {
    process.env.TZ = zone
  })

  it('sums requests, failures, token kinds and cost by local day', () => {
    const file = makeLog([
      { at: new Date(2026, 11, 10, 9, 0), input: 100, output: 20, read: 300, write: 40, cost: 1.5 },
      { at: new Date(2026, 11, 10, 23, 59, 59, 999), stop: 'error', input: 1, output: 0, cost: 0 },
      { at: new Date(2026, 11, 11, 0, 0, 0, 0), stop: 'aborted', input: 2, output: 0, cost: 0 },
      { at: new Date(2026, 11, 11, 11, 0), stop: 'toolUse', input: 3, output: 1, cost: 0.25 },
      { at: new Date(2026, 11, 11, 11, 30), stop: 'length', input: 4, output: 1, cost: 0.25 },
    ])
    const report = readUsageReport(file, query(), now())
    if (!report.available) throw new Error(`unavailable: ${report.reason} ${report.detail}`)

    const byStart = new Map(report.periods.map((period) => [period.start, period.totals]))
    // the day ends at its last millisecond: 23:59:59.999 is the 10th, 00:00:00.000 the 11th
    expect(byStart.get('2026-12-10')).toMatchObject({
      requests: 2,
      failedRequests: 1,
      inputTokens: 101,
      cacheReadTokens: 300,
      cacheWriteTokens: 40,
      outputTokens: 20,
      totalTokens: 461,
      cost: 1.5,
    })
    expect(byStart.get('2026-12-11')).toMatchObject({ requests: 3, failedRequests: 1, inputTokens: 9, outputTokens: 2 })
    // only error and aborted are failures: stop, toolUse and length are calls that went through
    expect(report.totals.failedRequests).toBe(2)
    expect(report.totals).toMatchObject({ requests: 5, totalTokens: 461 + 2 + 4 + 5 })
    expect(report.from).toBe('2026-12-05')
    expect(report.to).toBe('2026-12-11')
  })

  it('takes the range from its first local midnight', () => {
    const file = makeLog([
      { at: new Date(2026, 11, 4, 23, 59, 59, 999), input: 1000 }, // the day before a 7-day range
      { at: new Date(2026, 11, 5, 0, 0, 0, 0), input: 7 },
      { at: new Date(2026, 11, 12, 0, 0, 0, 0), input: 5000 }, // tomorrow
    ])
    const report = readUsageReport(file, query(), now())
    if (!report.available) throw new Error('unavailable')
    expect(report.totals.requests).toBe(1)
    expect(report.totals.inputTokens).toBe(7)
    expect(report.periods[0]).toMatchObject({ start: '2026-12-05' })
    expect(report.periods[0]?.totals.requests).toBe(1)
  })

  it('groups by model with the provider in the key', () => {
    const file = makeLog([
      { at: new Date(2026, 11, 10, 9), provider: 'openai-codex', model: 'gpt-5.5', input: 50 },
      { at: new Date(2026, 11, 10, 10), provider: 'anthropic', model: 'claude-fable-1', input: 20 },
      { at: new Date(2026, 11, 10, 11), provider: 'openrouter', model: 'claude-fable-1', input: 10 },
    ])
    const report = readUsageReport(file, query({ groupBy: 'model' }), now())
    if (!report.available) throw new Error('unavailable')
    expect(report.groups.map((group) => [group.key, group.name])).toEqual([
      ['openai-codex/gpt-5.5', 'gpt-5.5'],
      ['anthropic/claude-fable-1', 'claude-fable-1 · anthropic'],
      ['openrouter/claude-fable-1', 'claude-fable-1 · openrouter'],
    ])
  })

  it('groups by project folder, naming it by its last segment', () => {
    const file = makeLog([
      { at: new Date(2026, 11, 10, 9), folder: '/Users/me/pro/moa', input: 50 },
      { at: new Date(2026, 11, 10, 10), folder: '/Users/me/pro/moa/sub', input: 20 },
    ])
    const report = readUsageReport(file, query({ groupBy: 'project' }), now())
    if (!report.available) throw new Error('unavailable')
    expect(report.groups.map((group) => [group.key, group.name, group.title])).toEqual([
      ['/Users/me/pro/moa', 'moa', '/Users/me/pro/moa'],
      ['/Users/me/pro/moa/sub', 'sub', '/Users/me/pro/moa/sub'],
    ])
  })

  it('groups by agent role as GJC wrote it', () => {
    const file = makeLog([
      { at: new Date(2026, 11, 10, 9), agent: 'default', input: 50 },
      { at: new Date(2026, 11, 10, 10), agent: 'executor', input: 30 },
      { at: new Date(2026, 11, 10, 11), agent: 'unknown', input: 20 },
    ])
    const report = readUsageReport(file, query({ groupBy: 'agent' }), now())
    if (!report.available) throw new Error('unavailable')
    expect(report.groups.map((group) => group.key)).toEqual(['default', 'executor', 'unknown'])
  })

  it('buckets a week from Monday and a month from the first', () => {
    const file = makeLog([
      { at: new Date(2026, 11, 6, 12), input: 1 }, // Sunday
      { at: new Date(2026, 11, 7, 12), input: 2 }, // Monday
      { at: new Date(2026, 10, 30, 12), input: 4 }, // last day of November
    ])
    const weekly = readUsageReport(file, query({ range: '30d', interval: 'week' }), now())
    if (!weekly.available) throw new Error('unavailable')
    const week = (start: string) => weekly.periods.find((period) => period.start === start)?.totals.inputTokens
    expect(week('2026-11-30')).toBe(4 + 1) // Mon 11-30 .. Sun 12-06
    expect(week('2026-12-07')).toBe(2)

    const monthly = readUsageReport(file, query({ range: '12m', interval: 'month' }), now())
    if (!monthly.available) throw new Error('unavailable')
    expect(monthly.periods.find((period) => period.start === '2026-11-01')?.totals.inputTokens).toBe(4)
    expect(monthly.periods.find((period) => period.start === '2026-12-01')?.totals.inputTokens).toBe(3)
  })
})

describe('readUsageReport against a log it cannot use', () => {
  it('says there is no log when the file is missing, and creates nothing', () => {
    const file = path.join(scratch(), 'missing', 'stats.db')
    expect(readUsageReport(file, query(), now())).toEqual({ available: false, reason: 'no-database' })
    expect(() => statSync(file)).toThrow()
  })

  it('is unavailable when a column the report reads is missing', () => {
    const file = makeLog([], SCHEMA.replace('  cost_total REAL NOT NULL,\n', ''))
    const report = readUsageReport(file, query(), now())
    expect(report).toMatchObject({ available: false, reason: 'schema' })
    expect(report.available === false && report.detail).toContain('cost_total')
  })

  it('is unavailable when there is no messages table', () => {
    const file = path.join(scratch(), 'stats.db')
    const database = new DatabaseSync(file)
    database.exec('CREATE TABLE other (id INTEGER)')
    database.close()
    expect(readUsageReport(file, query(), now())).toMatchObject({ available: false, reason: 'schema' })
  })

  it('only needs the agent column to group by agent', () => {
    const withoutAgent = SCHEMA.replace("  agent TEXT NOT NULL DEFAULT 'unknown',\n", '')
    const file = makeLog([], withoutAgent)
    expect(readUsageReport(file, query({ groupBy: 'model' }), now()).available).toBe(true)
    expect(readUsageReport(file, query({ groupBy: 'agent' }), now())).toMatchObject({ available: false, reason: 'schema' })
  })

  it('reports a file that is not a database as unreadable', () => {
    const file = path.join(scratch(), 'stats.db')
    writeFileSync(file, 'this is not a sqlite database, only text that is long enough to look like one'.repeat(20))
    expect(readUsageReport(file, query(), now())).toMatchObject({ available: false, reason: 'read-failed' })
  })
})

describe('readUsageReport and the log it reads', () => {
  it('opens the log read-only and leaves its bytes alone', () => {
    const file = makeLog([{ at: new Date(2026, 11, 10, 9) }])
    const digest = () => createHash('sha256').update(readFileSync(file)).digest('hex')
    const before = digest()
    opened.length = 0
    const report = readUsageReport(file, query(), now())
    expect(report.available).toBe(true)
    expect(opened).toEqual([{ readOnly: true }])
    expect(digest()).toBe(before)
  })

  it('reads a log GJC is still writing in WAL mode', () => {
    const file = makeLog([{ at: new Date(2026, 11, 10, 9), input: 10 }])
    const writer = new DatabaseSync(file)
    writer.exec('PRAGMA journal_mode = WAL')
    try {
      writer
        .prepare(
          "INSERT INTO messages (session_file, entry_id, folder, model, provider, timestamp, stop_reason, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, cost_total) VALUES ('s', 'late', '/x', 'm', 'p', ?, 'stop', 5, 0, 0, 0, 5, 0)",
        )
        .run(new Date(2026, 11, 11, 10).getTime())
      const report = readUsageReport(file, query(), now())
      if (!report.available) throw new Error(`unavailable: ${report.detail}`)
      expect(report.totals.requests).toBe(2)
    } finally {
      writer.close()
    }
  })
})

describe('UsageReportService', () => {
  function service(options: { sync?: (workspace: string) => Promise<void>; file?: string } = {}) {
    let clock = now().getTime()
    const sync = vi.fn(options.sync ?? (async () => undefined))
    const file = options.file ?? makeLog([{ at: new Date(2026, 11, 10, 9) }])
    const usage = new UsageReportService({ sync, databasePath: () => file, now: () => clock })
    return {
      usage,
      sync,
      advance: (ms: number) => {
        clock += ms
      },
    }
  }

  it('synchronizes once, then reads from the log until the synchronization is a minute old', async () => {
    const { usage, sync, advance } = service()
    const first = await usage.getReport('/work', query())
    expect(first).toMatchObject({ available: true, stale: false })
    expect(sync).toHaveBeenCalledTimes(1)
    expect(sync).toHaveBeenCalledWith('/work')

    advance(59_999)
    await usage.getReport('/work', query())
    expect(sync).toHaveBeenCalledTimes(1)

    advance(2)
    await usage.getReport('/work', query())
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('shares one synchronization between requests that arrive together', async () => {
    let finish: () => void = () => undefined
    const { usage, sync } = service({ sync: () => new Promise<void>((resolve) => (finish = resolve)) })
    const reports = Promise.all([
      usage.getReport('/work', query()),
      usage.getReport('/work', query({ groupBy: 'agent' })),
      usage.getReport('/work', query({ range: '90d' })),
    ])
    await Promise.resolve()
    expect(sync).toHaveBeenCalledTimes(1)
    finish()
    const results = await reports
    expect(results.every((report) => report.available && !report.stale)).toBe(true)
    expect(sync).toHaveBeenCalledTimes(1)
  })

  it('still reads the log when the synchronization fails, and says it may be stale', async () => {
    const { usage, sync, advance } = service({ sync: async () => Promise.reject(new Error('gjc not found')) })
    const report = await usage.getReport('/work', query())
    expect(report).toMatchObject({ available: true, stale: true, syncError: 'gjc not found' })
    if (report.available) expect(report.totals.requests).toBe(1)

    // a failure is not asked again at once: every control change would wait for it
    advance(10_000)
    expect(await usage.getReport('/work', query())).toMatchObject({ stale: true, syncError: 'gjc not found' })
    expect(sync).toHaveBeenCalledTimes(1)
    advance(6_000)
    await usage.getReport('/work', query())
    expect(sync).toHaveBeenCalledTimes(2)
  })

  it('recovers once a synchronization succeeds', async () => {
    let fail = true
    const { usage, advance } = service({
      sync: async () => {
        if (fail) throw new Error('boom')
      },
    })
    expect(await usage.getReport('/work', query())).toMatchObject({ stale: true })
    fail = false
    advance(16_000)
    const report = await usage.getReport('/work', query())
    expect(report).toMatchObject({ stale: false })
    expect(report.available && report.syncError).toBeFalsy()
    expect(report.available && report.syncedAt).toBeTruthy()
  })

  it('treats a synchronization another command did as fresh', async () => {
    const { usage, sync } = service()
    usage.noteSynced()
    await usage.getReport('/work', query())
    expect(sync).not.toHaveBeenCalled()
  })

  it('answers unavailable, with the synchronization error, when there is no log to read', async () => {
    const { usage } = service({
      sync: async () => Promise.reject(new Error('gjc not found')),
      file: path.join(scratch(), 'stats.db'),
    })
    expect(await usage.getReport('/work', query())).toEqual({
      available: false,
      reason: 'no-database',
      detail: 'gjc not found',
    })
  })
})

describe('ManagementService.getUsageReport', () => {
  it('synchronizes through the same stats command the settings snapshot runs, then reads the log', async () => {
    const file = makeLog([{ at: new Date() }])
    const runner = vi.fn().mockImplementation((_executable: string, args: string[]) => {
      if (args[0] === 'stats') return Promise.resolve({ stdout: 'Syncing session files...\n{"overall":{},"byModel":[]}', stderr: '' })
      return Promise.resolve({ stdout: '{}', stderr: '' })
    })
    const management = new ManagementService('/usr/bin/gjc', runner as never, () => file)

    const report = await management.getUsageReport('/tmp', query())
    expect(report).toMatchObject({ available: true, stale: false })
    expect(runner).toHaveBeenCalledTimes(1)
    expect(runner.mock.calls[0]?.[1]).toEqual(['stats', '--json'])

    await management.getUsageReport('/tmp', query({ groupBy: 'project' }))
    expect(runner).toHaveBeenCalledTimes(1)
  })

  it('refuses a workspace that is not an absolute path', async () => {
    const management = new ManagementService('/usr/bin/gjc', vi.fn() as never, () => '/nowhere/stats.db')
    await expect(management.getUsageReport('relative/path', query())).rejects.toThrow(/absolute/)
  })
})
