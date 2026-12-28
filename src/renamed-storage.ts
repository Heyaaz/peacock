const RENAMED_PREFIXES = [
  ["peacock.", "themis."],
  ["peacock-native:", "themis-native:"],
] as const;

export function adoptRenamedStorage(storage: Storage): void {
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  for (const key of keys) {
    const renamed = RENAMED_PREFIXES.find(([old]) => key?.startsWith(old));
    if (!key || !renamed) continue;
    const next = renamed[1] + key.slice(renamed[0].length);
    const value = storage.getItem(key);
    if (value === null) continue;
    storage.removeItem(key);
    try {
      storage.setItem(next, value);
    } catch (error) {
      storage.setItem(key, value);
      throw error;
    }
  }
}

try {
  if (typeof localStorage !== "undefined") adoptRenamedStorage(localStorage);
} catch (error) {
  console.error("[themis] saved settings could not be renamed:", error);
}
