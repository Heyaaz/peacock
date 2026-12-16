import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { TERMINAL_OPTIONS } from "./terminal-ghostty";

const css = readFileSync("src/App.css", "utf8");

function rule(selector: string, from = 0): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`^${escaped}\\s*\\{([^}]*)\\}`, "mu").exec(css.slice(from));
  if (!match) throw new Error(`no rule for ${selector}`);
  return match[1]!;
}

describe("native-scale shell and terminal", () => {
  it("keeps desktop and phone layouts on the same pixel grid as the terminal", () => {
    const phone = css.indexOf("@media (max-width: 560px)");
    for (const block of [rule(".app-shell"), rule("  .app-shell", phone), rule(".terminal-pane__host")]) {
      expect(block).not.toMatch(/\bzoom\s*:/u);
    }
  });

  it("keeps padding off the host and on the xterm element, which is what the fit addon subtracts", () => {
    expect(rule(".terminal-pane__host")).toMatch(/padding:\s*0;/u);
    expect(rule(".terminal-pane__host .xterm")).toMatch(/padding:\s*2px;/u);
  });

  it("gives the libghostty renderer the terminal's font and takes wterm's card look away", () => {
    const pane = rule(".terminal-pane--ghostty");
    expect(pane).toMatch(new RegExp(`--terminal-font-size:\\s*${TERMINAL_OPTIONS.fontSize}px;`, "u"));
    expect(pane).toMatch(/--terminal-line-height:\s*1\.15;/u);
    const wterm = rule(".terminal-pane--ghostty .wterm");
    expect(wterm).toContain(`--term-font-family: ${TERMINAL_OPTIONS.fontFamily};`);
    expect(wterm).toContain("--term-font-size: var(--terminal-font-size);");
    expect(wterm).toContain("font-weight: 400;");
    expect(wterm).toContain("--term-line-height: var(--terminal-line-height);");
    expect(wterm).toContain("--term-row-height: calc(var(--terminal-font-size) * var(--terminal-line-height));");
    expect(wterm).toMatch(/border-radius:\s*0;/u);
    expect(wterm).toMatch(/box-shadow:\s*none;/u);
    expect(wterm).not.toMatch(/padding:\s*12px/u);
  });

  it("keeps wide glyphs centered in their cells on the native cell grid", () => {
    expect(rule(".terminal-pane--ghostty .wterm .term-size-probe")).toMatch(
      /letter-spacing:\s*var\(--term-native-spacing, 0px\);/u,
    );
    const wide = rule(".terminal-pane--ghostty .wterm .term-wide");
    expect(wide).toMatch(/text-align:\s*center;/u);
    expect(wide).toMatch(/letter-spacing:\s*0;/u);
    expect(css).not.toContain(".term-cjk");
  });

  it("draws a composition as underlined cells while the field and the cursor paint nothing", () => {
    const preedit = rule(".terminal-pane--ghostty .wterm .term-preedit");
    expect(preedit).toMatch(/position:\s*absolute;/u);
    expect(preedit).toMatch(/text-decoration:\s*underline;/u);
    expect(preedit).toMatch(/color:\s*var\(--term-preedit-fg\);/u);
    expect(rule(".terminal-pane--ghostty .wterm[data-preedit] textarea")).toMatch(/opacity:\s*0 !important;/u);
    expect(rule(".terminal-pane--ghostty .wterm[data-preedit] .term-cursor")).toMatch(/outline:\s*none !important;/u);
  });
});
