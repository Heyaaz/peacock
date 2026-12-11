import type { CSSProperties } from "react";
import { formatShortcut, shortcut } from "../../shared/shortcuts";
import { t } from "../i18n";

/**
 * The sidebar's width and whether it is open, as plain numbers and strings: what a drag, a key, a
 * stored value and the window's room each make of them.
 *
 * Adapted from OpenBot's sidebar (MIT, CopilotKit/openbot, app/src/lib/sidebar.ts and
 * app/src/components/ui/sidebar.tsx), minus the strip beside the panel that Peacock does not have.
 *
 * All widths are CSS pixels of the shell, which is zoomed (`.app-shell`): a pointer position is
 * not one, so `sidebarWidthFromPointer` divides the movement by the zoom.
 */

/** Where the sidebar opens, and where a double-click on its edge puts it back. */
export const SIDEBAR_DEFAULT_WIDTH = 292;
/**
 * The narrowest the sidebar can be dragged: its search row, the buttons beside it and the first
 * words of a session title still fit. Low on purpose; how narrow it goes is the person's call, and
 * hiding it altogether is one key (`toggleSidebar`).
 */
export const SIDEBAR_MIN_WIDTH = 180;
/** Past this the list stops being a column beside the work and becomes the work. */
export const SIDEBAR_MAX_WIDTH = 480;
/**
 * The most of the window the sidebar takes, whatever width was dragged or remembered, so a window
 * made smaller never leaves the conversation a sliver. The stylesheet applies the same share
 * (`.app-shell`'s `--sidebar-column`), which is why a remembered width comes back whole once the
 * window is wide enough again.
 */
export const SIDEBAR_MAX_SHARE = 0.4;
/** One arrow key's worth. */
export const SIDEBAR_KEY_STEP = 16;

export const SIDEBAR_OPEN_KEY = "peacock.sidebarOpen";
export const SIDEBAR_WIDTH_KEY = "peacock.sidebarWidth";

/**
 * Only the exact stored `collapsed` starts the sidebar closed. Everything else opens it: a key
 * never written, a value some other build left behind. The cost of the two mistakes is not
 * symmetric: opening a sidebar somebody wanted shut costs one key press, while shutting one on a
 * guess hides every session behind a shortcut they may not know yet.
 */
export function parseStoredSidebarOpen(value: string | null | undefined): boolean {
  return value !== "collapsed";
}

/** A stored width, or `undefined` for anything that is not one within bounds (missing, junk). */
export function parseStoredSidebarWidth(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || value.trim() === "") return undefined;
  const width = Number(value);
  return Number.isFinite(width) && width >= SIDEBAR_MIN_WIDTH && width <= SIDEBAR_MAX_WIDTH
    ? Math.round(width)
    : undefined;
}

/**
 * The widest the sidebar may be in a shell `shellWidth` wide: `SIDEBAR_MAX_WIDTH`, or
 * `SIDEBAR_MAX_SHARE` of the shell where that is less, and never under the floor, which wins in a
 * window too narrow for both. `undefined` is a shell not measured yet.
 */
export function sidebarCeiling(shellWidth: number | undefined): number {
  if (shellWidth === undefined || !Number.isFinite(shellWidth) || shellWidth <= 0) return SIDEBAR_MAX_WIDTH;
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.floor(shellWidth * SIDEBAR_MAX_SHARE)));
}

/** A width held between the floor and what the shell leaves it. */
export function clampSidebarWidth(width: number, shellWidth?: number): number {
  const wanted = Number.isFinite(width) ? width : SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(sidebarCeiling(shellWidth), Math.max(SIDEBAR_MIN_WIDTH, wanted)));
}

/**
 * The width while the sidebar's edge is dragged. The sidebar starts at the shell's left edge, so the
 * edge moving right by some pixels makes it that much wider. `scale` is the zoom the shell is drawn
 * at: pointer positions are in screen pixels, widths in CSS pixels.
 */
export function sidebarWidthFromPointer(input: {
  startWidth: number;
  startX: number;
  pointerX: number;
  scale: number;
  shellWidth: number | undefined;
}): number {
  const scale = input.scale > 0 && Number.isFinite(input.scale) ? input.scale : 1;
  return clampSidebarWidth(input.startWidth + (input.pointerX - input.startX) / scale, input.shellWidth);
}

/**
 * The width a key on the edge asks for, or `undefined` for a key it does not handle. The keys follow
 * the edge as it is seen: Right and End move it right, which widens the sidebar; Left and Home move
 * it left, which narrows it. Home and End go all the way.
 */
export function sidebarWidthForKey(key: string, width: number, shellWidth: number | undefined): number | undefined {
  switch (key) {
    case "ArrowRight":
      return clampSidebarWidth(width + SIDEBAR_KEY_STEP, shellWidth);
    case "ArrowLeft":
      return clampSidebarWidth(width - SIDEBAR_KEY_STEP, shellWidth);
    case "Home":
      return SIDEBAR_MIN_WIDTH;
    case "End":
      return sidebarCeiling(shellWidth);
    default:
      return undefined;
  }
}

export function readStoredSidebarOpen(): boolean {
  try {
    return parseStoredSidebarOpen(window.localStorage.getItem(SIDEBAR_OPEN_KEY));
  } catch {
    return true;
  }
}

export function writeStoredSidebarOpen(open: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_OPEN_KEY, open ? "expanded" : "collapsed");
  } catch {
    // storage refused: the state holds until the app is closed
  }
}

export function readStoredSidebarWidth(): number | undefined {
  try {
    return parseStoredSidebarWidth(window.localStorage.getItem(SIDEBAR_WIDTH_KEY));
  } catch {
    return undefined;
  }
}

export function writeStoredSidebarWidth(width: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_KEY, String(Math.round(width)));
  } catch {
    // storage refused: the width holds until the app is closed
  }
}

export function clearStoredSidebarWidth(): void {
  try {
    window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
  } catch {
    // storage refused: nothing was kept
  }
}

/** What the sidebar's toggle buttons say they do, with the key that does the same. */
export function sidebarToggleLabel(open: boolean): string {
  return `${open ? t("사이드바 접기") : t("사이드바 펼치기")} (${formatShortcut(shortcut("toggleSidebar"))})`;
}

/**
 * The classes `.app-shell` wears for the sidebar's state, each with the space that separates it
 * from the classes before it. `is-sidebar-still` is the shell without its easing: a toggle from the
 * keyboard, a drag of the edge and a key on it all land at once, and only a click eases.
 */
export function sidebarShellClasses(state: { open: boolean; still: boolean }): string {
  return `${state.open ? "" : " is-sidebar-collapsed"}${state.still ? " is-sidebar-still" : ""}`;
}

/**
 * The shell's own width for the sidebar, once the person has chosen one. Until then the stylesheet's
 * default applies (292px, 250px in a narrow window), and the 40% share and the floor are the
 * stylesheet's too, so this is the remembered width and nothing held to the window.
 */
export function sidebarShellStyle(width: number | undefined): CSSProperties | undefined {
  return width === undefined ? undefined : ({ "--sidebar-width": `${width}px` } as CSSProperties);
}
