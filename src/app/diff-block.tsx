import { useMemo, useState, type CSSProperties } from "react";
import { t } from "../i18n";
import { CodeCopyButton } from "./code-copy-button";
import {
  DIFF_FOLD_ROWS,
  diffFileName,
  diffRowNumber,
  foldedDiff,
  type DiffFile,
  type DiffRow,
  type ParsedDiff,
} from "./unified-diff";

const MARKS = { add: "+", del: "-", context: " ", hunk: "" } as const;

/** +N −M, each in its colour, named in words for a screen reader. */
function DiffCounts({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null;
  return (
    <span className="diff-block__counts" role="img" aria-label={t`${added}줄 추가, ${removed}줄 삭제`}>
      {added > 0 && <span className="diff-block__added">+{added}</span>}
      {removed > 0 && <span className="diff-block__removed">{"\u2212"}{removed}</span>}
    </span>
  );
}

function fileStatus(file: DiffFile): string | null {
  if (file.status === "added") return t("새 파일");
  if (file.status === "deleted") return t("삭제됨");
  if (file.status === "renamed" && file.from) return t`${diffFileName(file.from)}에서 이름 변경`;
  return null;
}

/** A file's own header, inside a diff of several: its path, what happened to it, its counts. */
function FileHeader({ file }: { file: DiffFile }) {
  const status = fileStatus(file);
  return (
    <div className="diff-block__file">
      <span className="diff-block__file-name" title={file.path}>
        {file.path || "diff"}
      </span>
      {status && <span className="diff-block__file-status">{status}</span>}
      <DiffCounts added={file.added} removed={file.removed} />
    </div>
  );
}

function Row({ row }: { row: DiffRow }) {
  return (
    <div className={`diff-line diff-line--${row.kind}`}>
      <span className="diff-line-number" aria-hidden="true">
        {diffRowNumber(row) ?? ""}
      </span>
      <code>
        {MARKS[row.kind]}
        {row.text}
      </code>
    </div>
  );
}

/** How many digits the widest line number in the diff has, for the gutter. */
function gutterDigits(diff: ParsedDiff): number {
  let largest = 0;
  for (const file of diff.files)
    for (const row of file.rows) largest = Math.max(largest, diffRowNumber(row) ?? 0);
  return largest > 0 ? String(largest).length : 0;
}

/**
 * A fenced `diff` or `patch` block in a reply, drawn as a diff: the file it changes and its
 * +N −M in a header with the copy button, added and removed lines tinted, hunk headers
 * set apart, and a long diff folded after its first rows.
 *
 * The rows are the markup the inspector's DiffPanel draws (`.diff-lines`, `.diff-line`), so
 * the two read alike; the frame is the code block's own. Copying takes the block's text as
 * written, not the drawn rows.
 */
export function DiffBlock({ text, diff }: { text: string; diff: ParsedDiff }) {
  const [expanded, setExpanded] = useState(false);
  const folded = useMemo(() => foldedDiff(diff, DIFF_FOLD_ROWS), [diff]);
  const shown = expanded ? foldedDiff(diff, Number.POSITIVE_INFINITY) : folded;
  const digits = useMemo(() => gutterDigits(diff), [diff]);
  const several = diff.files.length > 1;
  const only = several ? undefined : diff.files[0];
  const title = several
    ? t`${diff.files.length}개 파일`
    : only?.path
      ? diffFileName(only.path)
      : "diff";
  return (
    <div
      className={`code-block diff-block${digits === 0 ? " diff-block--plain" : ""}`}
      role="group"
      aria-label={t`${title} 변경 내용`}
    >
      <header>
        <span className="diff-block__title" title={only?.path || undefined}>
          {title}
        </span>
        <DiffCounts added={diff.added} removed={diff.removed} />
        <CodeCopyButton text={text} />
      </header>
      <div className="diff-block__frame">
        <div className="diff-lines" style={{ "--diff-digits": digits } as CSSProperties}>
          {shown.slices.map((slice, index) => (
            <div key={index} className="diff-block__section">
              {several && <FileHeader file={slice.file} />}
              {slice.rows.map((row, rowIndex) => (
                <Row key={rowIndex} row={row} />
              ))}
            </div>
          ))}
        </div>
        {folded.hidden > 0 && (
          <button
            type="button"
            className="tool-diff-more"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {expanded ? t("접기") : t`${folded.hidden}줄 더 보기`}
          </button>
        )}
      </div>
    </div>
  );
}
