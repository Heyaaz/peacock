import { execFile as execFileCallback } from 'node:child_process'
import { promisify } from 'node:util'
import {
  editableGjcSettings,
  type GjcSetting,
  type GjcSettingChange,
} from '../shared/gjc-settings.js'
import { runtimeEnvironment } from './runtime-path.js'

export { editableGjcSettings }

const execFile = promisify(execFileCallback)

export type ConfigRunner = (executable: string, args: string[]) => Promise<{ stdout: string }>

export async function listGjcSettings(executable: string, runner: ConfigRunner = run): Promise<GjcSetting[]> {
  const { stdout } = await runner(executable, ['config', 'list', '--json'])
  return editableGjcSettings(JSON.parse(stdout))
}

export async function applyGjcSettings(
  executable: string,
  changes: readonly GjcSettingChange[],
  runner: ConfigRunner = run,
): Promise<GjcSetting[]> {
  const offered = new Map((await listGjcSettings(executable, runner)).map((setting) => [setting.key, setting]))
  for (const change of changes) {
    const setting = offered.get(change.key)
    if (!setting) throw new Error(`GJC setting ${change.key} cannot be changed here`)
    if (typeof change.value !== setting.type || (setting.type === 'number' && !Number.isFinite(change.value)))
      throw new Error(`GJC setting ${change.key} needs a ${setting.type}`)
  }
  for (const change of changes)
    await runner(executable, ['config', 'set', change.key, String(change.value)])
  return listGjcSettings(executable, runner)
}

async function run(executable: string, args: string[]): Promise<{ stdout: string }> {
  const result = await execFile(executable, args, {
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
    env: runtimeEnvironment(),
  })
  return { stdout: result.stdout }
}
