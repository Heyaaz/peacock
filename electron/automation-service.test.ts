import { describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { AUTOMATION_LAST_STEP_NOTICE, withLastStepNotice } from '../shared/automation-step-limit.js'
import {
  AutomationService,
  automationPlist,
  automationRunPlan,
  catchUpDecision,
  latestScheduledOccurrence,
  launchCalendarInterval,
  validateAutomationInput,
} from './automation-service.js'

describe('automation service contracts', () => {
  it('validates absolute workspace and bounded schedule', () => {
    expect(() => validateAutomationInput({ name: 'x', prompt: 'p', workspace: 'relative', schedule: { kind: 'daily', time: '09:00' }, enabled: true, worktree: false })).toThrow()
    expect(validateAutomationInput({ name: 'x', prompt: 'p', workspace: '/tmp/project', schedule: { kind: 'weekly', time: '09:00', weekday: 2 }, enabled: true, worktree: false }).schedule.weekday).toBe(2)
  })
  it('maps schedule and never embeds prompt in plist', () => {
    expect(launchCalendarInterval({ kind: 'weekly', time: '03:04', weekday: 6 })).toEqual({ Weekday: 6, Hour: 3, Minute: 4 })
    expect(launchCalendarInterval({ kind: 'weekdays', time: '03:04' })).toEqual([1, 2, 3, 4, 5].map((Weekday) => ({ Weekday, Hour: 3, Minute: 4 })))
    const plist = automationPlist('com.gajae.x', '/Applications/Electron', '/tmp/worker.js', '/tmp/config.json', { kind: 'daily', time: '03:04' })
    expect(plist).toContain('ELECTRON_RUN_AS_NODE')
    expect(plist).not.toContain('prompt')
  })
  it('persists lifecycle, prevents overlap, and constructs bounded GJC arguments', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-'))
    const launchCalls: string[][] = []
    const spawnCalls: Array<{ executable: string; args: string[]; options: Record<string, unknown> }> = []
    const spawnProcess = ((executable: string, args: string[], options: Record<string, unknown>) => {
      spawnCalls.push({ executable, args, options })
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean }
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true
      setTimeout(() => child.emit('close', 0), 20)
      return child
    }) as never
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'darwin', launchctl: (args) => { launchCalls.push(args) }, spawnProcess })
    const created = await service.create({ name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'weekdays', time: '09:30' }, enabled: true, modelProfile: 'codex-medium', thinking: 'high', worktree: true })
    expect((await service.list()).map((item) => item.id)).toEqual([created.id])
    expect(launchCalls.some((call) => call[0] === 'load')).toBe(true)
    const concurrent = await Promise.all([service.runNow(created.id), service.runNow(created.id)])
    expect(concurrent.map((run) => run.status).sort()).toEqual(['completed', 'skipped'])
    expect(concurrent.find((run) => run.status === 'completed')).toMatchObject({ exitCode: 0 })
    expect(spawnCalls[0]).toMatchObject({ executable: '/usr/local/bin/gjc', args: ['--print', '--mpreset', 'codex-medium', '--thinking', 'high', '--worktree', withLastStepNotice('Review changes')], options: { cwd: '/tmp', shell: false } })
    await service.updateEnabled(created.id, false)
    expect((await service.list())[0]?.enabled).toBe(false)
    await service.delete(created.id)
    expect(await service.list()).toEqual([])
  })

  it('keeps the lock until a timed-out child confirms it exited', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-timeout-'))
    const signals: string[] = []
    const children: EventEmitter[] = []
    let spawned = 0
    const spawnProcess = (() => {
      spawned += 1
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid?: number; kill(signal: string): boolean }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.pid = 4321
      children.push(child)
      // The first child ignores both signals and never emits close. The second
      // completes normally once the retry is allowed to start.
      child.kill = (signal: string) => {
        signals.push(signal)
        return true
      }
      if (spawned > 1) setTimeout(() => child.emit('close', 0), 5)
      return child
    }) as never
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess, timeoutMs: 10, killGraceMs: 20 })
    const created = await service.create({ name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily', time: '09:30' }, enabled: true, worktree: false })

    const timedOut = await service.runNow(created.id)
    expect(timedOut.status).toBe('failed')
    expect(timedOut.error).toContain('exceeded 10ms')
    expect(timedOut.error).toContain('did not confirm termination')
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])

    // The first process never proved it exited, so the workspace lock stays and a
    // second run must not start while the old process may still be alive.
    const blocked = await service.runNow(created.id)
    expect(blocked.status).toBe('skipped')
    expect(spawned).toBe(1)

    // The process exits after the response already reported an unconfirmed stop.
    // That late close is proof the workspace is free, so the lock must be released
    // then -- waiting for the next app restart would strand the automation.
    children[0]!.emit('close', 0)
    await vi.waitFor(async () => {
      expect(await readdir(directory)).not.toContain(`.run-${created.id}.lock`)
    }, { timeout: 2000 })
    const retried = await service.runNow(created.id)
    expect(retried.status).toBe('completed')
    expect(spawned).toBe(2)
  })

  it('releases the lock when a timed-out child exits during the grace period', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-grace-'))
    let spawned = 0
    const spawnProcess = (() => {
      spawned += 1
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid?: number; kill(): boolean }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.pid = 4321
      child.kill = () => {
        setTimeout(() => child.emit('close', null), 5)
        return true
      }
      return child
    }) as never
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess, timeoutMs: 10, killGraceMs: 50 })
    const created = await service.create({ name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily', time: '09:30' }, enabled: true, worktree: false })

    const timedOut = await service.runNow(created.id)
    expect(timedOut.status).toBe('failed')
    expect(timedOut.error).toContain('was terminated')

    const retried = await service.runNow(created.id)
    expect(retried.status).toBe('failed')
    expect(spawned).toBe(2)
  })

  it('refuses to treat an unreadable definition file as empty', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-corrupt-'))
    const file = path.join(directory, 'automations.json')
    const corrupt = '{"name":"kept but unfinished"'
    await writeFile(file, corrupt)
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none' })

    await expect(service.list()).rejects.toThrow(/손상/u)
    await expect(
      service.create({ name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily', time: '09:30' }, enabled: true, worktree: false }),
    ).rejects.toThrow(/손상/u)

    // The unreadable document was neither overwritten nor silently discarded.
    expect(await readFile(file, 'utf8')).toBe(corrupt)
    const evidence = (await readdir(directory)).filter((name) => name.startsWith('automations.json.corrupt-'))
    expect(evidence).toHaveLength(1)
    expect(await readFile(path.join(directory, evidence[0]), 'utf8')).toBe(corrupt)
  })

  it('serializes concurrent definition changes instead of losing a save', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-concurrent-'))
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none' })
    const created = await Promise.all(
      Array.from({ length: 10 }, (_value, index) =>
        service.create({ name: `Review ${index}`, prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily', time: '09:30' }, enabled: index % 2 === 0, worktree: false }),
      ),
    )
    const persisted = await service.list()
    expect(persisted).toHaveLength(10)
    expect(new Set(persisted.map((item) => item.id))).toEqual(new Set(created.map((item) => item.id)))
    expect(new Set(persisted.map((item) => item.name)).size).toBe(10)

    // A disabled update racing a delete must not resurrect the deleted record.
    const [keep] = created
    await Promise.all([
      service.updateEnabled(keep.id, false),
      service.delete(created[1].id),
      service.delete(created[2].id),
    ])
    const after = await service.list()
    expect(after).toHaveLength(8)
    expect(after.find((item) => item.id === keep.id)?.enabled).toBe(false)
  })

  it('releases the lock when the starting history write fails', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-history-'))
    let spawned = 0
    const spawnProcess = (() => {
      spawned += 1
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid?: number; kill(): boolean }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.pid = 1234
      child.kill = () => true
      setTimeout(() => child.emit('close', 0), 5)
      return child
    }) as never
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess })
    const created = await service.create({ name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily', time: '09:30' }, enabled: true, worktree: false })

    // A file where the runs directory belongs makes the initial history write fail.
    await writeFile(path.join(directory, 'runs'), 'not a directory')
    await expect(service.runNow(created.id)).rejects.toThrow()

    // The failed start left no lock, so the next attempt can run once the history
    // destination is usable again.
    await rm(path.join(directory, 'runs'), { force: true })
    const retried = await service.runNow(created.id)
    expect(retried.status).toBe('completed')
    expect(spawned).toBe(1)
  })

  it('recovers a lock whose owner process is dead', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-stale-'))
    let spawned = 0
    const spawnProcess = (() => {
      spawned += 1
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid?: number; kill(): boolean }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.pid = 1234
      child.kill = () => true
      setTimeout(() => child.emit('close', 0), 5)
      return child
    }) as never
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess })
    const created = await service.create({ name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily', time: '09:30' }, enabled: true, worktree: false })

    const lock = path.join(directory, `.run-${created.id}.lock`)
    await mkdir(lock)
    // 999999 is beyond the usable pid range, so no process can own it.
    await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: 999999, token: 'dead', startedAt: new Date().toISOString(), automationId: created.id }))
    const recovered = await service.runNow(created.id)
    expect(recovered.status).toBe('completed')
    expect(spawned).toBe(1)
  })

  it('does not remove a lock held by a live process', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-live-'))
    let spawned = 0
    const spawnProcess = (() => {
      spawned += 1
      throw new Error('must not spawn while another run is live')
    }) as never
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess })
    const created = await service.create({ name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily', time: '09:30' }, enabled: true, worktree: false })

    const lock = path.join(directory, `.run-${created.id}.lock`)
    await mkdir(lock)
    await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'live', startedAt: new Date().toISOString(), automationId: created.id }))
    const blocked = await service.runNow(created.id)
    expect(blocked.status).toBe('skipped')
    expect(spawned).toBe(0)
    expect(await readFile(path.join(lock, 'owner.json'), 'utf8')).toContain('live')
  })

  it('records a child process error event instead of crashing the worker', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-error-'))
    let spawned = 0
    const spawnProcess = (() => {
      spawned += 1
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid?: number; kill(): boolean }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.kill = () => true
      if (spawned === 1) {
        // A missing executable reports asynchronously; close is not guaranteed.
        child.pid = undefined
        setTimeout(() => child.emit('error', Object.assign(new Error('spawn gjc ENOENT'), { code: 'ENOENT' })), 10)
      } else {
        child.pid = 1234
        setTimeout(() => child.emit('close', 0), 10)
      }
      return child
    }) as never
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess })
    const created = await service.create({ name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily', time: '09:30' }, enabled: true, worktree: false })

    const failed = await service.runNow(created.id)
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('ENOENT')

    // The completion path released the lock: the next attempt really runs.
    const retried = await service.runNow(created.id)
    expect(retried.status).toBe('completed')
    expect(spawned).toBe(2)
  })

  it('observes a child that exits while the pid record is still being written', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-early-exit-'))
    const spawnProcess = (() => {
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid?: number; kill(): boolean }
      child.stdout = new PassThrough()
      child.stderr = new PassThrough()
      child.pid = 4321
      child.kill = () => true
      // The process finishes before the lock's owner.json write can complete.
      setTimeout(() => child.emit('close', 0), 0)
      return child
    }) as never
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess, timeoutMs: 40, killGraceMs: 10 })
    const created = await service.create({ name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily', time: '09:30' }, enabled: true, worktree: false })

    let releaseRecord!: () => void
    const recordGate = new Promise<void>((resolve) => { releaseRecord = resolve })
    const record = (service as unknown as {
      recordLockChild: (lock: string, owner: unknown, pid: number | undefined) => Promise<void>
    }).recordLockChild.bind(service)
    ;(service as unknown as {
      recordLockChild: (lock: string, owner: unknown, pid: number | undefined) => Promise<void>
    }).recordLockChild = async (lock, owner, pid) => {
      await recordGate
      return record(lock, owner, pid)
    }

    const running = service.runNow(created.id)
    // Let close fire first, then let the pid write finish.
    await new Promise((resolve) => setTimeout(resolve, 10))
    releaseRecord()
    const run = await running
    expect(run.status).toBe('completed')
    expect(run.exitCode).toBe(0)
  })

  it('does not recover a stale lock while another worker owns the recovery guard', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-recover-guard-'))
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess: (() => { throw new Error('must not spawn') }) as never })
    const lock = path.join(directory, '.run-automation-1.lock')
    await mkdir(lock)
    await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: 999999, token: 'stale', startedAt: new Date().toISOString(), automationId: 'automation-1' }))
    await writeFile(`${lock}.recover`, 'another worker is recovering')

    const internals = service as unknown as {
      acquireLock: (lock: string, automationId: string) => Promise<unknown>
    }
    expect(await internals.acquireLock(lock, 'automation-1')).toBeUndefined()
    // The stale directory was not moved or deleted by the losing recoverer.
    expect(await readFile(path.join(lock, 'owner.json'), 'utf8')).toContain('stale')
  })

  it('releases only the lock owned by the finishing run', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-release-token-'))
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'none' })
    const lock = path.join(directory, '.run-automation-1.lock')
    await mkdir(lock)
    await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'new-owner', startedAt: new Date().toISOString(), automationId: 'automation-1' }))
    const internals = service as unknown as {
      releaseLock: (lock: string, owner: { pid: number; token: string; startedAt: string; automationId: string }) => Promise<void>
    }
    await internals.releaseLock(lock, { pid: process.pid, token: 'old-owner', startedAt: new Date().toISOString(), automationId: 'automation-1' })
    expect(await readFile(path.join(lock, 'owner.json'), 'utf8')).toContain('new-owner')
  })

  it('derives the most recent occurrence from each schedule kind', () => {
    const monday930 = new Date(2026, 9, 19, 9, 30, 0)
    const daily = latestScheduledOccurrence({ kind: 'daily', time: '09:00' }, monday930)
    expect([daily.getMonth(), daily.getDate(), daily.getHours(), daily.getMinutes()]).toEqual([9, 19, 9, 0])
    const weekly = latestScheduledOccurrence({ kind: 'weekly', time: '09:00', weekday: 1 }, new Date(2026, 9, 19, 8, 0, 0))
    expect([weekly.getMonth(), weekly.getDate()]).toEqual([9, 12])
    const weekdays = latestScheduledOccurrence({ kind: 'weekdays', time: '09:00' }, new Date(2026, 9, 17, 10, 0, 0))
    expect([weekdays.getMonth(), weekdays.getDate()]).toEqual([9, 16])
  })

  it('treats a late wake as one catch-up and refuses an occurrence older than a week', () => {
    const schedule = { kind: 'daily' as const, time: '09:00' as const }
    expect(automationRunPlan(schedule, new Date(2026, 9, 19, 9, 4, 0))).toMatchObject({ kind: 'scheduled' })
    expect(automationRunPlan(schedule, new Date(2026, 9, 19, 9, 30, 0))).toMatchObject({
      kind: 'catch-up',
      reason: expect.stringContaining('잠자기'),
    })
    expect(catchUpDecision(new Date(2026, 9, 19, 9, 0, 0), new Date(2026, 9, 27, 10, 0, 0))).toMatchObject({
      kind: 'missed-window',
      reason: expect.stringContaining('7일'),
    })
  })

  it('records a catch-up run, skips an already covered occurrence, and never runs a stale one', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-catch-up-'))
    let now = new Date(2026, 9, 19, 9, 30, 0)
    const spawnProcess = (() => {
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill(): boolean }
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true
      setTimeout(() => child.emit('close', 0), 5)
      return child
    }) as never
    const service = new AutomationService({
      directory,
      gjcExecutable: '/usr/local/bin/gjc',
      platform: 'none',
      spawnProcess,
      now: () => now,
    })
    const created = await service.create({ name: 'Morning', prompt: 'Review', workspace: '/tmp', schedule: { kind: 'daily', time: '09:00' }, enabled: true, worktree: false })

    const catchUp = await service.runScheduled(created.id)
    expect(catchUp).toMatchObject({ status: 'completed', trigger: 'catch-up', reason: expect.stringContaining('잠자기') })
    expect(catchUp.scheduledFor).toBe(new Date(2026, 9, 19, 9, 0, 0).toISOString())

    const duplicate = await service.runScheduled(created.id)
    expect(duplicate).toMatchObject({ status: 'skipped', trigger: 'catch-up', reason: '이미 보충 실행된 예약입니다.' })

    // A lock held by another live worker is recorded as a skipped run with its
    // reason instead of disappearing from the history.
    const lockItem = await service.create({ name: 'Locked', prompt: 'Review', workspace: '/tmp', schedule: { kind: 'daily', time: '08:00' }, enabled: true, worktree: false })
    await mkdir(path.join(directory, `.run-${lockItem.id}.lock`), { recursive: true })
    await writeFile(path.join(directory, `.run-${lockItem.id}.lock`, 'owner.json'), JSON.stringify({ pid: process.pid, token: 'held', startedAt: now.toISOString(), automationId: lockItem.id }))
    const locked = await service.runScheduled(lockItem.id, new Date(2026, 9, 20, 8, 1, 0))
    expect(locked).toMatchObject({ status: 'skipped', reason: '이전 실행이 아직 진행 중입니다.' })
  })

  it('schedules the automations around a record it cannot read', async () => {
    // `defs()` only guards against the file failing to parse. A record written by an
    // older schema -- a daily schedule with no time -- threw out of the loop, so every
    // automation after it was left unregistered with launchd. The caller only logs, so
    // the user saw no error, just scheduled work that silently stopped running.
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-skip-'))
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const record = (id: string, schedule: unknown) => ({ id, name: id, prompt: 'p', workspace: '/tmp', enabled: true, thinking: 'medium', worktree: false, schedule, createdAt: new Date().toISOString() })
      await writeFile(path.join(directory, 'automations.json'), JSON.stringify([
        record('first', { kind: 'daily', time: '09:00' }),
        record('broken', { kind: 'daily' }),
        record('last', { kind: 'daily', time: '10:00' }),
      ]))
      const loaded: string[] = []
      const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'darwin', launchctl: (args) => { if (args[0] === 'load' && args[1]) loaded.push(path.basename(args[1])) } })

      await service.initialize()

      // The record before the bad one was already reached; the one after it is what
      // used to be lost.
      expect(loaded).toContain('com.gajae.automation.first.plist')
      expect(loaded).toContain('com.gajae.automation.last.plist')
      expect(loaded).not.toContain('com.gajae.automation.broken.plist')
      expect(errors).toHaveBeenCalled()
    } finally {
      errors.mockRestore()
    }
  })
})

