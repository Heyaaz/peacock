/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/font-metrics.ts
 */

const LAYOUT_UNITS = 64;

export function applyFontMetrics(element: HTMLElement): boolean {
  const style = getComputedStyle(element);
  const context = element.ownerDocument.createElement("canvas").getContext("2d");
  if (context === null) return false;
  context.font = `1000px ${style.fontFamily}`;
  const metrics = context.measureText("W");
  const lineHeight = (metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent) / 1000;
  const probe = element.ownerDocument.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;width:auto;white-space:pre;letter-spacing:0";
  probe.textContent = "W";
  element.appendChild(probe);
  const advance = Math.round(probe.getBoundingClientRect().width * LAYOUT_UNITS) / LAYOUT_UNITS;
  probe.remove();
  if (!(advance > 0)) return false;
  const dpr = element.ownerDocument.defaultView?.devicePixelRatio ?? 1;
  element.style.setProperty("--term-line-height", String(lineHeight));
  element.style.setProperty("--term-device-pixel", `${1 / dpr}px`);
  element.style.setProperty("--term-native-cell-width", `${Math.round(advance * dpr) / dpr}px`);
  element.style.setProperty("--term-native-spacing", `${Math.round(advance * dpr) / dpr - advance}px`);
  return true;
}
