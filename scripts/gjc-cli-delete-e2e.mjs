import { execFile as execFileCallback, execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const execFile = promisify(execFileCallback)
const executable = process.env.GJC_BIN || 'gjc'
const root = await realpath(await mkdtemp(path.join(tmpdir(), 'gajae-cli-delete-e2e-')))
const workspace = path.join(root, 'ws')
const agentDir = path.join(root, 'home', '.gjc', 'agent')
process.env.HOME = path.join(root, 'home')
process.env.GJC_CODING_AGENT_DIR = agentDir
for (const name of Object.keys(process.env)) if (/^(AGENT_CONTROL_|GAJAE_)/u.test(name)) delete process.env[name]
const { GjcSdkController } = await import('../dist-electron/electron/gjc-sdk-controller.js')
const { spawn: spawnPty } = createRequire(import.meta.url)('node-pty')

const assert = (condition, message) => {
  if (!condition) throw new Error(message)
}
const gjc = async (args) => (await execFile(executable, args, { cwd: workspace, timeout: 60_000 })).stdout
const lifecycle = async (operation, input) => {
  try {
    return JSON.parse(
      await gjc(['sdk', 'session', 'raw', 'global', '--op', operation, '--json-input', JSON.stringify(input),
        '--idempotency-key', randomUUID(), '--json']),
    )
  } catch (error) {
    if (typeof error?.stdout === 'string' && error.stdout.trim()) return JSON.parse(error.stdout)
    throw error
  }
}
const rows = async () => JSON.parse(await gjc(['sdk', 'session', 'list', '--scope', 'all', '--json'])).result.sessions
async function transcripts() {
  const found = []
  for (const bucket of await readdir(path.join(agentDir, 'sessions'), { withFileTypes: true }))
    if (bucket.isDirectory())
      for (const entry of await readdir(path.join(agentDir, 'sessions', bucket.name)))
        if (entry.endsWith('.jsonl')) found.push(path.join(agentDir, 'sessions', bucket.name, entry))
  return found
}
const stopBroker = () => {
  try {
    execFileSync('/usr/bin/pkill', ['-f', `broker-internal --agent-dir ${agentDir}`])
  } catch {
  }
}

let controller
try {
  await mkdir(workspace, { recursive: true })
  await execFile('git', ['init', '-q', workspace])
  const version = (await gjc(['--version'])).trim()
  const created = await lifecycle('session.create', { cwd: workspace })
  assert(created.ok === true, `session.create: ${JSON.stringify(created.error)}`)
  const sessionId = created.result.sessionId
  assert((await lifecycle('session.close', { sessionId, cwd: workspace })).ok === true, 'session closed')
  const second = await lifecycle('session.create', { cwd: workspace })
  assert(second.ok === true, `second session.create: ${JSON.stringify(second.error)}`)
  assert((await lifecycle('session.close', { sessionId: second.result.sessionId, cwd: workspace })).ok === true, 'second session closed')
  const transcript = (await transcripts()).find((file) => file.endsWith(`${sessionId}.jsonl`))
  assert(transcript, 'saved transcript')

  const legacy = { version: 1, identity: randomBytes(32).toString('hex'), requestHash: randomBytes(32).toString('hex'),
    state: 'accepted', ts: Date.now() - 86_400_000 }
  await appendFile(path.join(agentDir, 'sdk', 'lifecycle-ledger.jsonl'), `${JSON.stringify(legacy)}\n`)
  stopBroker()
  const fenced = await lifecycle('session.delete', { sessionId, cwd: workspace, sessionPath: transcript })
  assert((fenced.diagnostics ?? []).some((d) => d.code === 'lifecycle_legacy_history_ambiguous'),
    `broker delete is fenced, got ${JSON.stringify(fenced.diagnostics ?? fenced.error)}`)

  controller = new GjcSdkController({ workspace, executable, permissionHandling: 'always-allow', emit: () => undefined })
  const startedAt = Date.now()
  await controller.deleteSession(sessionId)
  const elapsedMs = Date.now() - startedAt

  assert(!(await transcripts()).some((file) => !file.endsWith(`${second.result.sessionId}.jsonl`)),
    'no transcript left but the second session, including for the session GJC opened after deleting')
  const after = await rows()
  assert(after.every((row) => row.live !== true), `no live session left: ${JSON.stringify(after)}`)

  const secondTranscript = (await transcripts()).find((file) => file.endsWith(`${second.result.sessionId}.jsonl`))
  assert(secondTranscript, 'second saved transcript')
  const terminal = spawnPty(executable, ['--resume', secondTranscript, '--no-mcp', '--no-lsp'], {
    name: 'xterm-256color', cols: 120, rows: 40, cwd: workspace,
    env: { ...process.env, TERM: 'xterm-256color', GJC_AUTOMATION: '1' },
  })
  let screen = ''
  let terminalExit
  terminal.onData((data) => { screen += data })
  terminal.onExit((event) => { terminalExit = event })
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  for (let attempt = 0; attempt < 150 && !screen.includes('Type your message'); attempt++) await wait(200)
  let held
  for (let attempt = 0; attempt < 100 && !held; attempt++) {
    held = (await rows()).find((row) => row.sessionId === second.result.sessionId && row.live === true)
    if (!held) await wait(200)
  }
  assert(held, 'the terminal GJC hosts a live session')
  const holder = await controller.sessionHostElsewhere(held.sessionId)
  assert(holder?.pid === terminal.pid, `the app names the terminal GJC: ${JSON.stringify(holder)}`)
  const heldStartedAt = Date.now()
  await controller.deleteSession(held.sessionId, { stopHost: holder.pid })
  const heldElapsedMs = Date.now() - heldStartedAt
  assert(terminalExit !== undefined, 'the terminal GJC exited')
  assert(!(await transcripts()).some((file) => file.endsWith(`${held.sessionId}.jsonl`)), 'the held session transcript is gone')

  console.log(JSON.stringify({
    version, deletedThroughCli: true, sessionId, elapsedMs, brokerRows: after.length,
    heldSession: { sessionId: held.sessionId, terminal: holder.terminal, terminalExit, elapsedMs: heldElapsedMs },
  }, null, 2))
} catch (error) {
  const cause = error?.cause
  if (cause?.stage || cause?.screen)
    console.error(JSON.stringify({ stage: cause.stage, screen: cause.screen }))
  throw error
} finally {
  controller?.dispose()
  const running = () => {
    try {
      execFileSync('/usr/bin/pgrep', ['-f', root])
      return true
    } catch {
      return false
    }
  }
  for (let attempt = 0; attempt < 50 && running(); attempt++) {
    try {
      execFileSync('/usr/bin/pkill', ['-f', root])
    } catch {
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  await rm(root, { recursive: true, force: true })
}
