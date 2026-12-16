/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/use-terminal-font.ts
 */

import type { WTerm } from "@wterm/dom";
import { wideGlyphScaler } from "./face-scales";
import { applyFontMetrics } from "./font-metrics";

export interface TerminalFont {
  apply(): void;
  dispose(): void;
}

export function terminalRowHeight(fontSize: number, lineHeight: number): number | undefined {
  if (!(fontSize > 0) || !(lineHeight > 0)) return undefined;
  return Math.round(fontSize * lineHeight * 100) / 100;
}

function syncRowHeight(element: HTMLElement): void {
  const style = getComputedStyle(element);
  const fontSize =
    parseFloat(style.getPropertyValue("--terminal-font-size")) ||
    parseFloat(style.getPropertyValue("--term-font-size")) ||
    parseFloat(style.fontSize);
  const lineHeight =
    parseFloat(style.getPropertyValue("--terminal-line-height")) ||
    parseFloat(style.getPropertyValue("--term-line-height")) ||
    parseFloat(style.lineHeight);
  const height = terminalRowHeight(fontSize, lineHeight);
  if (height !== undefined) element.style.setProperty("--term-row-height", `${height}px`);
}

export function attachTerminalFont(wt: WTerm): TerminalFont {
  const element = wt.element;
  const view = element.ownerDocument.defaultView;
  const fonts = element.ownerDocument.fonts;
  let measured = false;
  let disposed = false;
  const apply = (): void => {
    if (disposed) return;
    syncRowHeight(element);
    measured = applyFontMetrics(element);
    if (wt.autoResize) wt.fit();
    wt.setWideGlyphScale(wideGlyphScaler(element));
  };
  const shown = new ResizeObserver(() => {
    if (!measured && element.getBoundingClientRect().width > 0) apply();
  });
  shown.observe(element);
  const frame = requestAnimationFrame(apply);
  fonts?.addEventListener?.("loadingdone", apply);
  view?.addEventListener("resize", apply);
  apply();
  return {
    apply,
    dispose() {
      disposed = true;
      shown.disconnect();
      cancelAnimationFrame(frame);
      fonts?.removeEventListener?.("loadingdone", apply);
      view?.removeEventListener("resize", apply);
    },
  };
}
