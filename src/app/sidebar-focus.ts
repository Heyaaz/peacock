import { useCallback, useEffect, useRef } from "react";
import { focusComposerInput } from "./composer-focus";

export interface SidebarToggleOrigin {
  by: "button" | "key";
  focusIn: "sidebar" | "reveal" | "elsewhere";
}

export type SidebarFocusTarget = "composer" | "reveal" | "collapse" | "none";

export function sidebarFocusAfterToggle(input: SidebarToggleOrigin & { open: boolean }): SidebarFocusTarget {
  if (input.by === "button") return input.open ? "collapse" : "reveal";
  if (input.open) return input.focusIn === "reveal" ? "collapse" : "none";
  return input.focusIn === "sidebar" ? "composer" : "none";
}

export function sidebarToggleOrigin(root: Document, by: SidebarToggleOrigin["by"]): SidebarToggleOrigin {
  const active = root.activeElement;
  if (active?.closest(".sidebar")) return { by, focusIn: "sidebar" };
  if (active?.closest(".sidebar-reveal")) return { by, focusIn: "reveal" };
  return { by, focusIn: "elsewhere" };
}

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
