import { useCallback, useEffect, useRef } from "react";
import { focusComposerInput } from "./composer-focus";

/** How the sidebar was asked to open or close, and where the focus was when it was asked. */
export interface SidebarToggleOrigin {
  by: "button" | "key";
  focusIn: "sidebar" | "reveal" | "elsewhere";
}

export type SidebarFocusTarget = "composer" | "reveal" | "collapse" | "none";

/**
 * Where the focus goes once the sidebar has opened or closed. Closing hides the sidebar and opening
 * takes away the button that was on screen (`.sidebar-reveal` is drawn only while it is closed), so
 * a focus left where it was falls to the page and the next Tab starts over from the top.
 *
 * - The buttons hand it to each other: the one that closes the sidebar to the one that opens it, and
 *   back, so Enter or Space can undo what was just done.
 * - The key leaves the focus where the person was working, except where it would be lost: from the
 *   sidebar it goes to the composer (what the person was about to type into), and from the button
 *   that opens the sidebar to the one that closes it.
 */
export function sidebarFocusAfterToggle(input: SidebarToggleOrigin & { open: boolean }): SidebarFocusTarget {
  if (input.by === "button") return input.open ? "collapse" : "reveal";
  if (input.open) return input.focusIn === "reveal" ? "collapse" : "none";
  return input.focusIn === "sidebar" ? "composer" : "none";
}

/** Where the focus is, as far as the sidebar's rule needs to know. */
export function sidebarToggleOrigin(root: Document, by: SidebarToggleOrigin["by"]): SidebarToggleOrigin {
  const active = root.activeElement;
  if (active?.closest(".sidebar")) return { by, focusIn: "sidebar" };
  if (active?.closest(".sidebar-reveal")) return { by, focusIn: "reveal" };
  return { by, focusIn: "elsewhere" };
}

/**
 * Puts the focus on `target`, and reports whether it landed. With no composer to take it (another
 * view is up, or the chat sits behind the terminal) it goes to the button that opens the sidebar
 * again, which is where the person's hands were.
 */
export function moveSidebarFocus(root: Document, target: SidebarFocusTarget): boolean {
  if (target === "none") return false;
  if (target === "composer") {
    if (focusComposerInput(root) && root.activeElement?.closest(".composer")) return true;
    return moveSidebarFocus(root, "reveal");
  }
  const button = root.querySelector<HTMLElement>(
    target === "reveal" ? ".sidebar-reveal button" : ".sidebar-titlebar .sidebar-collapse",
  );
  if (!button) return false;
  button.focus();
  return root.activeElement === button;
}

/**
 * The two ways to open or close the sidebar, which hand the focus on once it has changed: the
 * buttons (their click eases the sidebar) and the key (which lands at once). `toggle` is
 * `useSidebarLayout`'s; the focus is read when the person asks, and moved after the sidebar has
 * been drawn the other way, where the button it goes to exists.
 */
export function useSidebarToggles(
  open: boolean,
  toggle: (options?: { instant?: boolean }) => void,
): { toggleByClick: () => void; toggleByKey: (options?: { instant?: boolean }) => void } {
  const asked = useRef<SidebarToggleOrigin | null>(null);

  useEffect(() => {
    const origin = asked.current;
    asked.current = null;
    if (origin) moveSidebarFocus(document, sidebarFocusAfterToggle({ ...origin, open }));
  }, [open]);

  // A click's event must not reach `toggle`, whose argument is the key's `instant`.
  const toggleByClick = useCallback((): void => {
    asked.current = sidebarToggleOrigin(document, "button");
    toggle();
  }, [toggle]);
  const toggleByKey = useCallback(
    (options?: { instant?: boolean }): void => {
      asked.current = sidebarToggleOrigin(document, "key");
      toggle(options);
    },
    [toggle],
  );
  return { toggleByClick, toggleByKey };
}
