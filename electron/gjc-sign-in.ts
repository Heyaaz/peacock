import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { SignInMethod } from '../shared/onboarding.js'

export type SignInEvent =
  | { type: 'open-url'; url: string; instructions?: string }
  | { type: 'prompt'; message: string }

const OPEN_URL_HEADER = 'Open this URL in your browser:'
const PROMPT_SETTLE_MS = 150

export class SignInOutputParser {
  private buffer = ''
  private expectingUrl = false
  private openUrl: { url: string; instructions: string[] } | undefined

  push(chunk: string): SignInEvent[] {
    this.buffer += chunk
    const events: SignInEvent[] = []
    let newline = this.buffer.indexOf('\n')
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline).replace(/\r$/u, '')
      this.buffer = this.buffer.slice(newline + 1)
      events.push(...this.line(line))
      newline = this.buffer.indexOf('\n')
    }
    return events
  }

  settle(): SignInEvent[] {
    const pending = this.buffer.trim()
    if (!/:$/u.test(pending)) return []
    this.buffer = ''
    return [...this.flushOpenUrl(), { type: 'prompt', message: pending.replace(/:+$/u, '') }]
  }

  end(): SignInEvent[] {
    return this.flushOpenUrl()
  }

  private line(line: string): SignInEvent[] {
    const text = line.trim()
    if (text === OPEN_URL_HEADER) {
      const previous = this.flushOpenUrl()
      this.expectingUrl = true
      return previous
    }
    if (this.expectingUrl) {
      if (!text) return []
      this.expectingUrl = false
      if (/^https:\/\/\S+$/u.test(text)) this.openUrl = { url: text, instructions: [] }
      return []
    }
    if (this.openUrl) {
      if (text) {
        this.openUrl.instructions.push(text)
        return []
      }
      return this.flushOpenUrl()
    }
    return []
  }

  private flushOpenUrl(): SignInEvent[] {
    const open = this.openUrl
    this.openUrl = undefined
    if (!open) return []
    const instructions = open.instructions.join('\n')
    return [{ type: 'open-url', url: open.url, ...(instructions ? { instructions } : {}) }]
  }
}

export type SpawnSignIn = (executable: string, args: string[], env: Record<string, string>) => ChildProcessWithoutNullStreams

export interface SignInOptions {
  executable: string
  provider: string
  method: SignInMethod
  env: Record<string, string>
  onEvent: (event: SignInEvent) => void
  spawn?: SpawnSignIn
}

export class GjcSignIn {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly parser = new SignInOutputParser()
  private settleTimer: NodeJS.Timeout | undefined
  private cancelled = false
  readonly finished: Promise<void>

  constructor(options: SignInOptions) {
    const spawnSignIn: SpawnSignIn = options.spawn ?? ((executable, args, env) =>
      spawn(executable, args, { env, stdio: ['pipe', 'pipe', 'pipe'] }))
    this.child = spawnSignIn(options.executable, ['auth-broker', 'login', options.provider], options.env)
    const emit = (events: SignInEvent[]): void => events.forEach(options.onEvent)
    let diagnostics = ''
    this.child.stdout.setEncoding('utf8')
    this.child.stderr.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => {
      emit(this.parser.push(chunk))
      clearTimeout(this.settleTimer)
      this.settleTimer = setTimeout(() => emit(this.parser.settle()), PROMPT_SETTLE_MS)
    })
    this.child.stderr.on('data', (chunk: string) => {
      diagnostics = `${diagnostics}${chunk}`.slice(-4_000)
    })
    this.finished = new Promise((resolve, reject) => {
      this.child.once('error', reject)
      this.child.once('close', (code) => {
        clearTimeout(this.settleTimer)
        emit(this.parser.end())
        if (this.cancelled) reject(new Error('Sign-in cancelled'))
        else if (code === 0) resolve()
        else reject(new Error(signInFailureMessage(diagnostics, options.method) ?? `GJC sign-in exited with code ${code}`))
      })
    })
  }

  answer(text: string): void {
    this.child.stdin.write(`${text}\n`)
  }

  cancel(): void {
    this.cancelled = true
    this.child.kill('SIGTERM')
  }
}

const REJECTED_API_KEY = /\b401\b|incorrect|expired|invalid api key/iu
const UNCAUGHT_PREFIX = /^\[Uncaught Exception\]\s*/u
const ERROR_LINE = /^\w*Error:/u

export function signInFailureMessage(diagnostics: string, method: SignInMethod): string | undefined {
  const lines = diagnostics
    .split('\n')
    .map((line) => line.trim().replace(UNCAUGHT_PREFIX, ''))
    .filter((line) => line && !line.startsWith('at ') && !line.startsWith('crash recorded at'))
  const reason = lines.find((line) => ERROR_LINE.test(line)) ?? lines.at(-1)
  if (reason && method === 'api-key' && REJECTED_API_KEY.test(reason))
    return 'API 키가 맞지 않습니다. 키를 다시 확인해 주세요.'
  return reason?.replace(/^Error:\s*/u, '')
}
