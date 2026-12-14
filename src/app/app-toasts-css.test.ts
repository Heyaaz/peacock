import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

const css = readFile(path.resolve(__dirname, "../App.css"), "utf8");

function rulesNaming(source: string, prefix: RegExp): Array<[string, string]> {
  const found: Array<[string, string]> = [];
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
      expect(body, selector).not.toContain("position: fixed");
      expect(body, selector).not.toContain("bottom: 22px");
      expect(body, selector).not.toContain("translateX(-50%)");
      expect(selector, selector).not.toMatch(/\.app-error\s+(button|span)\b/u);
    }
  });

  it("define the screen's own box once", async () => {
    const screen = rulesNaming(await css, /^\.app-error$/u);
    expect(screen).toHaveLength(1);
    expect(screen[0]![1]).toContain("min-height: 100dvh;");
  });
});

describe("the notices' classes", () => {
  it("are placed against a column, never fixed to the window's middle", async () => {
    const [[, container]] = rulesNaming(await css, /^\.app-toasts$/u) as [[string, string]];
    expect(container).toContain("position: absolute;");
    expect(container).toContain("flex-direction: column;");
    expect(container).not.toContain("position: fixed");
    expect(container).not.toContain("left: 50%");
    expect(container).not.toContain("translateX(-50%)");
  });

  it("go over the composer, inside the conversation's column", async () => {
    const source = await css;
    const placed = rulesNaming(source, /^\.app-toasts--composer$/u)[0]![1];
    expect(placed).toMatch(/bottom: calc\(100% \+ \d+px\);/u);
    expect(placed).toContain("left: 0;");
    expect(placed).toContain("right: 0;");
    expect(rulesNaming(source, /^\.composer-wrap$/u)[0]![1]).toContain("position: relative;");
  });

  it("stay under the composer's menus, which open upward over the same strip", async () => {
    const source = await css;
    const zOf = (body: string): number | undefined => {
      const z = body.match(/z-index:\s*(\d+);/u)?.[1];
      return z === undefined ? undefined : Number(z);
    };
    const notice = zOf(rulesNaming(source, /^\.app-toasts--composer$/u)[0]![1]);
    expect(notice).toBeDefined();
    const menus = [".command-palette", ".config-option-menu", ".model-catalog-picker", ".turn-status-todo-menu"].map((menu) => {
      const levels = rulesNaming(source, new RegExp(`${menu.replace(".", "\\.")}(?![\\w-])`, "u"))
        .map(([, body]) => zOf(body))
        .filter((level): level is number => level !== undefined);
      expect(levels.length, menu).toBeGreaterThan(0);
      return Math.min(...levels);
    });
    expect(notice!).toBeLessThan(Math.min(...menus));
    expect(notice!).toBeGreaterThan(6);
  });

  it("start above the transcript's scroll-to-latest button, which floats over the same strip", async () => {
    const source = await css;
    const lift = Number(rulesNaming(source, /^\.app-toasts--composer$/u)[0]![1].match(/bottom: calc\(100% \+ (\d+)px\);/u)?.[1]);
    const button = Number(rulesNaming(source, /^\.scroll-to-latest$/u)[0]![1].match(/bottom: (\d+)px;/u)?.[1]);
    expect(button).toBeGreaterThan(0);
    expect(lift).toBeGreaterThanOrEqual(button + 32);
  });

  it("go at the bottom of a terminal, which is the box they are placed against", async () => {
    const source = await css;
    expect(rulesNaming(source, /^\.app-toasts--pane$/u)[0]![1]).toContain("bottom: 16px;");
    expect(rulesNaming(source, /^\.terminal-split-container$/u)[0]![1]).toContain("position: relative;");
    expect(rulesNaming(source, /^\.terminal-pane$/u)[0]![1]).toContain("position: relative;");
  });

  it("go in the empty screen's flow, and from the sidebar's edge to the window's elsewhere", async () => {
    const source = await css;
    expect(rulesNaming(source, /^\.app-toasts--inline$/u)[0]![1]).toContain("position: static;");
    const column = rulesNaming(source, /^\.app-toasts--column$/u)[0]![1];
    expect(column).toContain("left: var(--sidebar-column);");
    expect(column).toContain("right: 0;");
  });

  it("start after the sidebar's rail or drawer where the sidebar is one", async () => {
    const source = await css;
    expect(source).toMatch(/@media \(max-width: 720px\) \{\s*\.app-toasts--column \{\s*left: 76px;/u);
    expect(source).toMatch(/@media \(max-width: 560px\) \{[^@]*?\.app-toasts--column \{\s*left: 0;/u);
  });

  it("are no wider than the column they are in", async () => {
    const [[, toast]] = rulesNaming(await css, /^\.app-toast$/u) as [[string, string]];
    expect(toast).toContain("max-width: min(620px, 100%);");
    expect(toast).not.toContain("100vw");
  });

  it("show a long message whole, wrapped, scrolling once it is taller than a handful of lines", async () => {
    const [[, message]] = rulesNaming(await css, /^\.app-toast__message$/u) as [[string, string]];
    expect(message).toContain("overflow-wrap: anywhere;");
    expect(message).toContain("white-space: pre-wrap;");
    expect(message).toContain("overflow-y: auto;");
    expect(message).not.toContain("text-overflow: ellipsis");
    expect(message).not.toContain("white-space: nowrap");
    expect(message).toContain("max-height: min(144px, 20vh);");
    expect(message).not.toContain("40vh");
  });

  it("tell an error from an announcement by more than the words", async () => {
    const source = await css;
    const error = rulesNaming(source, /^\.app-toast--error$/u)[0]![1];
    const info = rulesNaming(source, /^\.app-toast--info$/u)[0]![1];
    expect(error).not.toBe(info);
    expect(info).toContain("var(--bg-panel)");
  });
});
