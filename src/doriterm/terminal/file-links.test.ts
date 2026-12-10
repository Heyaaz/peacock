import { describe, expect, it } from "vitest";
import {
  cellRange,
  cellText,
  cellTextOfRow,
  findFileLinks,
  findTerminalLinkAt,
  findTerminalLinkAtCell,
  textIndexAtColumn,
} from "./file-links";

const texts = (line: string): string[] => findFileLinks(line).map((link) => link.text);

describe("file paths in terminal text", () => {
  it("takes a relative path whole, with its first directory and its line and column", () => {
    expect(findFileLinks("src/app/x.tsx:44")).toEqual([
      { kind: "file", text: "src/app/x.tsx:44", start: 0, end: 16, relative: true },
    ]);
    expect(texts("error in src/app/x.tsx:44:7 here")).toEqual(["src/app/x.tsx:44:7"]);
    expect(texts("see .github/workflows/ci.yml and ./a.ts and ../b/c.ts and ~/pro/d.md")).toEqual([
      ".github/workflows/ci.yml",
      "./a.ts",
      "../b/c.ts",
      "~/pro/d.md",
    ]);
    expect(findFileLinks("at /Users/me/repo/src/a.ts:3")[0]).toMatchObject({
      text: "/Users/me/repo/src/a.ts:3",
      start: 3,
      relative: false,
    });
    expect(findFileLinks("./a.ts ../b.ts src/c.ts ~/d.ts").map((link) => link.relative)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(texts("open C:\\Users\\me\\a.txt now")).toEqual(["C:\\Users\\me\\a.txt"]);
  });

  it("does not start a path in the middle of a word or another path", () => {
    expect(texts("src/app/x.tsx")).not.toContain("/app/x.tsx");
    expect(texts("x/src/app/x.tsx")).toEqual(["x/src/app/x.tsx"]);
    expect(texts("a_b/c.ts")).toEqual(["a_b/c.ts"]);
    expect(texts("~/x/../y/z.ts")).toEqual(["~/x/../y/z.ts"]);
  });

  it("leaves ordinary text with slashes alone", () => {
    for (const line of [
      "1/2",
      "and/or",
      "12/10",
      "on 12/10/2026 we",
      "TCP/IP",
      "read/write",
      "읽기/쓰기/삭제",
      "a / b",
      "// a comment",
      "https://example.com/docs/page.html",
      "see https://github.com/foo/bar/blob/main/src/a.ts#L3",
    ])
      expect(texts(line), line).toEqual([]);
  });

  it("takes a deeper plain path, and a file with an extension at any depth", () => {
    expect(texts("node_modules/.bin/tsc")).toEqual(["node_modules/.bin/tsc"]);
    expect(texts("docs/readme.md")).toEqual(["docs/readme.md"]);
    expect(texts("문서/한글.txt")).toEqual(["문서/한글.txt"]);
    expect(texts("app/(auth)/login/page.tsx")).toEqual(["app/(auth)/login/page.tsx"]);
  });

  it("leaves out a Korean or Japanese particle stuck to the end of a path", () => {
    expect(texts("src/app/x.tsx를 수정했습니다")).toEqual(["src/app/x.tsx"]);
    expect(texts("/Users/me/a.ts에서")).toEqual(["/Users/me/a.ts"]);
    expect(texts("./a.tsは")).toEqual(["./a.ts"]);
    expect(texts("src/app/x.tsx:44에서")).toEqual(["src/app/x.tsx:44"]);
    expect(texts("src/app/x.tsx를.")).toEqual(["src/app/x.tsx"]);
    // a path in Korean is still a path
    expect(texts("문서/한글.txt")).toEqual(["문서/한글.txt"]);
  });

  it("leaves out the punctuation after a path", () => {
    expect(texts("(see src/app/x.tsx)")).toEqual(["src/app/x.tsx"]);
    expect(texts("in src/app/x.tsx:44.")).toEqual(["src/app/x.tsx:44"]);
    expect(texts("src/a.ts, src/b.ts; and src/c.ts!")).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
    expect(texts("[src/app/x.tsx]")).toEqual(["src/app/x.tsx"]);
    expect(texts("(C:\\a\\b.txt)")).toEqual(["C:\\a\\b.txt"]);
    // a closing bracket that matches one inside the path stays
    expect(texts("src/foo(1).ts")).toEqual(["src/foo(1).ts"]);
  });

  it("is found at a character index by findTerminalLinkAt", () => {
    const line = "Edit src/app/x.tsx:44 or https://example.com/a/b.ts today";
    expect(findTerminalLinkAt(line, line.indexOf("app/x"))).toMatchObject({
      kind: "file",
      text: "src/app/x.tsx:44",
      relative: true,
    });
    expect(findTerminalLinkAt(line, line.indexOf("example"))).toMatchObject({ kind: "url" });
    expect(findTerminalLinkAt(line, 0)).toBeNull();
  });
});

/** A row's cells as xterm.js hands them out: a wide character, then an empty cell of width 0. */
function row(text: string, columns = 40) {
  const cells: Array<{ chars: string; width: number }> = [];
  for (const char of text) {
    const wide = /[\u1100-\u11ff\uac00-\ud7a3\u3040-\u30ff\u4e00-\u9fff]/u.test(char);
    cells.push({ chars: char, width: wide ? 2 : 1 });
    if (wide) cells.push({ chars: "", width: 0 });
  }
  while (cells.length < columns) cells.push({ chars: "", width: 1 });
  return {
    length: cells.length,
    getCell: (x: number) =>
      cells[x] ? { getChars: () => cells[x]!.chars, getWidth: () => cells[x]!.width } : undefined,
  };
}

describe("links in a row with wide characters", () => {
  it("maps characters to the cells they fill", () => {
    const map = cellTextOfRow(row("한글 a"));
    expect(map.text.startsWith("한글 a")).toBe(true);
    expect(map.columns.slice(0, 5)).toEqual([0, 2, 4, 5, 6]);
    expect(map.widths.slice(0, 5)).toEqual([2, 2, 1, 1, 1]);
    // the second half of a wide character is the same character
    expect(textIndexAtColumn(map, 1)).toBe(0);
    expect(textIndexAtColumn(map, 3)).toBe(1);
    expect(textIndexAtColumn(map, 4)).toBe(2);
    expect(textIndexAtColumn(map, 200)).toBe(-1);
  });

  it("puts a link after Korean text at its own columns, not at its character index", () => {
    const map = cellTextOfRow(row("한글 설명 src/app/x.tsx:44 끝"));
    const [link] = findFileLinks(map.text);
    expect(link!.text).toBe("src/app/x.tsx:44");
    // 한글(4 cells) + space + 설명(4) + space = 10 columns before the path, 16 characters long
    expect(cellRange(map, link!.start, link!.end)).toEqual({ start: 10, end: 26 });
    expect(link!.start).toBe(6);
  });

  it("finds the link under a column, including a column that is the second half of a wide character", () => {
    const map = cellTextOfRow(row("한글 src/a.ts"));
    expect(findTerminalLinkAtCell(map, 5)).toMatchObject({ kind: "file", text: "src/a.ts" });
    expect(findTerminalLinkAtCell(map, 12)).toMatchObject({ text: "src/a.ts" });
    expect(findTerminalLinkAtCell(map, 13)).toBeNull();
    // the column the character index 5 would be if the text were one cell per character
    expect(findTerminalLinkAtCell(map, 1)).toBeNull();
    expect(findTerminalLinkAtCell(map, 4)).toBeNull();
  });

  it("reads an emoji of two UTF-16 units as one character", () => {
    const map = cellText([
      { chars: "😀", width: 2 },
      { chars: "", width: 0 },
      { chars: " ", width: 1 },
      ...[..."src/a.ts"].map((chars) => ({ chars, width: 1 })),
    ]);
    expect(map.text).toBe("😀 src/a.ts");
    expect(map.columns.slice(0, 3)).toEqual([0, 0, 2]);
    const [link] = findFileLinks(map.text);
    expect(cellRange(map, link!.start, link!.end)).toEqual({ start: 3, end: 11 });
  });

  it("is the same as the text index in a row of single cells", () => {
    const map = cellTextOfRow(row("see src/a.ts"));
    const [link] = findFileLinks(map.text);
    expect(cellRange(map, link!.start, link!.end)).toEqual({ start: 4, end: 12 });
  });
});
