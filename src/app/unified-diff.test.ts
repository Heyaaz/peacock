import { describe, expect, it } from "vitest";
import {
  DIFF_FOLD_ROWS,
  DIFF_FOLD_SLACK,
  diffFileName,
  diffRowNumber,
  foldedDiff,
  isDiffLanguage,
  parseUnifiedDiff,
} from "./unified-diff";

const GIT_DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,4 +10,5 @@ function a() {",
  " keep",
  "-old",
  "+new",
  "+extra",
  " tail",
].join("\n");

describe("parseUnifiedDiff", () => {
  it("reads a git diff: its file, hunk header, counts and both line numbers", () => {
    const diff = parseUnifiedDiff(GIT_DIFF);
    expect(diff.files).toHaveLength(1);
    const [file] = diff.files;
    expect(file).toMatchObject({ path: "src/a.ts", status: "changed", added: 2, removed: 1 });
    expect(diff).toMatchObject({ added: 2, removed: 1, rowCount: 6 });
    expect(file?.rows).toEqual([
      { kind: "hunk", text: "@@ -10,4 +10,5 @@ function a() {" },
      { kind: "context", text: "keep", oldLine: 10, newLine: 10 },
      { kind: "del", text: "old", oldLine: 11 },
      { kind: "add", text: "new", newLine: 11 },
      { kind: "add", text: "extra", newLine: 12 },
      { kind: "context", text: "tail", oldLine: 12, newLine: 13 },
    ]);
  });

  it("does not count the file headers as removed and added lines", () => {
    const diff = parseUnifiedDiff("--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-a\n+b");
    expect(diff.files[0]).toMatchObject({ path: "x.txt", added: 1, removed: 1 });
    expect(diff.rowCount).toBe(3);
  });

  it("splits several files, and reads a new, a deleted and a renamed one", () => {
    const diff = parseUnifiedDiff(
      [
        "diff --git a/new.ts b/new.ts",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/new.ts",
        "@@ -0,0 +1,2 @@",
        "+one",
        "+two",
        "diff --git a/gone.ts b/gone.ts",
        "deleted file mode 100644",
        "--- a/gone.ts",
        "+++ /dev/null",
        "@@ -1 +0,0 @@",
        "-bye",
        "diff --git a/old.ts b/moved.ts",
        "similarity index 100%",
        "rename from old.ts",
        "rename to moved.ts",
      ].join("\n"),
    );
    expect(diff.files.map((file) => [file.path, file.status, file.added, file.removed])).toEqual([
      ["new.ts", "added", 2, 0],
      ["gone.ts", "deleted", 0, 1],
      ["moved.ts", "renamed", 0, 0],
    ]);
    expect(diff.files[2]?.from).toBe("old.ts");
    expect(diff.files[2]?.rows).toEqual([]);
  });

  it("reads a block of bare marked lines with no headers at all, without numbers", () => {
    const diff = parseUnifiedDiff("-const a = 1;\n+const a = 2;\n unchanged");
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]?.path).toBe("");
    expect(diff.files[0]?.rows).toEqual([
      { kind: "del", text: "const a = 1;" },
      { kind: "add", text: "const a = 2;" },
      { kind: "context", text: "unchanged" },
    ]);
  });

  it("keeps a removed line that starts with dashes inside a counted hunk", () => {
    const diff = parseUnifiedDiff(
      ["@@ -1,3 +1,2 @@", " keep", "--- not a header", "-- also removed", "+++ added"].join("\n"),
    );
    const kinds = diff.files[0]?.rows.map((row) => row.kind);
    // The header counts say two old and two new lines follow; the rest is read by its mark.
    expect(kinds?.slice(0, 3)).toEqual(["hunk", "context", "del"]);
    expect(diff.files).toHaveLength(1);
  });

  it("reads a hunk whose header counts disagree with its lines", () => {
    const diff = parseUnifiedDiff("@@ -1,2 +1,2 @@\n a\n-b\n+c\n+d\n e\n@@ -20 +20 @@\n-x\n+y");
    expect(diff.files[0]).toMatchObject({ added: 3, removed: 2 });
    expect(diff.files[0]?.rows.filter((row) => row.kind === "hunk")).toHaveLength(2);
  });

  it("starts the next file even where the last hunk's header over-counted its lines", () => {
    const diff = parseUnifiedDiff(
      ["@@ -1,9 +1,9 @@", "-a", "+b", "--- a/next.ts", "+++ b/next.ts", "@@ -1 +1 @@", "-c", "+d"].join("\n"),
    );
    expect(diff.files.map((file) => file.path)).toEqual(["", "next.ts"]);
    expect(diff.files[1]).toMatchObject({ added: 1, removed: 1 });
    expect(diff.files[0]).toMatchObject({ added: 1, removed: 1 });
  });

  it("draws a diff cut off in the middle of a hunk", () => {
    const diff = parseUnifiedDiff("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,5 +1,5 @@\n a\n-b\n+");
    expect(diff.files[0]?.rows.map((row) => row.kind)).toEqual(["hunk", "context", "del", "add"]);
  });

  it("leaves out the no-newline note and normalizes line endings", () => {
    const diff = parseUnifiedDiff("@@ -1 +1 @@\r\n-a\r\n\\ No newline at end of file\r\n+b\r\n");
    expect(diff.files[0]?.rows.map((row) => row.text)).toEqual(["@@ -1 +1 @@", "a", "b"]);
  });

  it("is empty for empty text and never throws on text that is not a diff", () => {
    expect(parseUnifiedDiff("").rowCount).toBe(0);
    expect(() => parseUnifiedDiff("@@@@ -- ++ \u0000 \\\n\n\n+")).not.toThrow();
  });
});

