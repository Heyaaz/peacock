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

export const SIDEBAR_DEFAULT_WIDTH = 292;
export const SIDEBAR_MIN_WIDTH = 180;
export const SIDEBAR_MAX_WIDTH = 480;
export const SIDEBAR_MAX_SHARE = 0.4;
export const SIDEBAR_KEY_STEP = 16;

export const SIDEBAR_OPEN_KEY = "peacock.sidebarOpen";
export const SIDEBAR_WIDTH_KEY = "peacock.sidebarWidth";

export function parseStoredSidebarOpen(value: string | null | undefined): boolean {
  return value !== "collapsed";
}

export function parseStoredSidebarWidth(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined || value.trim() === "") return undefined;
  const width = Number(value);
  return Number.isFinite(width) && width >= SIDEBAR_MIN_WIDTH && width <= SIDEBAR_MAX_WIDTH
    ? Math.round(width)
    : undefined;
}

export function sidebarCeiling(shellWidth: number | undefined): number {
  if (shellWidth === undefined || !Number.isFinite(shellWidth) || shellWidth <= 0) return SIDEBAR_MAX_WIDTH;
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, Math.floor(shellWidth * SIDEBAR_MAX_SHARE)));
}

export function clampSidebarWidth(width: number, shellWidth?: number): number {
  const wanted = Number.isFinite(width) ? width : SIDEBAR_DEFAULT_WIDTH;
  return Math.round(Math.min(sidebarCeiling(shellWidth), Math.max(SIDEBAR_MIN_WIDTH, wanted)));
}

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
  }
}

export function clearStoredSidebarWidth(): void {
  try {
    window.localStorage.removeItem(SIDEBAR_WIDTH_KEY);
  } catch {
  }
}

export function sidebarToggleLabel(open: boolean): string {
  return `${open ? t("사이드바 접기") : t("사이드바 펼치기")} (${formatShortcut(shortcut("toggleSidebar"))})`;
}

export function sidebarShellClasses(state: { open: boolean; still: boolean }): string {
  return `${state.open ? "" : " is-sidebar-collapsed"}${state.still ? " is-sidebar-still" : ""}`;
}

export function sidebarShellStyle(width: number | undefined): CSSProperties | undefined {
  return width === undefined ? undefined : ({ "--sidebar-width": `${width}px` } as CSSProperties);
}
