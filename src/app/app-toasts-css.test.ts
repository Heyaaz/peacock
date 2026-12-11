import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = readFile(path.resolve(__dirname, "../App.css"), "utf8");

/** Every rule of the stylesheet whose selector list names `prefix`, as [selector, body]. */
function rulesNaming(source: string, prefix: RegExp): Array<[string, string]> {
  const found: Array<[string, string]> = [];
  // a comment is not a selector, and a comment that says `.app-error` must not be read as one
  const bare = source.replace(/\/\*[\s\S]*?\*\//gu, "");
  for (const match of bare.matchAll(/(?:^|\n)([^{}\n@][^{}]*)\{([^}]*)\}/gu)) {
    const selector = match[1]!.trim();
    if (prefix.test(selector)) found.push([selector, match[2]!]);
  }
  return found;
}

describe("the crash screen's classes", () => {
  it("keep their own styles: nothing of the bottom notice is left on .app-error", async () => {
    const rules = rulesNaming(await css, /\.app-error(?![\w-])/u);
    expect(rules.length).toBeGreaterThan(0);
    for (const [selector, body] of rules) {
      // a notice is fixed to the window's bottom edge; the crash screen fills it
      expect(body, selector).not.toContain("position: fixed");
      expect(body, selector).not.toContain("bottom: 22px");
      expect(body, selector).not.toContain("translateX(-50%)");
      // and the 20px close button of the notice is not every button on the crash screen
      expect(selector, selector).not.toMatch(/\.app-error\s+(button|span)\b/u);
    }
  });

  it("define the screen's own box once", async () => {
    const screen = rulesNaming(await css, /^\.app-error$/u);
    expect(screen).toHaveLength(1);
    expect(screen[0]![1]).toContain("min-height: 100dvh;");
  });
});

describe("the bottom notice's classes", () => {
  it("are fixed to the window's bottom edge, one row for each notice", async () => {
    const [[, container]] = rulesNaming(await css, /^\.app-toasts$/u) as [[string, string]];
    expect(container).toContain("position: fixed;");
    expect(container).toContain("flex-direction: column;");
  });

  it("show a long message whole, wrapped, instead of cutting it at the first line", async () => {
    // an error stays until it is read, and a worktree warning is more than one line
    const [[, message]] = rulesNaming(await css, /^\.app-toast__message$/u) as [[string, string]];
    expect(message).toContain("overflow-wrap: anywhere;");
    expect(message).toContain("white-space: pre-wrap;");
    expect(message).not.toContain("text-overflow: ellipsis");
    expect(message).not.toContain("white-space: nowrap");
    expect(message).toContain("max-height: 40vh;");
  });

  it("tell an error from an announcement by more than the words", async () => {
    const source = await css;
    const error = rulesNaming(source, /^\.app-toast--error$/u)[0]![1];
    const info = rulesNaming(source, /^\.app-toast--info$/u)[0]![1];
    expect(error).not.toBe(info);
    // the announcement follows the theme; the error keeps its own red in both
    expect(info).toContain("var(--bg-panel)");
  });
});
