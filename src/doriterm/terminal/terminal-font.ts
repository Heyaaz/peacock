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

export function attachTerminalFont(wt: WTerm): TerminalFont {
  const element = wt.element;
  const view = element.ownerDocument.defaultView;
  const fonts = element.ownerDocument.fonts;
  let measured = false;
  let disposed = false;
  const apply = (): void => {
    if (disposed) return;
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
