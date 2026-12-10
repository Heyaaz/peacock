import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  UsageReport,
  UsageReportBody,
  UsageReportGroupBy,
  UsageReportQuery,
  UsageReportUnavailable,
} from '../shared/usage-report.js'
import {
  buildUsageReport,
  usageRangeBounds,
  usageRangeDays,
  type UsageDayRow,
} from '../shared/usage-report-model.js'

/** How long a synchronization of GJC's log stays good enough to read from. */
const SYNC_MAX_AGE_MS = 60_000
/** A failed synchronization is not asked again at once: every control change would wait for it. */
const FAILED_SYNC_RETRY_MS = 15_000
const BUSY_TIMEOUT_MS = 2_000

/** The stop reasons that count a call as failed: the provider errored, or the call was cut off. */
export const FAILED_STOP_REASONS = ['error', 'aborted'] as const

/**
 * GJC's call log. It sits beside the agent directory (`GJC_CODING_AGENT_DIR`, `~/.gjc/agent` by
 * default), and an older GJC kept it at `~/.gjc/stats.db`.
 */
export function gjcStatsDatabasePath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  exists: (file: string) => boolean = existsSync,
): string {
  const agentDirectory = env.GJC_CODING_AGENT_DIR?.trim() || path.join(home, '.gjc/agent')
  const beside = path.join(path.dirname(agentDirectory), 'stats.db')
  if (exists(beside)) return beside
  const legacy = path.join(home, '.gjc/stats.db')
  return exists(legacy) ? legacy : beside
}

interface Grouping {
  /** SQL for the key a group is told apart by. */
  key: string
  /** SQL for the name shown for it; the window words the rest from the key. */
  name: string
  /** The columns it reads, beyond the ones every grouping reads. */
  columns: readonly string[]
}

// Fixed text, never built from the query: the query only picks one of these.
const GROUPINGS: Record<UsageReportGroupBy, Grouping> = {
  model: { key: "provider || '/' || model", name: 'model', columns: ['provider', 'model'] },
  project: { key: 'folder', name: "''", columns: ['folder'] },
  agent: { key: "COALESCE(agent, 'unknown')", name: "''", columns: ['agent'] },
}

const BASE_COLUMNS = [
  'timestamp',
  'stop_reason',
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'total_tokens',
  'cost_total',
] as const

function usageSql(grouping: Grouping): string {
  const failed = FAILED_STOP_REASONS.map((reason) => `'${reason}'`).join(', ')
  return `SELECT strftime('%Y-%m-%d', timestamp / 1000, 'unixepoch', 'localtime') AS day,
       ${grouping.key} AS group_key,
       ${grouping.name} AS group_name,
       COUNT(*) AS requests,
       SUM(CASE WHEN stop_reason IN (${failed}) THEN 1 ELSE 0 END) AS failed_requests,
       SUM(input_tokens) AS input_tokens,
       SUM(cache_read_tokens) AS cache_read_tokens,
       SUM(cache_write_tokens) AS cache_write_tokens,
       SUM(output_tokens) AS output_tokens,
       SUM(total_tokens) AS total_tokens,
       SUM(cost_total) AS cost
  FROM messages
 WHERE timestamp >= ? AND timestamp < ?
 GROUP BY day, group_key, group_name`
}

function count(value: unknown): number {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function failure(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300)
}

export type UsageReportRead = UsageReportBody | UsageReportUnavailable

/**
 * Reads one report from GJC's log.
 *
 * GJC keeps writing this database while the app runs, so it is opened read-only and closed
 * again. A log that is missing, or not shaped the way this reads it, is an answer — "unavailable"
 * — rather than an exception, since the window has a summary to show in its place.
 */
