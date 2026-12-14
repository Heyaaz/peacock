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
  /(?<![\p{L}\p{N}\p{M}_./~-])(?:[A-Za-z]:\\[^\s"'`<>|]+|(?:\.{1,2}\/|~\/|\/(?!\/))[^\s"'`<>|:]+|\.?[\p{L}\p{N}_@+-][^\s"'`<>|:/\\()[\]{}]*(?:\/[^\s"'`<>|:/\\]+)+)(?::\d+(?::\d+)?)?/gu;
const LOCATION_RE = /:\d+(?::\d+)?$/u;
const TRAILING_CJK_RE = /(?<=[A-Za-z0-9])[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u;
const TRAILING_PUNCT_RE = /[.,;:!?)]+$/u;
const OPENING: Readonly<Record<string, string>> = { ")": "(", "]": "[", "}": "{" };

function countOf(text: string, char: string): number {
  let count = 0;
  for (const c of text) if (c === char) count += 1;
  return count;
}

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
    if (countOf(inside, OPENING[char]!) > countOf(inside, char)) return text;
    return inside;
  }
  return text;
}

const ABSOLUTE_RE = /^(?:[A-Za-z]:\\|\/|~\/)/u;
const EXPLICIT_START_RE = /^(?:[A-Za-z]:\\|\/|\.{1,2}\/|~\/)/u;
const EXTENSION_RE = /\.[A-Za-z0-9]*[A-Za-z][A-Za-z0-9]*$/u;
const ASCII_SEGMENT_RE = /^[A-Za-z0-9_@+.-]+$/u;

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

export interface CellText {
  readonly text: string;
  readonly columns: readonly number[];
  readonly widths: readonly number[];
}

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

export function cellRange(map: CellText, start: number, end: number): { start: number; end: number } {
  return { start: map.columns[start] ?? 0, end: (map.columns[end - 1] ?? 0) + (map.widths[end - 1] ?? 1) };
}

export function textIndexAtColumn(map: CellText, column: number): number {
  for (let index = 0; index < map.columns.length; index += 1) {
    const start = map.columns[index]!;
    if (column >= start && column < start + map.widths[index]!) return index;
  }
  return -1;
}

export function findTerminalLinkAtCell(map: CellText, column: number): TerminalLinkMatch | null {
  const index = textIndexAtColumn(map, column);
  return index < 0 ? null : findTerminalLinkAt(map.text, index);
}

export interface CellRow {
  readonly length: number;
  getCell(x: number): { getChars(): string; getWidth(): number } | undefined;
}

export function cellTextOfRow(row: CellRow): CellText {
  function* cells(): Generator<{ chars: string; width: number }> {
    for (let x = 0; x < row.length; x += 1) {
      const cell = row.getCell(x);
      yield cell ? { chars: cell.getChars(), width: cell.getWidth() } : { chars: "", width: 1 };
    }
  }
  return cellText(cells());
}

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
