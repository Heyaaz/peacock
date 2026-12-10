/**
 * Zoom arithmetic for the image lightbox.
 *
 * Zoom 1 is the picture fitted to the window (never upscaled: a small picture is shown at
 * its own size); every other zoom is a multiple of that fitted size. There is no zoom
 * below 1: zooming out only ever returns to the fit.
 */
export const LIGHTBOX_MIN_ZOOM = 1;
export const LIGHTBOX_MAX_ZOOM = 8;
/** What one press of + or - multiplies the zoom by. */
export const LIGHTBOX_ZOOM_STEP = 1.25;
/** What a double click on a fitted picture zooms to. */
export const LIGHTBOX_DOUBLE_CLICK_ZOOM = 2;

export interface LightboxSize {
  width: number;
  height: number;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return LIGHTBOX_MIN_ZOOM;
  const rounded = Math.round(zoom * 100) / 100;
  return Math.min(LIGHTBOX_MAX_ZOOM, Math.max(LIGHTBOX_MIN_ZOOM, rounded));
}

/** One step in or out. */
export function stepZoom(zoom: number, direction: 1 | -1): number {
  return clampZoom(direction === 1 ? zoom * LIGHTBOX_ZOOM_STEP : zoom / LIGHTBOX_ZOOM_STEP);
}

/**
 * Zoom after a pinch or a ctrl-wheel. A trackpad pinch arrives as many small wheel events
 * with ctrlKey set, so the zoom follows the delta continuously instead of by whole steps;
 * a mouse wheel notch is capped so one notch cannot jump across the whole range.
 */
export function wheelZoom(zoom: number, deltaY: number): number {
  const delta = Math.max(-50, Math.min(50, deltaY));
  return clampZoom(zoom * Math.exp(-delta * 0.01));
}

/**
 * The zoom a key asks for while the lightbox is up, or null for a key it does not use:
 * + and = zoom in, - and _ zoom out, 0 returns to the fit.
 */
export function keyZoom(key: string, zoom: number): number | null {
  switch (key) {
    case "+":
    case "=":
      return stepZoom(zoom, 1);
    case "-":
    case "_":
      return stepZoom(zoom, -1);
    case "0":
      return LIGHTBOX_MIN_ZOOM;
    default:
      return null;
  }
}

/** Double click: a fitted picture zooms in, a zoomed one returns to the fit. */
export function toggleZoom(zoom: number): number {
  return zoom > LIGHTBOX_MIN_ZOOM ? LIGHTBOX_MIN_ZOOM : LIGHTBOX_DOUBLE_CLICK_ZOOM;
}

export function zoomPercent(zoom: number): string {
  return `${Math.round(zoom * 100)}%`;
}

/**
 * The painted size of the picture at a zoom, or null while either size is unknown (the
 * picture has not loaded, or nothing laid the stage out). The fit is the largest size the
 * stage holds without upscaling past the picture's own pixels.
 */
export function zoomedSize(
  natural: LightboxSize,
  stage: LightboxSize,
  zoom: number,
): LightboxSize | null {
  if (!(natural.width > 0 && natural.height > 0 && stage.width > 0 && stage.height > 0)) return null;
  const fit = Math.min(1, stage.width / natural.width, stage.height / natural.height);
  return {
    width: Math.round(natural.width * fit * zoom),
    height: Math.round(natural.height * fit * zoom),
  };
}