describe('automation fatigue rule', () => {
  /** A spawn whose children exit with the next code in the list (the last one repeats). */
  const exitingWith = (codes: number[]) => {
    let index = 0
    return (() => {
      const code = codes[Math.min(index, codes.length - 1)]!
      index += 1
      const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid?: number; kill(): boolean }
      child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.pid = 1234; child.kill = () => true
      setTimeout(() => child.emit('close', code), 1)
      return child
    }) as never
  }
  const draft = { name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily' as const, time: '09:30' as const }, enabled: true, worktree: false }

  it('reports the first failure, keeps the rest in history, and switches off on the tenth', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-fatigue-'))
    const launchCalls: string[][] = []
    const service = new AutomationService({ directory, launchAgentsDirectory: path.join(directory, 'agents'), electronPath: '/Applications/Gajae', workerPath: '/app/automation-worker.js', gjcExecutable: '/usr/local/bin/gjc', platform: 'darwin', launchctl: (args) => { launchCalls.push(args) }, spawnProcess: exitingWith([1]) })
    const created = await service.create(draft)
    expect(created.consecutiveFailures).toBe(0)

    const reports: Array<string | undefined> = []
    for (let attempt = 0; attempt < 10; attempt += 1) reports.push((await service.runNow(created.id)).failureReport)
    expect(reports).toEqual(['first', ...Array(8).fill('repeat'), 'disabled'])

    const [stored] = await service.list()
    expect(stored).toMatchObject({ enabled: false, disabledReason: 'consecutive-failures', consecutiveFailures: 10, nextRunAt: null })
    // The app process unloads the schedule at once; a worker could not.
    expect(launchCalls.filter((call) => call[0] === 'unload').length).toBeGreaterThan(1)
    expect(await readdir(path.join(directory, 'agents'))).toEqual([])

    // launchd may still wake the worker once; it skips and says why.
    expect(await service.runScheduled(created.id)).toMatchObject({ status: 'skipped', reason: '연속 실패로 꺼진 자동화입니다.' })
    expect((await service.list())[0]?.consecutiveFailures).toBe(10)
  })

  it('starts the count over after a success and after switching on again', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-fatigue-reset-'))
    // fail, fail, succeed, then failures until the limit
    const service = new AutomationService({ directory, gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess: exitingWith([1, 1, 0, 1]) })
    const created = await service.create(draft)

    const first = await service.runNow(created.id)
    const second = await service.runNow(created.id)
    const success = await service.runNow(created.id)
    const afterSuccess = await service.runNow(created.id)
    expect([first.failureReport, second.failureReport, success.failureReport, afterSuccess.failureReport]).toEqual(['first', 'repeat', undefined, 'first'])
    expect((await service.list())[0]?.consecutiveFailures).toBe(1)

    for (let attempt = 0; attempt < 9; attempt += 1) await service.runNow(created.id)
    expect((await service.list())[0]).toMatchObject({ enabled: false, disabledReason: 'consecutive-failures', consecutiveFailures: 10 })

    const reenabled = await service.updateEnabled(created.id, true)
    expect(reenabled).toMatchObject({ enabled: true, consecutiveFailures: 0 })
    expect(reenabled.disabledReason).toBeUndefined()
    // Only failures since it was switched on count, so the next one is a first failure.
    expect((await service.runNow(created.id)).failureReport).toBe('first')
  })

  it('does not rewrite the definitions for a success that has nothing to reset', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-fatigue-quiet-'))
    const service = new AutomationService({ directory, gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess: exitingWith([0]) })
    const created = await service.create(draft)
    const before = await readFile(path.join(directory, 'automations.json'), 'utf8')
    expect((await service.runNow(created.id)).failureReport).toBeUndefined()
    expect(await readFile(path.join(directory, 'automations.json'), 'utf8')).toBe(before)
  })

  it('keeps a definition saved by the app while a worker records an outcome', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-fatigue-race-'))
    const options = { directory, gjcExecutable: '/usr/local/bin/gjc', platform: 'none' as const }
    const app = new AutomationService(options)
    // A second service on the same directory stands in for the scheduled worker.
    const worker = new AutomationService({ ...options, spawnProcess: exitingWith([1]) })
    const watched = await app.create(draft)

    const runs = Array.from({ length: 6 }, () => worker.runNow(watched.id))
    const saves = Array.from({ length: 6 }, (_value, index) => app.create({ ...draft, name: `Saved ${index}` }))
    await Promise.all([...runs, ...saves])

    const stored = await app.list()
    expect(stored).toHaveLength(7)
    // The runs overlap, so some are skipped; each real failure was counted once.
    const counted = (await worker.listRuns(watched.id)).filter((run) => run.status === 'failed').length
    expect(stored.find((item) => item.id === watched.id)?.consecutiveFailures).toBe(counted)
    expect(counted).toBeGreaterThan(0)
  })
})

