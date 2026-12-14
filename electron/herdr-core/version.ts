export const HC_VERSION = "0.1.18";

export const HC_BUNDLE = "Herdr Core.app";

export function bundleBinary(bundle: string): string {
  return `${bundle}/Contents/MacOS/herdr-core`;
}

export function parseHcVersion(text: string): number[] | null {
  const match = /^(?:hc )?(\d+)\.(\d+)\.(\d+)/u.exec(text.trim());
  return match ? match.slice(1, 4).map(Number) : null;
}

export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

export function versionText(version: readonly number[]): string {
  return version.join(".");
}
