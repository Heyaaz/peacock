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

/** The panels that keep a width of their own: widening the browser leaves the inspector alone. */
export type SidePanelKind = "browser" | "inspector";

/** The narrowest the conversation is left, so its text stays readable. */
export const MIN_MAIN_WIDTH = 400;
/** The narrowest a panel can be dragged: the browser's address bar and the inspector's rows still fit. */
export const MIN_PANEL_WIDTH = 320;
/** The grip between the two, which takes room of its own so it never covers a scrollbar or the page. */
export const HANDLE_WIDTH = 4;
/** One arrow key's worth. */
export const KEY_STEP = 16;

/** Where each panel opens, and where a double-click puts it back. */
export const DEFAULT_PANEL_WIDTH: Readonly<Record<SidePanelKind, number>> = {
  browser: 440,
  inspector: MIN_PANEL_WIDTH,
};

/**
 * Whether the conversation and a panel fit side by side in this much room. Short of that the panel
 * is laid over the conversation and has no grip. `undefined` is a room not measured yet: it fits.
 */
export function panelFitsBeside(room: number | undefined): boolean {
  return room === undefined || room >= MIN_MAIN_WIDTH + HANDLE_WIDTH + MIN_PANEL_WIDTH;
}

/** The widest a panel can be and still leave the conversation its minimum. */
export function maxPanelWidth(room: number | undefined): number {
  if (room === undefined) return Number.POSITIVE_INFINITY;
  return Math.max(MIN_PANEL_WIDTH, room - MIN_MAIN_WIDTH - HANDLE_WIDTH);
}

/** A width held between the panel's floor and what the room leaves it. */
export function clampPanelWidth(width: number, room: number | undefined): number {
  const wanted = Number.isFinite(width) ? width : MIN_PANEL_WIDTH;
  return Math.round(Math.min(maxPanelWidth(room), Math.max(MIN_PANEL_WIDTH, wanted)));
}

/**
 * The width a panel is drawn at: the one the person chose, else its own default, held to the room.
 * A stored width is never rewritten for a window that is narrower now, so widening the window
 * brings the chosen width back.
 */
export function resolvePanelWidth(
  stored: number | undefined,
  kind: SidePanelKind,
  room: number | undefined,
): number {
  return clampPanelWidth(stored ?? DEFAULT_PANEL_WIDTH[kind], room);
}

/**
 * How a panel is laid out in this much room. Beside the conversation it is the width the person
 * chose, held to what the room leaves it. Short of room it is over the conversation, as wide as
 * it would be beside but never wider than the room itself.
 */
export function panelLayout(
  stored: number | undefined,
  kind: SidePanelKind,
  room: number | undefined,
): { overlay: boolean; width: number } {
  if (panelFitsBeside(room)) return { overlay: false, width: resolvePanelWidth(stored, kind, room) };
  return { overlay: true, width: Math.max(0, Math.min(stored ?? DEFAULT_PANEL_WIDTH[kind], room ?? 0)) };
}

/**
 * The panel's width while its grip is dragged. The panel's right edge is the container's, so the
 * grip moving left by some pixels makes the panel that much wider. `scale` is the zoom the
 * shell is drawn at: pointer positions are in screen pixels, widths in CSS pixels.
 */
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

/**
 * The width a key on the grip asks for, or `undefined` for a key it does not handle. The keys follow
 * the grip as it is seen: Left and Home move it left, which widens the panel; Right and End move
 * it right, which narrows it. Home and End go all the way.
 */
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

/** A stored width, or `undefined` for anything that is not one (missing, junk, under the floor). */
export function parseStoredWidth(raw: string | null | undefined): number | undefined {
  if (raw === null || raw === undefined || raw.trim() === "") return undefined;
  const width = Number(raw);
  return Number.isFinite(width) && width >= MIN_PANEL_WIDTH ? Math.round(width) : undefined;
}

const storageKey = (kind: SidePanelKind): string => `peacock.panelWidth.${kind}`;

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
    // storage refused: the width holds until the app is closed
  }
}

export function clearStoredPanelWidth(kind: SidePanelKind): void {
  try {
    window.localStorage.removeItem(storageKey(kind));
  } catch {
    // storage refused: nothing was kept
  }
}