describe("diffRowNumber", () => {
  it("shows the old number only for a line that no longer exists", () => {
    expect(diffRowNumber({ kind: "del", text: "", oldLine: 4 })).toBe(4);
    expect(diffRowNumber({ kind: "add", text: "", newLine: 7 })).toBe(7);
    expect(diffRowNumber({ kind: "context", text: "", oldLine: 4, newLine: 5 })).toBe(5);
    expect(diffRowNumber({ kind: "hunk", text: "@@" })).toBeUndefined();
  });
});

describe("isDiffLanguage", () => {
  it("names the fences that are diffs", () => {
    for (const language of ["diff", "patch", "udiff", "Diff"]) expect(isDiffLanguage(language)).toBe(true);
    for (const language of ["ts", "difftastic", "", undefined]) expect(isDiffLanguage(language)).toBe(false);
  });
});

describe("diffFileName", () => {
  it("is the last segment of the path", () => {
    expect(diffFileName("src/app/a.ts")).toBe("a.ts");
    expect(diffFileName("a.ts")).toBe("a.ts");
    expect(diffFileName("")).toBe("");
  });
});

function longDiff(rows: number): string {
  return ["@@ -1,1 +1,1 @@", ...Array.from({ length: rows - 1 }, (_, index) => `+line ${index}`)].join("\n");
}

describe("foldedDiff", () => {
  it("shows a short diff whole", () => {
    const diff = parseUnifiedDiff(longDiff(DIFF_FOLD_ROWS + DIFF_FOLD_SLACK));
    const folded = foldedDiff(diff);
    expect(folded.hidden).toBe(0);
    expect(folded.slices[0]?.rows).toHaveLength(DIFF_FOLD_ROWS + DIFF_FOLD_SLACK);
  });

  it("folds a long one after the limit and says how many rows are hidden", () => {
    const diff = parseUnifiedDiff(longDiff(100));
    const folded = foldedDiff(diff);
    expect(folded.slices[0]?.rows).toHaveLength(DIFF_FOLD_ROWS);
    expect(folded.hidden).toBe(100 - DIFF_FOLD_ROWS);
  });

  it("counts a file's header as a row when there are several, and drops files past the fold", () => {
    const text = Array.from({ length: 5 }, (_, file) =>
      [`diff --git a/f${file} b/f${file}`, "@@ -1 +1,9 @@", ...Array.from({ length: 9 }, (_, n) => `+l${n}`)].join("\n"),
    ).join("\n");
    const diff = parseUnifiedDiff(text);
    expect(diff.files).toHaveLength(5);
    const folded = foldedDiff(diff, 20);
    const shown = folded.slices.reduce((sum, slice) => sum + slice.rows.length + 1, 0);
    expect(shown).toBe(20);
    expect(folded.hidden).toBe(diff.rowCount - folded.slices.reduce((sum, slice) => sum + slice.rows.length, 0));
    expect(folded.slices.length).toBeLessThan(5);
  });
});
