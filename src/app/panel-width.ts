/**
 * The width of a panel beside the conversation (the in-app browser, the inspector), as plain
 * numbers: what a drag, a key, a stored value and a window's room each make of it.
 *
 * Adapted from OpenBot's detail panel (MIT, CopilotKit/openbot,
 * app/src/components/layout/detail-panel.tsx), minus its react-resizable-panels dependency.
 *
 * All widths are CSS pixels of the box they size. The shell is zoomed (`.app-shell`), so a pointer
 * position is not one: `widthFromPointer` divides the movement by the zoom.
 */

export type SidePanelKind = "browser" | "inspector" | "launcher" | "files";

export const MIN_MAIN_WIDTH = 400;
export const MIN_PANEL_WIDTH = 320;
export const HANDLE_WIDTH = 4;
export const KEY_STEP = 16;

export const DEFAULT_PANEL_WIDTH: Readonly<Record<SidePanelKind, number>> = {
  browser: 440,
  inspector: MIN_PANEL_WIDTH,
  launcher: 360,
  files: 440,
};

export function panelFitsBeside(room: number | undefined): boolean {
  return room === undefined || room >= MIN_MAIN_WIDTH + HANDLE_WIDTH + MIN_PANEL_WIDTH;
}

export function maxPanelWidth(room: number | undefined): number {
  if (room === undefined) return Number.POSITIVE_INFINITY;
  return Math.max(MIN_PANEL_WIDTH, room - MIN_MAIN_WIDTH - HANDLE_WIDTH);
}

export function clampPanelWidth(width: number, room: number | undefined): number {
  const wanted = Number.isFinite(width) ? width : MIN_PANEL_WIDTH;
  return Math.round(Math.min(maxPanelWidth(room), Math.max(MIN_PANEL_WIDTH, wanted)));
}

export function resolvePanelWidth(
  stored: number | undefined,
  kind: SidePanelKind,
  room: number | undefined,
): number {
  return clampPanelWidth(stored ?? DEFAULT_PANEL_WIDTH[kind], room);
}

export function panelLayout(
  stored: number | undefined,
  kind: SidePanelKind,
  room: number | undefined,
  rowWidth: number | undefined = room,
): { overlay: boolean; width: number } {
  if (panelFitsBeside(room)) return { overlay: false, width: resolvePanelWidth(stored, kind, room) };
  return { overlay: true, width: Math.max(0, Math.min(stored ?? DEFAULT_PANEL_WIDTH[kind], rowWidth ?? 0)) };
}

export interface SiblingBox {
  width: number;
  resizable: boolean;
  before: boolean;
}

export function siblingsWidth(siblings: readonly SiblingBox[]): number {
  return siblings.reduce((total, sibling) => {
    if (!sibling.resizable) return total + sibling.width;
    return sibling.before ? total + sibling.width + HANDLE_WIDTH : total;
  }, 0);
}

export function roomBesideSiblings(rowWidth: number | undefined, siblings: readonly SiblingBox[]): number | undefined {
  return rowWidth === undefined ? undefined : rowWidth - siblingsWidth(siblings);
}

export function widthFromPointer(input: {
  startWidth: number;
  startX: number;
  pointerX: number;
  scale: number;
  room: number | undefined;
}): number {
  const scale = input.scale > 0 && Number.isFinite(input.scale) ? input.scale : 1;
  return clampPanelWidth(input.startWidth + (input.startX - input.pointerX) / scale, input.room);
}

export function widthForKey(key: string, width: number, room: number | undefined): number | undefined {
  switch (key) {
    case "ArrowLeft":
      return clampPanelWidth(width + KEY_STEP, room);
    case "ArrowRight":
      return clampPanelWidth(width - KEY_STEP, room);
    case "Home": {
      const widest = maxPanelWidth(room);
      return Number.isFinite(widest) ? widest : width;
    }
    case "End":
      return MIN_PANEL_WIDTH;
    default:
      return undefined;
  }
}

export function parseStoredWidth(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw.trim() === "") return undefined;
  const width = Number(raw);
  return Number.isFinite(width) && width >= MIN_PANEL_WIDTH ? Math.round(width) : undefined;
}

const storageKey = (kind: SidePanelKind): string => `themis.panelWidth.${kind}`;

export function readStoredPanelWidth(kind: SidePanelKind): number | undefined {
  try {
    return parseStoredWidth(window.localStorage.getItem(storageKey(kind)));
  } catch {
    return undefined;
  }
}

export function writeStoredPanelWidth(kind: SidePanelKind, width: number): void {
  try {
    window.localStorage.setItem(storageKey(kind), String(Math.round(width)));
  } catch {
  }
}

export function clearStoredPanelWidth(kind: SidePanelKind): void {
  try {
    window.localStorage.removeItem(storageKey(kind));
  } catch {
  }
}
