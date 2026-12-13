import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";

/** The rules of `.app-shell` and the sidebar's layout in the stylesheet, which jsdom cannot lay out. */
const css = readFile(path.resolve(__dirname, "../App.css"), "utf8");

/** The body of the first rule whose selector is exactly `selector`. */
function rule(source: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = source.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, "u"));
  expect(match, `a rule for ${selector}`).not.toBeNull();
  return match![1]!;
}

describe("the sidebar's column", () => {
  it("is the chosen width held between 180px and 480px or 40% of the window, in CSS", async () => {
    const shell = rule(await css, ".app-shell");
    expect(shell).toContain("grid-template-columns: var(--sidebar-column) minmax(0, 1fr);");
    expect(shell).toContain("--sidebar-width: 292px;");
    expect(shell).toContain("--sidebar-column: clamp(180px, var(--sidebar-width), min(480px, 40%));");
  });

  it("has no fixed column left in the narrow-window rule, which would ignore the chosen width", async () => {
    const source = await css;
    const narrow = source.match(/@media \(max-width: 980px\) \{\s*\.app-shell \{([^}]*)\}/u)?.[1];
    expect(narrow).toContain("--sidebar-width: 250px;");
    expect(narrow).not.toContain("grid-template-columns");
  });

  it("eases only when nothing says otherwise: a key, a drag and reduced motion land at once", async () => {
    const source = await css;
    expect(rule(source, ".app-shell")).toContain("transition: grid-template-columns var(--sidebar-motion) var(--sidebar-ease);");
    expect(rule(source, ".app-shell.is-sidebar-still")).toContain("--sidebar-motion: 0ms;");
    expect(source).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.app-shell \{\s*--sidebar-motion: 0ms;/u);
  });
});

describe("a collapsed sidebar", () => {
  it("applies only where the sidebar is a column, not the 76px rail or the drawer", async () => {
    const source = await css;
    const block = source.match(/@media \(min-width: 721px\) \{([\s\S]*?)\n\}\n@media/u)?.[1];
    expect(block).toBeDefined();
    expect(block).toContain(".app-shell.is-sidebar-collapsed {\n    --sidebar-column: 0px;");
    // hidden once closed, so Tab and a screen reader skip it; the border would stay a 1px line
    expect(block).toMatch(/\.is-sidebar-collapsed > \.sidebar \{[^}]*visibility: hidden;[^}]*border-right-width: 0;[^}]*\}/u);
    // every header that can sit under the window buttons starts after them
    for (const header of [".chat-header", ".inbox-view__header", ".parallel-view__header", ".project-list__header", ".repo-view__header"])
      expect(block).toContain(header);
    expect(block).toContain("padding-left: var(--sidebar-collapsed-inset);");
  });

  it("gives the headers no inset while the connection line is up, which sits beside the window buttons instead", async () => {
    const source = await css;
    const block = source.match(/@media \(min-width: 721px\) \{([\s\S]*?)\n\}\n@media/u)?.[1] ?? "";
    // every rule that moves a header over by the inset is held to the shell without the line
    const insets = [...block.matchAll(/([^{}]+)\{\s*padding-left: var\(--sidebar-collapsed-inset\);\s*\}/gu)];
    expect(insets).toHaveLength(1);
    expect(insets[0]![1]).toContain(".app-shell.is-sidebar-collapsed:not(.has-connection-banner)");
    // the line takes the inset as its own margin, so it clears the buttons where the headers do not
    expect(block).toMatch(/\.is-sidebar-collapsed > \.connection-banner \{\s*margin-left: var\(--sidebar-collapsed-inset\);/u);
    // and the shell wears the class the rule is held to
    expect(source).toContain(".app-shell.has-connection-banner {");
  });

  it("leaves room for the macOS window buttons, which end near 70px", async () => {
    const inset = (await css).match(/--sidebar-collapsed-inset: (\d+)px;/u);
    expect(Number(inset?.[1])).toBeGreaterThanOrEqual(96);
  });

  it("hides its controls below 721px, where there is no such sidebar", async () => {
    const source = await css;
    const hidden = source.match(/@media \(max-width: 720px\) \{\s*\/\*[^*]*\*\/\s*([^}]*)\{\s*display: none;/u)?.[1];
    expect(hidden).toContain(".sidebar-grip");
    expect(hidden).toContain(".sidebar-reveal");
    // named by its row as well: `.icon-button` sets its own display further down the file
    expect(hidden).toContain(".sidebar-titlebar .sidebar-collapse");
  });
});

describe("sidebar state dots", () => {
  it("gives working a non-hue cue and keeps unread clear of the green working dot", async () => {
    const source = await css;
    // A 6px green dot alone disappears beside another state of a similar hue.
    expect(rule(source, ".session-state-dot--running")).toContain("box-shadow:");
    // Frost's accent is teal; unread uses the palette's blue instead.
    expect(rule(source, ".unread-dot")).toContain("background: var(--info)");
  });

  it("keeps the news mark that stands in for the state dot on the 76px rail", async () => {
    const source = await css;
    const rail = source.slice(source.indexOf("@media (min-width: 561px) and (max-width: 720px) {\n  .sidebar {"));
    const hidden = rail.match(/([^{}]*)\{\s*display: none;/u)?.[1] ?? "";
    expect(hidden).toContain(".unread-dot:not(.unread-dot--state)");
    expect(hidden).not.toMatch(/\.unread-dot,/u);
  });
});

describe("the grip and the way back", () => {
  it("lets a click through the window-drag regions beside them", async () => {
    const source = await css;
    expect(rule(source, ".sidebar-grip")).toContain("-webkit-app-region: no-drag;");
    expect(rule(source, ".sidebar-reveal .icon-button")).toContain("-webkit-app-region: no-drag;");
    expect(rule(source, ".sidebar-collapse")).toContain("-webkit-app-region: no-drag;");
  });

  it("straddles the sidebar's edge, whatever width the column has", async () => {
    expect(rule(await css, ".sidebar-grip")).toContain("left: calc(var(--sidebar-column) - 3px);");
  });
});
