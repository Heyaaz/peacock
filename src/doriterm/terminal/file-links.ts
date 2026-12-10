/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/file-links.ts
 */

export interface TerminalLinkMatch {
  readonly kind: "url" | "file";
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly relative?: boolean;
}

const URL_RE = /https?:\/\/[^\s"'`<>()[\]{}]+/gu;
const FILE_PATH_RE =
  /(?:[A-Za-z]:\\[^\s"'`<>|]+|(?:\.{0,2}\/|~\/)[^\s"'`<>|:]+)(?::\d+(?::\d+)?)?/gu;
const TRAILING_PUNCT_RE = /[.,;:!?)]+$/u;

/**
 * Resolves a relative path printed in a terminal against `cwd`, normalizing `.` and `..`.
 * Returns null when `cwd` is absent or not absolute.
 */
export function fromFolder(path: string, cwd: string | null): string | null {
  if (cwd === null || !cwd.startsWith("/")) return null;
  const parts: string[] = [];
  for (const part of `${cwd}/${path}`.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** Extracts a POSIX path from an OSC 7 `file://host/path` URI, or null if not a local path. */
export function cwdFromOsc7(uri: string): string | null {
  const trimmed = uri.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "file:") return null;
    const decoded = decodeURIComponent(parsed.pathname);
    return decoded.startsWith("/") ? decoded : null;
  } catch {
    return null;
  }
}

/** Resolves a clicked terminal path (stripping optional `:line:col`) against `cwd`. */
export function resolveTerminalFilePath(raw: string, cwd: string): string {
  const withoutLocation = raw.replace(/:\d+(?::\d+)?$/u, "");
  if (
    /^[A-Za-z]:\\/u.test(withoutLocation) ||
    withoutLocation.startsWith("/") ||
    withoutLocation.startsWith("~/")
  ) {
    return withoutLocation;
  }
  return fromFolder(withoutLocation, cwd) ?? `${cwd.replace(/[\\/]+$/u, "")}/${withoutLocation.replace(/^\.[\\/]/u, "")}`;
}

/** Finds an HTTP(S) URL or file path covering `col` (0-based character index) in `line`. */
export function findTerminalLinkAt(line: string, col: number): TerminalLinkMatch | null {
  if (col < 0 || col >= line.length) return null;

  URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(line)) !== null) {
    const cleaned = match[0].replace(TRAILING_PUNCT_RE, "");
    const start = match.index;
    const end = start + cleaned.length;
    if (col >= start && col < end) {
      return { kind: "url", text: cleaned, start, end };
    }
  }

  FILE_PATH_RE.lastIndex = 0;
  while ((match = FILE_PATH_RE.exec(line)) !== null) {
    const cleaned = match[0].replace(TRAILING_PUNCT_RE, "");
    if (/^https?:\/\//u.test(cleaned)) continue;
    const start = match.index;
    const end = start + cleaned.length;
    if (col >= start && col < end) {
      const relative = !cleaned.startsWith("/") && !cleaned.startsWith("~/") && !/^[A-Za-z]:\\/u.test(cleaned);
      return { kind: "file", text: cleaned, start, end, relative };
    }
  }

  return null;
}

/** The most files one pane remembers, and the most it asks about at once. */
const REMEMBERED = 256;
const ASKING = 4;

/**
 * LRU cache of file existence checks for terminal links (adapted from Doriterm).
 * Bounded to 256 entries and 4 concurrent checks; failures are not cached.
 */
export class FileChecks {
  readonly #check: (path: string) => Promise<boolean>;
  readonly #known = new Map<string, boolean>();
  readonly #asking = new Map<string, Promise<boolean>>();

  constructor(check: (path: string) => Promise<boolean>) {
    this.#check = check;
  }

  known(path: string): boolean | undefined {
    const known = this.#known.get(path);
    if (known !== undefined) {
      this.#known.delete(path);
      this.#known.set(path, known);
    }
    return known;
  }

  ask(path: string): Promise<boolean> {
    const known = this.known(path);
    if (known !== undefined) return Promise.resolve(known);
    const asking = this.#asking.get(path);
    if (asking !== undefined) return asking;
    if (this.#asking.size >= ASKING) return Promise.resolve(false);
    const answer = this.#check(path).then(
      (file) => {
        this.#known.set(path, file);
        const oldest = this.#known.keys().next();
        if (this.#known.size > REMEMBERED && !oldest.done) this.#known.delete(oldest.value);
        return file;
      },
      () => false,
    );
    const settled = answer.finally(() => this.#asking.delete(path));
    this.#asking.set(path, settled);
    return settled;
  }
}
