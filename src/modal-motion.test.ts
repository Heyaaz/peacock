// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync("src/App.css", "utf8");

function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`^${escaped} \\{([^}]*)\\}`, "mu").exec(css)?.[1] ?? "";
}

function keyframes(name: string): string {
  return new RegExp(`@keyframes ${name} \\{([\\s\\S]*?)\\n\\}\\n`, "u").exec(css)?.[1] ?? "";
}

describe("a modal's way in", () => {
  it("fades the veil in over 150ms, by its color and blur so the window is not faded twice", () => {
    expect(rule(".modal-backdrop")).toMatch(/animation: modal-backdrop-in 150ms ease-out/u);
    const veil = keyframes("modal-backdrop-in");
    expect(veil).toMatch(/background-color: transparent/u);
    expect(veil).toMatch(/backdrop-filter: blur\(0px\)/u);
    // An opacity on the veil would carry the window with it, which then fades on its own as well.
    expect(veil).not.toMatch(/opacity/u);
  });

  it("fades the window in over 150ms while it grows from 0.98", () => {
    expect(rule(".modal-backdrop > *")).toMatch(/animation: modal-in 150ms var\(--ease-out\)/u);
    const grow = keyframes("modal-in");
    expect(grow).toMatch(/opacity: 0/u);
    expect(grow).toMatch(/scale: 0\.98/u);
  });

  it("only fades the window for reduced motion", () => {
    expect(keyframes("modal-fade-in")).toMatch(/opacity: 0/u);
    expect(keyframes("modal-fade-in")).not.toMatch(/scale/u);
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\/\*[^*]*\*\/\s*\.modal-backdrop > \* \{\s*animation-name: modal-fade-in;/u,
    );
  });
});
