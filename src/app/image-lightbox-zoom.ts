export const LIGHTBOX_MIN_ZOOM = 1;
export const LIGHTBOX_MAX_ZOOM = 8;
export const LIGHTBOX_ZOOM_STEP = 1.25;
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

export function stepZoom(zoom: number, direction: 1 | -1): number {
  return clampZoom(direction === 1 ? zoom * LIGHTBOX_ZOOM_STEP : zoom / LIGHTBOX_ZOOM_STEP);
}

export function wheelZoom(zoom: number, deltaY: number): number {
  const delta = Math.max(-50, Math.min(50, deltaY));
  return clampZoom(zoom * Math.exp(-delta * 0.01));
}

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

export function toggleZoom(zoom: number): number {
  return zoom > LIGHTBOX_MIN_ZOOM ? LIGHTBOX_MIN_ZOOM : LIGHTBOX_DOUBLE_CLICK_ZOOM;
}

export function zoomPercent(zoom: number): string {
  return `${Math.round(zoom * 100)}%`;
}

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
