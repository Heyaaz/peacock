export interface TerminalSearchMatch {
  row: number;
  col: number;
  length: number;
}

export interface TerminalSearchOptions {
  caseSensitive?: boolean;
  regex?: boolean;
  maxMatches?: number;
}

export interface TerminalSearchResult {
  matches: TerminalSearchMatch[];
  limited: boolean;
  error?: string;
}

const DEFAULT_MAX_MATCHES = 2000;

/**
 * Finds all non-overlapping matches across terminal buffer lines.
 * Used by `xterm.js` (and unit-tested directly); `libghostty WASM` uses
 * `@wterm/dom`'s built-in incremental `WTerm.search()` for plain text.
 */
export function findTerminalMatches(
  lines: readonly string[],
  query: string,
  options: TerminalSearchOptions = {},
): TerminalSearchResult {
  if (!query) return { matches: [], limited: false };
  const caseSensitive = Boolean(options.caseSensitive);
  const regex = Boolean(options.regex);
  const maxMatches = options.maxMatches ?? DEFAULT_MAX_MATCHES;
  const matches: TerminalSearchMatch[] = [];
  let limited = false;

  if (regex) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(query, caseSensitive ? "gu" : "giu");
    } catch (error) {
      return {
        matches: [],
        limited: false,
        error: error instanceof Error ? error.message : "정규식이 올바르지 않습니다",
      };
    }
    for (let row = 0; row < lines.length; row += 1) {
      const text = lines[row] ?? "";
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        const length = match[0].length;
        if (length === 0) {
          pattern.lastIndex += 1;
          if (pattern.lastIndex > text.length) break;
          continue;
        }
        matches.push({ row, col: match.index, length });
        if (matches.length >= maxMatches) {
          limited = true;
          return { matches, limited };
        }
      }
    }
    return { matches, limited };
  }

  const needle = caseSensitive ? query : query.toLowerCase();
  for (let row = 0; row < lines.length; row += 1) {
    const raw = lines[row] ?? "";
    const haystack = caseSensitive ? raw : raw.toLowerCase();
    let offset = 0;
    while (offset <= haystack.length - needle.length) {
      const index = haystack.indexOf(needle, offset);
      if (index < 0) break;
      matches.push({ row, col: index, length: needle.length });
      if (matches.length >= maxMatches) {
        limited = true;
        return { matches, limited };
      }
      offset = index + Math.max(1, needle.length);
    }
  }

  return { matches, limited };
}

/** Moves the active search match index forward (+1) or backward (-1), wrapping around. */
export function stepSearchIndex(current: number, count: number, direction: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return direction === 1 ? 0 : count - 1;
  return (current + direction + count) % count;
}
