/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/use-preedit.ts
 */

import type { WTerm } from "@wterm/dom";
import type { GhosttyCore } from "@wterm/ghostty";
import { wideGlyphScaler } from "./face-scales";
import { CodepointWidths, type PreeditCodepoint, preeditRange } from "./preedit";

function preeditCells(element: HTMLElement, codepoints: readonly PreeditCodepoint[]): HTMLElement[] {
  const scale = wideGlyphScaler(element);
  return codepoints.map((codepoint) => {
    const cell = element.ownerDocument.createElement("span");
    if (codepoint.wide) {
      cell.className = "term-wide";
      cell.style.width = "calc(2 * var(--term-cell-width, 1ch))";
      const factor = scale?.(codepoint.text) ?? 1;
      if (factor !== 1) cell.style.fontSize = `${factor}em`;
    }
    cell.textContent = codepoint.text;
    return cell;
  });
}

export function attachPreedit(wt: WTerm, loadWidthCore: () => Promise<GhosttyCore>): () => void {
  const element = wt.element;
  const input = element.querySelector("textarea");
  if (input === null) return () => undefined;
  const grid = element.querySelector(".term-grid") ?? element;
  const widths = new CodepointWidths(loadWidthCore);
  let shown: HTMLElement | null = null;
  let generation = 0;
  let composing = "";
  let frame = 0;
  const replace = (): void => {
    if (composing === "" || frame !== 0) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      if (composing !== "") void draw(composing);
    });
  };
  const changed = new MutationObserver(replace);
  const resized = new ResizeObserver(replace);
  const clear = (): void => {
    generation += 1;
    composing = "";
    cancelAnimationFrame(frame);
    frame = 0;
    changed.disconnect();
    resized.disconnect();
    shown?.remove();
    shown = null;
    delete element.dataset["preedit"];
  };
  const draw = async (text: string): Promise<void> => {
    const mine = (generation += 1);
    const codepoints = await widths.of(text);
    const bridge = wt.bridge;
    const first = element.querySelector<HTMLElement>(".term-row:not(.term-scrollback-row)");
    if (mine !== generation || bridge === null || first === null) return;
    const cell = Number.parseFloat(getComputedStyle(element).getPropertyValue("--term-cell-width"));
    if (!(cell > 0)) return;
    const cols = bridge.getCols();
    const cursor = bridge.getCursor();
    const range = preeditRange(codepoints, Math.min(cursor.col, cols - 1), cols - 1);
    const drawn = codepoints.slice(range.offset);
    const host = element.getBoundingClientRect();
    const origin = first.getBoundingClientRect();
    const left = `${origin.left - host.left - element.clientLeft + element.scrollLeft + range.start * cell}px`;
    const top = `${origin.top - host.top - element.clientTop + element.scrollTop + cursor.row * origin.height}px`;
    if (shown === null) {
      shown = element.ownerDocument.createElement("div");
      shown.className = "term-row term-preedit";
      shown.setAttribute("aria-hidden", "true");
      element.dataset["preedit"] = "";
      element.appendChild(shown);
    }
    if (shown.textContent !== drawn.map((each) => each.text).join("")) {
      shown.replaceChildren(...preeditCells(element, drawn));
    }
    if (shown.style.left !== left) shown.style.left = left;
    if (shown.style.top !== top) shown.style.top = top;
  };
  const show = (text: string): void => {
    if (composing === "") {
      changed.observe(grid, { childList: true, subtree: true, characterData: true, attributes: true });
      resized.observe(element);
    }
    composing = text;
    void draw(composing);
  };
  const onUpdate = (event: CompositionEvent): void => {
    if (event.data === "") {
      clear();
      return;
    }
    show(event.data);
  };
  input.addEventListener("compositionupdate", onUpdate);
  input.addEventListener("compositionend", clear);
  input.addEventListener("blur", clear);
  wt.setPreeditListener((text) => (text === "" ? clear() : show(text)));
  return () => {
    wt.setPreeditListener(null);
    input.removeEventListener("compositionupdate", onUpdate);
    input.removeEventListener("compositionend", clear);
    input.removeEventListener("blur", clear);
    clear();
    widths.dispose();
  };
}
