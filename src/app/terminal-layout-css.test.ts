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

describe("the terminal inside the zoomed app shell", () => {
  it("sets the shell's zoom in one variable, 1.1 and 1 on a phone", () => {
    const shell = rule(".app-shell");
    expect(shell).toMatch(/--shell-zoom:\s*1\.1;/u);
    expect(shell).toMatch(/zoom:\s*var\(--shell-zoom\);/u);
    const phone = css.indexOf("@media (max-width: 560px)");
    expect(rule("  .app-shell", phone).replace(/^\s+/gmu, "")).toMatch(/--shell-zoom:\s*1;/u);
  });

  it("divides the zoom back out on the host, so pointer positions and cell sizes agree", () => {
    const host = rule(".terminal-pane__host");
    expect(host).toMatch(/zoom:\s*calc\(1 \/ var\(--shell-zoom, 1\)\);/u);
  });

  it("keeps padding off the host and on the xterm element, which is what the fit addon subtracts", () => {
    expect(rule(".terminal-pane__host")).toMatch(/padding:\s*0;/u);
    expect(rule(".terminal-pane__host .xterm")).toMatch(/padding:\s*2px;/u);
  });

  it("gives the libghostty renderer the terminal's font and takes wterm's card look away", () => {
    const wterm = rule(".terminal-pane--ghostty .wterm");
    expect(wterm).toContain(`--term-font-family: ${TERMINAL_OPTIONS.fontFamily};`);
    expect(wterm).toMatch(new RegExp(`--term-font-size:\\s*${TERMINAL_OPTIONS.fontSize}px;`, "u"));
    expect(wterm).toMatch(/--term-line-height:\s*1;/u);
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
