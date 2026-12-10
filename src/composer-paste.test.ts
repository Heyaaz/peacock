import { describe, expect, it } from "vitest";
import {
  MAX_PASTED_TEXTS,
  PASTE_TILE_THRESHOLD,
  clipboardFiles,
  decidePaste,
  pasteBecomesTile,
  pasteClaimsFiles,
  pastedTextBody,
  pastedTextPreview,
  pastedTextStats,
  textIsOnlyFileNames,
  textWithRestoredPaste,
  withPastedTexts,
} from "./composer-paste";

const png = (name = "image.png") => new File(["x"], name, { type: "image/png" });
const log = (name = "build.log") => new File(["x"], name, { type: "text/plain" });
const long = (length = PASTE_TILE_THRESHOLD + 1) => "a".repeat(length);

describe("pasteBecomesTile", () => {
  it("holds a paste longer than 4,000 characters and types one up to it", () => {
    expect(pasteBecomesTile(long(PASTE_TILE_THRESHOLD), 0)).toBe(false);
    expect(pasteBecomesTile(long(PASTE_TILE_THRESHOLD + 1), 0)).toBe(true);
  });

  it("types a long paste once the draft holds as many tiles as it can", () => {
    expect(pasteBecomesTile(long(), MAX_PASTED_TEXTS - 1)).toBe(true);
    expect(pasteBecomesTile(long(), MAX_PASTED_TEXTS)).toBe(false);
  });

  it("holds nothing for whitespace alone", () => {
    expect(pasteBecomesTile(" \n".repeat(PASTE_TILE_THRESHOLD), 0)).toBe(false);
  });
});

describe("pasteClaimsFiles", () => {
  it("claims a clipboard with files and no text", () => {
    expect(pasteClaimsFiles("", [png()])).toBe(true);
    expect(pasteClaimsFiles("  \n", [png()])).toBe(true);
  });

  it("claims a Finder copy whose text is only the file names", () => {
    expect(pasteClaimsFiles("build.log", [log()])).toBe(true);
    expect(pasteClaimsFiles("build.log\nimage.png", [log(), png()])).toBe(true);
    expect(pasteClaimsFiles("build.log\nother.log", [log()])).toBe(false);
  });

  it("claims an image copied from a page, whose text is its address", () => {
    expect(pasteClaimsFiles("https://example.com/cat.png", [png()])).toBe(true);
    expect(pasteClaimsFiles("https://example.com/cat.png", [log()])).toBe(false);
    expect(pasteClaimsFiles("see https://example.com/cat.png", [png()])).toBe(false);
  });

  it("leaves a spreadsheet cell to the text it also carries", () => {
    expect(pasteClaimsFiles("42", [png()])).toBe(false);
  });

  it("has nothing to claim without files", () => {
    expect(pasteClaimsFiles("", [])).toBe(false);
  });
});

describe("textIsOnlyFileNames", () => {
  it("needs every line to name a file", () => {
    expect(textIsOnlyFileNames("a.txt\r\n b.txt ", ["a.txt", "b.txt"])).toBe(true);
    expect(textIsOnlyFileNames("a.txt\nc.txt", ["a.txt", "b.txt"])).toBe(false);
    expect(textIsOnlyFileNames("", ["a.txt"])).toBe(false);
  });
});

describe("decidePaste", () => {
  it("lets a short text be typed", () => {
    expect(decidePaste({ text: "hello", files: [], tiles: 0 })).toEqual({ type: "type" });
  });

  it("holds a long text as a tile with its line endings normalised", () => {
    const text = `${"line\r\n".repeat(1_000)}`;
    expect(decidePaste({ text, files: [], tiles: 0 })).toEqual({
      type: "tile",
      text: text.replace(/\r\n/gu, "\n"),
    });
  });

  it("holds a long text even when the clipboard carries an image of it", () => {
    expect(decidePaste({ text: long(), files: [png()], tiles: 0 }).type).toBe("tile");
  });

  it("attaches the files of a clipboard that has no text", () => {
    const files = [png()];
    expect(decidePaste({ text: "", files, tiles: 0 })).toEqual({ type: "attach", files });
  });

  it("types a short text that came with a picture", () => {
    expect(decidePaste({ text: "42", files: [png()], tiles: 0 })).toEqual({ type: "type" });
  });

  it("falls back to attaching when the tiles are full and only a file is left to take", () => {
    expect(decidePaste({ text: "", files: [png()], tiles: MAX_PASTED_TEXTS }).type).toBe("attach");
    expect(decidePaste({ text: long(), files: [], tiles: MAX_PASTED_TEXTS }).type).toBe("type");
  });
});

describe("clipboardFiles", () => {
  it("reads the file list", () => {
    const file = png();
    expect(clipboardFiles({ files: [file], items: [] })).toEqual([file]);
  });

  it("reads the items when the list is empty, skipping text items", () => {
    const file = png();
    expect(
      clipboardFiles({
        files: [],
        items: [
          { kind: "string", getAsFile: () => null },
          { kind: "file", getAsFile: () => file },
          { kind: "file", getAsFile: () => null },
        ],
      }),
    ).toEqual([file]);
  });

  it("is empty for a clipboard with neither", () => {
    expect(clipboardFiles({})).toEqual([]);
    expect(clipboardFiles({ files: null, items: null })).toEqual([]);
  });
});

describe("pasted text in a message", () => {
  const paste = (text: string, id = text) => ({ id, text });

  it("sends the typed words and then each paste, a blank line apart", () => {
    expect(withPastedTexts("why did it fail?", [paste("log one\n"), paste("log two")])).toBe(
      "why did it fail?\n\nlog one\n\nlog two",
    );
  });

  it("sends only the paste when nothing was typed, keeping its first line's indentation", () => {
    expect(withPastedTexts("  ", [paste("  indented\nnext\n\n")])).toBe("  indented\nnext");
  });

  it("is the typed text itself when nothing is held", () => {
    expect(withPastedTexts("  hello ", [])).toBe("hello");
    expect(withPastedTexts("", [])).toBe("");
  });

  it("puts a pressed tile's text after what is in the box, on a line of its own", () => {
    expect(textWithRestoredPaste("", "pasted")).toBe("pasted");
    expect(textWithRestoredPaste("look:", "pasted")).toBe("look:\npasted");
    expect(textWithRestoredPaste("look:\n", "pasted")).toBe("look:\npasted");
  });
});

describe("tile text", () => {
  it("counts lines and characters", () => {
    expect(pastedTextStats("a\nb\nc")).toEqual({ lines: 3, characters: 5 });
  });

  it("previews the first words on one line", () => {
    expect(pastedTextPreview("a\n\n  b   c")).toBe("a b c");
    const preview = pastedTextPreview("word ".repeat(100), 20);
    expect(preview.length).toBe(20);
    expect(preview.endsWith("…")).toBe(true);
  });

  it("normalises line endings", () => {
    expect(pastedTextBody("a\r\nb\rc")).toBe("a\nb\nc");
  });
});