describe('automation step limit', () => {
  const draft = { name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily' as const, time: '09:30' as const }, enabled: true, worktree: false }
  const finishingSpawn = (calls: string[][]) => ((_executable: string, args: string[]) => {
    calls.push(args)
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid?: number; kill(): boolean }
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.pid = 1234; child.kill = () => true
    setTimeout(() => child.emit('close', 0), 1)
    return child
  }) as never

  it('validates the ceiling and stores the default when none is given', () => {
    const base = { name: 'x', prompt: 'p', workspace: '/tmp/project', schedule: { kind: 'daily', time: '09:00' }, enabled: true, worktree: false }
    expect(validateAutomationInput(base).maxSteps).toBe(100)
    expect(validateAutomationInput({ ...base, maxSteps: 25 }).maxSteps).toBe(25)
    for (const maxSteps of [0, 1.5, 1001, '10', null]) expect(() => validateAutomationInput({ ...base, maxSteps })).toThrow('invalid max steps')
  })

  it('ends the prompt with the last-step notice and records the ceiling on the run', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-steps-'))
    const calls: string[][] = []
    const service = new AutomationService({ directory, gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess: finishingSpawn(calls) })
    const created = await service.create({ ...draft, maxSteps: 7 })
    expect(created.maxSteps).toBe(7)

    const run = await service.runNow(created.id)
    expect(calls[0]!.at(-1)).toBe(`Review changes\n\n${AUTOMATION_LAST_STEP_NOTICE}`)
    // The GJC CLI has no step limit option, so nothing but the timeout enforces it.
    expect(calls[0]).not.toContain('--max-turns')
    expect(run.stepLimit).toEqual({ max: 7, enforced: false })
    expect((await service.listRuns(created.id))[0]?.stepLimit).toEqual({ max: 7, enforced: false })
  })

  it('runs a record saved before the ceiling existed with the default', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-steps-legacy-'))
    const calls: string[][] = []
    await writeFile(path.join(directory, 'automations.json'), JSON.stringify([{ id: 'old', name: 'Old', prompt: 'Review', workspace: '/tmp', enabled: true, worktree: false, schedule: { kind: 'daily', time: '09:00' }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', nextRunAt: null }]))
    const service = new AutomationService({ directory, gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess: finishingSpawn(calls) })
    expect((await service.runNow('old')).stepLimit).toEqual({ max: 100, enforced: false })
  })
})

describe('automation lock files', () => {
  const draft = { name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily' as const, time: '09:30' as const }, enabled: true, worktree: false }
  const deadOwner = { pid: 999999, token: 'dead', startedAt: new Date().toISOString(), automationId: 'automation-1' }
  type LockInternals = {
    acquireLock: (lock: string, automationId: string) => Promise<{ token: string } | undefined>
    recordLockChild: (lock: string, owner: unknown, pid: number | undefined) => Promise<void>
  }
  const lockService = async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-ownerless-'))
    const service = new AutomationService({ directory, gjcExecutable: '/usr/local/bin/gjc', platform: 'none', spawnProcess: (() => { throw new Error('must not spawn') }) as never })
    return { directory, service, internals: service as unknown as LockInternals }
  }
  const age = async (target: string, seconds: number) => {
    const then = new Date(Date.now() - seconds * 1000)
    await utimes(target, then, then)
  }

  it('waits for a lock with no owner file while it is young: its creator may still be naming it', async () => {
    const { directory, internals } = await lockService()
    const lock = path.join(directory, '.run-automation-1.lock')
    await mkdir(lock)
    expect(await internals.acquireLock(lock, 'automation-1')).toBeUndefined()
    expect(await readdir(directory)).toContain('.run-automation-1.lock')
  })

  it('recovers a lock that never got an owner file once it is older than 30 seconds', async () => {
    const { directory, internals } = await lockService()
    const lock = path.join(directory, '.run-automation-1.lock')
    // the creator died between mkdir and writing its name, leaving only the aside file
    await mkdir(lock)
    await writeFile(path.join(lock, 'owner.json.abc.tmp'), '{"pid"')
    await age(lock, 60)
    const owner = await internals.acquireLock(lock, 'automation-1')
    expect(owner).toBeDefined()
    expect(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8'))).toMatchObject({ token: owner!.token, pid: process.pid })
    expect(await readdir(lock)).toEqual(['owner.json'])
    expect((await readdir(directory)).filter((name) => name.includes('.stale-'))).toEqual([])
  })

  it('does not take an old lock whose owner file exists but cannot be read', async () => {
    const { directory, internals } = await lockService()
    const lock = path.join(directory, '.run-automation-1.lock')
    await mkdir(lock)
    await writeFile(path.join(lock, 'owner.json'), '{"pid": 12')
    await age(lock, 600)
    expect(await internals.acquireLock(lock, 'automation-1')).toBeUndefined()
    expect(await readFile(path.join(lock, 'owner.json'), 'utf8')).toBe('{"pid": 12')
  })

  it('does not take an old lock whose owner is alive', async () => {
    const { directory, internals } = await lockService()
    const lock = path.join(directory, '.run-automation-1.lock')
    await mkdir(lock)
    await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ ...deadOwner, pid: process.pid, token: 'live' }))
    await age(lock, 600)
    expect(await internals.acquireLock(lock, 'automation-1')).toBeUndefined()
  })

  it('lets only one of several recoverers take an ownerless lock', async () => {
    const { directory, internals } = await lockService()
    const lock = path.join(directory, '.run-automation-1.lock')
    await mkdir(lock)
    await age(lock, 60)
    const owners = await Promise.all(Array.from({ length: 6 }, () => internals.acquireLock(lock, 'automation-1')))
    expect(owners.filter(Boolean)).toHaveLength(1)
    const stored = JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8')) as { token: string }
    expect(stored.token).toBe(owners.find(Boolean)!.token)
  })

  it('lets a definition change through a definitions lock that was never named', async () => {
    const { directory, service } = await lockService()
    const lock = path.join(directory, '.definitions.lock')
    await mkdir(lock)
    await age(lock, 120)
    const created = await service.create(draft)
    expect((await service.list()).map((item) => item.id)).toEqual([created.id])
    expect(await readdir(directory)).not.toContain('.definitions.lock')
  })

  it('never shows a half-written owner file, even while the child pid is recorded again and again', async () => {
    const { directory, internals } = await lockService()
    const lock = path.join(directory, '.run-automation-1.lock')
    const owner = await internals.acquireLock(lock, 'automation-1')
    expect(owner).toBeDefined()
    const unreadable: string[] = []
    let writing = true
    const reader = (async () => {
      while (writing) {
        const text = await readFile(path.join(lock, 'owner.json'), 'utf8').catch((error: NodeJS.ErrnoException) => `missing:${error.code}`)
        try { JSON.parse(text) } catch { unreadable.push(text) }
      }
    })()
    for (let pid = 100; pid < 400; pid += 1) await internals.recordLockChild(lock, owner, pid)
    writing = false
    await reader
    expect(unreadable).toEqual([])
    expect(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8'))).toMatchObject({ token: owner!.token, childPid: 399 })
    expect(await readdir(lock)).toEqual(['owner.json'])
  })

  it('keeps no aside file behind when the owner cannot be written', async () => {
    const { directory, internals } = await lockService()
    const lock = path.join(directory, '.run-automation-1.lock')
    await mkdir(lock)
    await rm(lock, { recursive: true })
    // the lock directory is gone, so neither the aside file nor the rename can land
    await expect(internals.recordLockChild(lock, deadOwner, 42)).rejects.toThrow()
    expect(await readdir(directory)).toEqual([])
  })
})

describe('counting a run while the app holds the definitions lock', () => {
  const draft = { name: 'Review', prompt: 'Review changes', workspace: '/tmp', schedule: { kind: 'daily' as const, time: '09:30' as const }, enabled: true, worktree: false }
  const failing = (() => {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid?: number; kill(): boolean }
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.pid = 1234; child.kill = () => true
    setTimeout(() => child.emit('close', 1), 1)
    return child
  }) as never

  /** Makes the definitions lock look held for the first `times` attempts to take it. */
  const busyFor = (service: AutomationService, times: number) => {
    const internals = service as unknown as { acquireLock: (lock: string, id: string) => Promise<unknown> }
    const take = internals.acquireLock.bind(service)
    const calls = { busy: 0, taken: 0 }
    internals.acquireLock = async (lock, id) => {
      if (id === 'definitions' && calls.busy < times) {
        calls.busy += 1
        return undefined
      }
      if (id === 'definitions') calls.taken += 1
      return take(lock, id)
    }
    return calls
  }

  it('tries again when the lock stayed busy for a whole wait, instead of dropping the count', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-outcome-wait-'))
    const options = { directory, gjcExecutable: '/usr/local/bin/gjc', platform: 'none' as const }
    const app = new AutomationService(options)
    const created = await app.create(draft)
    // outcomeLockWaitMs 50 is two 25 ms looks per try; busy for the whole first try and into the second
    const worker = new AutomationService({ ...options, spawnProcess: failing, outcomeLockWaitMs: 50 })
    const calls = busyFor(worker, 3)
    const run = await worker.runNow(created.id)
    expect(run.status).toBe('failed')
    expect(run.failureReport).toBe('first')
    expect(calls.busy).toBe(3)
    expect(calls.taken).toBe(1)
    expect((await app.list())[0]?.consecutiveFailures).toBe(1)
  })

  it('gives up after three waits, and the run is still written', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-outcome-giveup-'))
    const options = { directory, gjcExecutable: '/usr/local/bin/gjc', platform: 'none' as const }
    const app = new AutomationService(options)
    const created = await app.create(draft)
    const worker = new AutomationService({ ...options, spawnProcess: failing, outcomeLockWaitMs: 25 })
    const calls = busyFor(worker, 1_000)
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const run = await worker.runNow(created.id)
      expect(run.status).toBe('failed')
      // one 25 ms look per try, three tries
      expect(calls.busy).toBe(3)
      expect((await worker.listRuns(created.id)).map((entry) => entry.id)).toEqual([run.id])
      expect((await app.list())[0]?.consecutiveFailures).toBe(0)
      expect(errors).toHaveBeenCalled()
    } finally {
      errors.mockRestore()
    }
  })

  it('lets the app give up sooner than the worker: its own change fails with a message instead of freezing', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'gajae-automation-app-wait-'))
    const app = new AutomationService({ directory, gjcExecutable: '/usr/local/bin/gjc', platform: 'none', definitionsLockWaitMs: 50 })
    const calls = busyFor(app, 1_000)
    await expect(app.create(draft)).rejects.toThrow('다른 프로세스가 사용 중')
    // two 25 ms looks, and no retry: only a finished run's count is repeated
    expect(calls.busy).toBe(2)
  })
})
