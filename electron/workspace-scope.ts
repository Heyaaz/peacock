import path from 'node:path'

export function broadFolders(home: string): string[] {
  return [home, ...['Documents', 'Desktop', 'Downloads'].map((name) => path.join(home, name))]
}

export function isBroadWorkspace(directory: string, folders: readonly string[]): boolean {
  const target = path.resolve(directory)
  return target === path.parse(target).root || folders.some((folder) => path.resolve(folder) === target)
}
