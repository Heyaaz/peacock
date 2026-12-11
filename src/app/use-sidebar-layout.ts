import { useCallback, useEffect, useState } from "react";
import {
  clearStoredSidebarWidth,
  readStoredSidebarOpen,
  readStoredSidebarWidth,
  writeStoredSidebarOpen,
  writeStoredSidebarWidth,
} from "./sidebar-layout";

export interface SidebarLayout {
  open: boolean;
  /** The width the person chose, or `undefined` until they do (the stylesheet's default applies). */
  width: number | undefined;
  /** The shell is drawn without its easing: a change from the keyboard or from the edge lands at once. */
  still: boolean;
  /** Opens or closes the sidebar. `instant` is for the keyboard: a shortcut pressed many times a day must not animate. */
  toggle(options?: { instant?: boolean }): void;
  /** The width while the edge is dragged. Not kept: `commitWidth` keeps it. */
  changeWidth(width: number): void;
  commitWidth(width: number): void;
  /** Back to the default width, forgetting the chosen one. */
  resetWidth(): void;
  setResizing(resizing: boolean): void;
}

/**
 * Whether the sidebar is open and how wide it is, both kept across restarts.
 *
 * Adapted from OpenBot's SidebarShell (MIT, CopilotKit/openbot,
 * app/src/components/layout/sidebar-shell.tsx): the state is read before the first paint, so a
 * window left collapsed never flashes open, and the width follows the pointer instead of easing
 * after it while the edge is dragged.
 */
export function useSidebarLayout(): SidebarLayout {
  const [open, setOpen] = useState(readStoredSidebarOpen);
  const [width, setWidth] = useState<number | undefined>(readStoredSidebarWidth);
  const [resizing, setResizing] = useState(false);
  // True for the frames a keyboard change is drawn in, then gone: a click on the button still eases.
  const [instant, setInstant] = useState(false);

  useEffect(() => {
    if (!instant || typeof requestAnimationFrame === "undefined") return;
    let second = 0;
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => setInstant(false));
    });
    return () => {
      cancelAnimationFrame(first);
      cancelAnimationFrame(second);
    };
  }, [instant]);

  useEffect(() => {
    writeStoredSidebarOpen(open);
  }, [open]);

  const toggle = useCallback((options?: { instant?: boolean }): void => {
    if (options?.instant) setInstant(true);
    setOpen((current) => !current);
  }, []);
  const changeWidth = useCallback((next: number): void => setWidth(next), []);
  const commitWidth = useCallback((next: number): void => {
    setWidth(next);
    writeStoredSidebarWidth(next);
  }, []);
  const resetWidth = useCallback((): void => {
    setWidth(undefined);
    clearStoredSidebarWidth();
  }, []);

  return { open, width, still: instant || resizing, toggle, changeWidth, commitWidth, resetWidth, setResizing };
}
