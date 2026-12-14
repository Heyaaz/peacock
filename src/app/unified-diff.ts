/**
 * A unified diff, read for drawing: its files, their hunks, and every line with the line
 * numbers it has before and after the change.
 *
 * Reading rules adapted from OpenBot (MIT, CopilotKit/openbot): app/src/lib/unified-diff.ts.
 * See THIRD_PARTY_NOTICES.md.
 *
 * What a conversation draws is rarely a patch a tool could apply, so this reads leniently
 * and never throws: a fenced block of bare `-`/`+` lines with no hunk header is still a
 * diff, a hunk whose header counts disagree with its lines is still read, and a diff cut off
 * mid-hunk by a reply that is still streaming draws what has arrived. A line it does not
 * know inside a hunk is an unchanged one, and line numbers are given only when a hunk header
 * gave a start.
 *
 * This is not `parseDiffFiles` (format.ts), which reads a tool call's own diff: that one
 * takes every `---` line for a file header, so a removed line that starts with `--` is lost.
 * Here a hunk's header counts say how long its body is, as the inspector's parser does, and
 * only outside a counted body is `---` a header.
 */

export type DiffRowKind = "add" | "del" | "context" | "hunk";

export interface DiffRow {
  kind: DiffRowKind;
  text: string;
  oldLine?: number;
  newLine?: number;
}

export type DiffFileStatus = "changed" | "added" | "deleted" | "renamed";

export interface DiffFile {
  path: string;
  from?: string;
  status: DiffFileStatus;
  rows: DiffRow[];
  added: number;
  removed: number;
}

export interface ParsedDiff {
  files: DiffFile[];
  added: number;
  removed: number;
  rowCount: number;
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
const GIT_HEADER = /^diff --git (?:"?a\/)?(.+?)"? (?:"?b\/)?(.+?)"?$/u;
const HEADER_ONLY =
  /^(index |similarity index|dissimilarity index|rename (?:from|to) |copy (?:from|to) |old mode|new mode|Binary files )/u;
const DEV_NULL = "/dev/null";

function headerPath(header: string): string {
  const path = (header.split("\t")[0] ?? "").trim().replace(/^"|"$/gu, "");
  return path === DEV_NULL ? path : path.replace(/^[ab]\//u, "");
}

export function isDiffLanguage(language: string | undefined): boolean {
  return language !== undefined && /^(?:diff|patch|udiff)$/iu.test(language);
}

export function parseUnifiedDiff(text: string): ParsedDiff {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();

  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let oldLine: number | undefined;
  let newLine: number | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let consumed = -1;

  const begin = (path = "", from?: string): DiffFile => {
    const next: DiffFile = { path, status: "changed", rows: [], added: 0, removed: 0 };
    if (from !== undefined && from !== path) {
      next.from = from;
      next.status = "renamed";
    }
    files.push(next);
    file = next;
    oldLine = undefined;
    newLine = undefined;
    oldLeft = 0;
    newLeft = 0;
    return next;
  };

  for (const [index, line] of lines.entries()) {
    if (index === consumed) continue;
    const git = GIT_HEADER.exec(line);
    if (git) {
      begin(headerPath(git[2] ?? ""), headerPath(git[1] ?? ""));
      continue;
    }
    const next = lines[index + 1] ?? "";
    const counted = oldLeft > 0 || newLeft > 0;
    if (!counted || HUNK.test(lines[index + 2] ?? "")) {
      if (line.startsWith("--- ") && next.startsWith("+++ ")) {
        const from = headerPath(line.slice(4));
        const to = headerPath(next.slice(4));
        const target = file && file.rows.length === 0 ? file : begin();
        if (to === DEV_NULL) {
          target.path = from;
          target.status = "deleted";
        } else {
          target.path = to;
          if (from === DEV_NULL) target.status = "added";
          else if (from !== to) {
            target.from = from;
            target.status = "renamed";
          }
        }
        consumed = index + 1;
        continue;
      }
      if (file && file.rows.length === 0) {
        if (line.startsWith("new file mode")) {
          file.status = "added";
          continue;
        }
        if (line.startsWith("deleted file mode")) {
          file.status = "deleted";
          continue;
        }
        if (HEADER_ONLY.test(line)) continue;
      }
    }

    const hunk = HUNK.exec(line);
    if (hunk) {
      const at = file ?? begin();
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      at.rows.push({ kind: "hunk", text: line });
      continue;
    }
    if (line.startsWith("\\")) continue;

    const at = file ?? begin();
    const mark = line.charAt(0);
    const kind: DiffRowKind = mark === "+" ? "add" : mark === "-" ? "del" : "context";
    const body = mark === "+" || mark === "-" || mark === " " ? line.slice(1) : line;
    const row: DiffRow = { kind, text: body };
    if (kind !== "add" && oldLine !== undefined) {
      row.oldLine = oldLine;
      oldLine += 1;
      oldLeft = Math.max(0, oldLeft - 1);
    }
    if (kind !== "del" && newLine !== undefined) {
      row.newLine = newLine;
      newLine += 1;
      newLeft = Math.max(0, newLeft - 1);
    }
    if (kind === "add") at.added += 1;
    if (kind === "del") at.removed += 1;
    at.rows.push(row);
  }

  return {
    files,
    added: files.reduce((sum, each) => sum + each.added, 0),
    removed: files.reduce((sum, each) => sum + each.removed, 0),
    rowCount: files.reduce((sum, each) => sum + each.rows.length, 0),
  };
}

export function diffRowNumber(row: DiffRow): number | undefined {
  return row.kind === "del" ? row.oldLine : row.newLine;
}

export function diffFileName(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

export const DIFF_FOLD_ROWS = 20;
export const DIFF_FOLD_SLACK = 4;

export interface DiffSlice {
  file: DiffFile;
  rows: DiffRow[];
}

export function foldedDiff(
  diff: ParsedDiff,
  limit: number = DIFF_FOLD_ROWS,
): { slices: DiffSlice[]; hidden: number } {
  const several = diff.files.length > 1;
  const total = diff.rowCount + (several ? diff.files.length : 0);
  if (total <= limit + DIFF_FOLD_SLACK) {
    return { slices: diff.files.map((file) => ({ file, rows: file.rows })), hidden: 0 };
  }
  const slices: DiffSlice[] = [];
  let left = limit;
  let hidden = 0;
  for (const file of diff.files) {
    if (left <= 0) {
      hidden += file.rows.length;
      continue;
    }
    if (several) left -= 1;
    const rows = file.rows.slice(0, Math.max(0, left));
    left -= rows.length;
    hidden += file.rows.length - rows.length;
    slices.push({ file, rows });
  }
  return { slices, hidden };
}
