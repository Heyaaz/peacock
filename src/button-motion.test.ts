// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const indexCss = readFileSync("src/index.css", "utf8");
const appCss = readFileSync("src/App.css", "utf8");

/** The body of the first `@media <query> {` block, by its braces. */
function mediaBlock(css: string, query: string): string {
  const open = css.indexOf(`@media ${query} {`);
  if (open < 0) return "";
  const start = css.indexOf("{", open) + 1;
  let depth = 1;
  let index = start;
  while (depth > 0 && index < css.length) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") depth -= 1;
    index += 1;
  }
  return css.slice(start, index - 1);
}

describe("button press and hover motion", () => {
  const motion = mediaBlock(indexCss, "(prefers-reduced-motion: no-preference)");

  it("lives only where reduced motion is not asked for", () => {
    // Outside the block it would apply to everyone; this is what turns both off for reduced motion.
    expect(motion).not.toBe("");
    const outside = indexCss.replace(motion, "");
    expect(outside).not.toMatch(/:active/u);
    expect(outside).not.toMatch(/transition:[^;]*150ms/u);
  });

  it("eases a button's colors over 150ms on the shared curve, at zero specificity", () => {
    const rule = /:where\(button\) \{([^}]*)\}/u.exec(motion)?.[1] ?? "";
    for (const property of ["color", "background-color", "border-color", "box-shadow"])
      expect(rule).toContain(`${property} 150ms var(--ease-out)`);
    expect(rule).toContain("scale 150ms var(--ease-out)");
  });

  it("sinks a control to 0.97 while pressed, but not a disabled one or one that opens a menu", () => {
    const press = /(:where\([^)]*\):active:not\([^)]*\)) \{([^}]*)\}/u.exec(motion);
    expect(press?.[2]).toMatch(/scale: 0\.97/u);
    const selector = press?.[1] ?? "";
    for (const control of [".button-primary", ".button-secondary", ".button-danger", ".icon-button", ".send-button"])
      expect(selector).toContain(control);
    expect(selector).toContain(":disabled");
    expect(selector).toContain("[aria-haspopup]");
  });

  it("is not undone by a rule that names the pressed state elsewhere", () => {
    expect(appCss).not.toMatch(/:active\s*\{[^}]*scale/u);
  });
});
