import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

const INTERPRETER_DIRECTORIES = [
  path.join(homedir(), '.local/bin'),
  path.join(homedir(), '.bun/bin'),
  path.join(homedir(), '.nvm/current/bin'),
  path.join(homedir(), '.volta/bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
]

export function runtimePath(basePath = process.env.PATH ?? ''): string {
  const entries = basePath.split(path.delimiter).filter(Boolean)
  const seen = new Set(entries)
  for (const directory of INTERPRETER_DIRECTORIES) {
    if (seen.has(directory)) continue
    seen.add(directory)
    entries.push(directory)
  }
  return entries.join(path.delimiter)
}

export function gjcPathCandidates(
  basePath?: string,
  installDirectory = process.env.GJC_INSTALL_DIR,
): string[] {
  const directories = [
    ...(installDirectory ? [installDirectory] : []),
    ...runtimePath(basePath).split(path.delimiter),
  ].filter(Boolean)
  const seen = new Set<string>()
  const candidates: string[] = []
  for (const directory of directories) {
    const candidate = path.join(directory, 'gjc')
    if (seen.has(candidate)) continue
    seen.add(candidate)
    candidates.push(candidate)
  }
  return candidates
}

export async function firstExecutable(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
    }
  }
  return undefined
}

export function resolveGjcExecutable(configured: string | undefined): Promise<string | undefined> {
  return firstExecutable(
    [configured, process.env.GJC_BIN, ...gjcPathCandidates()].filter(
      (candidate): candidate is string => Boolean(candidate),
    ),
  )
}

export function findExecutable(name: string, basePath?: string): Promise<string | undefined> {
  return firstExecutable(
    runtimePath(basePath).split(path.delimiter).map((directory) => path.join(directory, name)),
  )
}

export function runtimeEnvironment(extra: Record<string, string> = {}): Record<string, string> {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  )
  return { ...environment, ...extra, PATH: runtimePath(environment.PATH) }
}
