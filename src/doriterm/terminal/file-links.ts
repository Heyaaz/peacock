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
/**
 * A file path in terminal text, at a word boundary: a Windows drive path, one that starts with
 * `/`, `./`, `../` or `~/`, or a bare relative path (`src/app/x.tsx`, `.github/ci.yml`), each with an
 * optional `:line:col`. The lookbehind keeps a match from starting inside a word or another
 * path, so `src/app/x.tsx` is not found as `/app/x.tsx` and `and/or` or `1/2` are not
 * found as `/or` or `/2`.
 */
const FILE_PATH_RE =
  /(?<![\p{L}\p{N}\p{M}_./~-])(?:[A-Za-z]:\\[^\s"'`<>|]+|(?:\.{1,2}\/|~\/|\/(?!\/))[^\s"'`<>|:]+|\.?[\p{L}\p{N}_@+-][^\s"'`<>|:/\\()[\]{}]*(?:\/[^\s"'`<>|:/\\]+)+)(?::\d+(?::\d+)?)?/gu;
const LOCATION_RE = /:\d+(?::\d+)?$/u;
/** Korean and Japanese attach particles to the word before them: `src/a.ts를`, `src/a.tsは`. */
const TRAILING_CJK_RE = /(?<=[A-Za-z0-9])[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u;
const TRAILING_PUNCT_RE = /[.,;:!?)]+$/u;
const OPENING: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

function countOf(text: string, char: string): number {
  let count = 0;
  for (const c of text) if (c === char) count += 1;
  return count;
}

/**
 * A path without the words around it in prose: the full stop after it, the comma, a closing bracket
 * that has no opening one inside the path (`(see src/a.ts)`), and a particle stuck to its end.
 */
function withoutTrailingPunctuation(text: string): string {
  let current = text;
  for (;;) {
    const next = withoutOneTrailing(current);
    if (next === current) return current;
    current = next;
  }
}

function withoutOneTrailing(text: string): string {
  const unparticled = text.replace(TRAILING_CJK_RE, "");
  if (unparticled !== text) return unparticled;
  const char = text[text.length - 1];
  if (char === undefined) return text;
  if (".,;:!?".includes(char)) return text.slice(0, -1);
  if (char in OPENING) {
    const inside = text.slice(0, -1);
    // a closing bracket that matches an opening one inside the path belongs to it
    if (countOf(inside, OPENING[char]!) > countOf(inside, char)) return text;
    return inside;
  }
  return text;
}

const ABSOLUTE_RE = /^(?:[A-Za-z]:\\|\/|~\/)/u;
const EXPLICIT_START_RE = /^(?:[A-Za-z]:\\|\/|\.{1,2}\/|~\/)/u;
const EXTENSION_RE = /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*$/u;
const ASCII_SEGMENT_RE = /^[A-Za-z0-9_@+.-]+$/u;

/**
 * Whether text that looks like a path is probably one. A path that starts with a root, `./`, `../`, `~/`
 * or a drive says so itself. A bare relative one is ordinary text unless it names a file (its last
 * part has an extension: `src/app/x.tsx`) or is at least three plain parts deep with a letter in it
 * (`node_modules/.bin/tsc`, but not `1/2`, `and/or`, `12/10/2026`, or `읽기/쓰기/삭제`).
 */
function plausiblePath(path: string): boolean {
  if (EXPLICIT_START_RE.test(path)) return /[\p{L}\p{N}]/u.test(path);
  const segments = path.split("/");
  if (EXTENSION_RE.test(segments[segments.length - 1]!)) return true;
  return (
    segments.length >= 3 &&
    segments.every((segment) => ASCII_SEGMENT_RE.test(segment)) &&
    segments.some((segment) => /[A-Za-z]/u.test(segment))
  );
}

function urlSpans(line: string): Array<readonly [number, number]> {
  const spans: Array<readonly [number, number]> = [];
  URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(line)) !== null) {
    const cleaned = match[0].replace(TRAILING_PUNCT_RE, "");
    spans.push([match.index, match.index + cleaned.length]);
  }
  return spans;
}

/** The file paths in a line of terminal text, left to right, with the places they sit in it. */
export function findFileLinks(line: string): TerminalLinkMatch[] {
  const urls = urlSpans(line);
  const links: TerminalLinkMatch[] = [];
  FILE_PATH_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FILE_PATH_RE.exec(line)) !== null) {
    const cleaned = withoutTrailingPunctuation(match[0]);
    const start = match.index;
    const end = start + cleaned.length;
    if (cleaned === "" || urls.some(([from, to]) => start < to && end > from)) continue;
    if (!plausiblePath(cleaned.replace(LOCATION_RE, ""))) continue;
    links.push({ kind: "file", text: cleaned, start, end, relative: !ABSOLUTE_RE.test(cleaned) });
  }
  return links;
}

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

  return findFileLinks(line).find((link) => col >= link.start && col < link.end) ?? null;
}

/**
 * A row of terminal cells as text. A wide character (Hangul, CJK, most emoji) fills two cells but is
 * one character of text, so an index into the text is not a column; `columns` and `widths` say, for
 * each UTF-16 unit of `text`, where its cell starts and how many cells it fills.
 */
export interface CellText {
  readonly text: string;
  readonly columns: readonly number[];
  readonly widths: readonly number[];
}

/**
 * Reads cells left to right, one entry per column. A cell of width 0 is the second half of a wide
 * character and adds no text; a cell with no characters is a blank.
 */
export function cellText(cells: Iterable<{ readonly chars: string; readonly width: number }>): CellText {
  let text = "";
  const columns: number[] = [];
  const widths: number[] = [];
  let column = 0;
  for (const cell of cells) {
    if (cell.width > 0) {
      const chars = cell.chars === "" ? " " : cell.chars;
      for (let index = 0; index < chars.length; index += 1) {
        columns.push(column);
        widths.push(cell.width);
      }
      text += chars;
    }
    column += 1;
  }
  return { text, columns, widths };
}

/** The cells `[start, end)` of the text fill, as columns: `end` is one past the last cell. */
export function cellRange(map: CellText, start: number, end: number): { start: number; end: number } {
  return { start: map.columns[start] ?? 0, end: (map.columns[end - 1] ?? 0) + (map.widths[end - 1] ?? 1) };
}

/** The index in the text of the character whose cells include `column`, or -1 for a column past the text. */
export function textIndexAtColumn(map: CellText, column: number): number {
  for (let index = 0; index < map.columns.length; index += 1) {
    const start = map.columns[index]!;
    if (column >= start && column < start + map.widths[index]!) return index;
  }
  return -1;
}

/** As {@link findTerminalLinkAt}, for a 0-based cell column, not a character index. */
export function findTerminalLinkAtCell(map: CellText, column: number): TerminalLinkMatch | null {
  const index = textIndexAtColumn(map, column);
  return index < 0 ? null : findTerminalLinkAt(map.text, index);
}

/** A buffer row, as xterm.js lays it out: `getCell(x)` is undefined past the last column. */
export interface CellRow {
  readonly length: number;
  getCell(x: number): { getChars(): string; getWidth(): number } | undefined;
}

/** The text of an xterm.js buffer row, with its cell columns. */
export function cellTextOfRow(row: CellRow): CellText {
  function* cells(): Generator<{ chars: string; width: number }> {
    for (let x = 0; x < row.length; x += 1) {
      const cell = row.getCell(x);
      yield cell ? { chars: cell.getChars(), width: cell.getWidth() } : { chars: "", width: 1 };
    }
  }
  return cellText(cells());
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