export function readUsageReport(
  databasePath: string,
  query: UsageReportQuery,
  now: Date = new Date(),
): UsageReportRead {
  if (!existsSync(databasePath)) return { available: false, reason: 'no-database' }
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(databasePath, { readOnly: true })
    database.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
    const present = new Set(
      database.prepare('PRAGMA table_info(messages)').all().map((column) => String(column.name)),
    )
    const grouping = GROUPINGS[query.groupBy]
    const missing = [...BASE_COLUMNS, ...grouping.columns].filter((column) => !present.has(column))
    if (present.size === 0) return { available: false, reason: 'schema', detail: 'messages table not found' }
    if (missing.length > 0)
      return { available: false, reason: 'schema', detail: `messages is missing ${missing.join(', ')}` }

    const { fromMs, toMs } = usageRangeBounds(usageRangeDays(query.range, now))
    const rows = database.prepare(usageSql(grouping)).all(fromMs, toMs).map((row): UsageDayRow => ({
      day: String(row.day),
      key: String(row.group_key),
      name: String(row.group_name),
      requests: count(row.requests),
      failedRequests: count(row.failed_requests),
      inputTokens: count(row.input_tokens),
      cacheReadTokens: count(row.cache_read_tokens),
      cacheWriteTokens: count(row.cache_write_tokens),
      outputTokens: count(row.output_tokens),
      totalTokens: count(row.total_tokens),
      cost: count(row.cost),
    }))
    return buildUsageReport(rows, query, now)
  } catch (error) {
    return { available: false, reason: 'read-failed', detail: failure(error) }
  } finally {
    try {
      database?.close()
    } catch {
      // Nothing was written, so there is nothing a failed close could lose.
    }
  }
}

export interface UsageReportServiceOptions {
  /** Brings GJC's log up to date (`gjc stats` reads the session files into it). */
  sync: (workspace: string) => Promise<void>
  databasePath?: () => string
  now?: () => number
  syncMaxAgeMs?: number
  failedSyncRetryMs?: number
}

interface SyncOutcome {
  stale: boolean
  error?: string
}

/**
 * Serves the usage report: it brings GJC's log up to date when the last synchronization is more
 * than a minute old, then reads the report. Requests that arrive while one is running share it.
 * A synchronization that fails still lets the log be read, marked stale.
 */
export class UsageReportService {
  private inFlight: Promise<SyncOutcome> | undefined
  private lastSyncAt: number | undefined
  private lastFailure: { at: number; message: string } | undefined
  private readonly sync: UsageReportServiceOptions['sync']
  private readonly databasePath: () => string
  private readonly now: () => number
  private readonly syncMaxAgeMs: number
  private readonly failedSyncRetryMs: number

  constructor(options: UsageReportServiceOptions) {
    this.sync = options.sync
    this.databasePath = options.databasePath ?? (() => gjcStatsDatabasePath())
    this.now = options.now ?? Date.now
    this.syncMaxAgeMs = options.syncMaxAgeMs ?? SYNC_MAX_AGE_MS
    this.failedSyncRetryMs = options.failedSyncRetryMs ?? FAILED_SYNC_RETRY_MS
  }

  /** Another command already brought the log up to date (`gjc stats` run for the settings snapshot). */
  noteSynced(): void {
    this.lastSyncAt = this.now()
    this.lastFailure = undefined
  }

  async getReport(workspace: string, query: UsageReportQuery): Promise<UsageReport> {
    const outcome = await this.ensureSynced(workspace)
    const report = readUsageReport(this.databasePath(), query, new Date(this.now()))
    if (!report.available) {
      return outcome.error && !report.detail ? { ...report, detail: outcome.error } : report
    }
    return {
      ...report,
      stale: outcome.stale,
      ...(this.lastSyncAt === undefined ? {} : { syncedAt: new Date(this.lastSyncAt).toISOString() }),
      ...(outcome.error ? { syncError: outcome.error } : {}),
    }
  }

  private ensureSynced(workspace: string): Promise<SyncOutcome> {
    if (this.inFlight) return this.inFlight
    const now = this.now()
    if (this.lastSyncAt !== undefined && now - this.lastSyncAt < this.syncMaxAgeMs)
      return Promise.resolve({ stale: false })
    if (this.lastFailure && now - this.lastFailure.at < this.failedSyncRetryMs)
      return Promise.resolve({ stale: true, error: this.lastFailure.message })
    const run = this.synchronize(workspace).finally(() => {
      if (this.inFlight === run) this.inFlight = undefined
    })
    this.inFlight = run
    return run
  }

  private async synchronize(workspace: string): Promise<SyncOutcome> {
    try {
      await this.sync(workspace)
      this.lastSyncAt = this.now()
      this.lastFailure = undefined
      return { stale: false }
    } catch (error) {
      const message = failure(error)
      this.lastFailure = { at: this.now(), message }
      return { stale: true, error: message }
    }
  }
}
