import { execFile as execFileCb } from 'node:child_process'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const execFile = promisify(execFileCb)

const GJC_STATE_PATTERN = '.gjc/'
const ALREADY_IGNORED = new Set(['.gjc', '.gjc/', '/.gjc', '/.gjc/'])

async function gitCommonDir(workspace: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFile('git', ['-C', workspace, 'rev-parse', '--git-common-dir'])
    const reported = stdout.trim()
    return reported ? path.resolve(workspace, reported) : undefined
  } catch {
    return undefined
  }
}

export async function isGitRepository(workspace: string): Promise<boolean> {
  return (await gitCommonDir(workspace)) !== undefined
}

export async function excludeGjcState(workspace: string): Promise<void> {
  try {
    const commonDir = await gitCommonDir(workspace)
    if (!commonDir) return
    const file = path.join(commonDir, 'info', 'exclude')
    const current = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    if (current.split(/\r?\n/u).some((line) => ALREADY_IGNORED.has(line.trim()))) return
    await mkdir(path.dirname(file), { recursive: true })
    await appendFile(file, `${current === '' || current.endsWith('\n') ? '' : '\n'}${GJC_STATE_PATTERN}\n`)
  } catch {
  }
}
