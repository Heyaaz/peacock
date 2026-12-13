import { PanelLeftOpen, Search } from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useSyncExternalStore,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { t } from "../i18n";
import {
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  sidebarToggleLabel,
  sidebarWidthForKey,
  sidebarWidthFromPointer,
} from "./sidebar-layout";

/** The root attribute the compact workspace layout turns on (see compact-sidebar.css). */
export const COMPACT_LAYOUT_ATTRIBUTE = "data-layout";
/** The compact rail is a desktop layout: a phone keeps the full-width rail and its drawer. */
export const COMPACT_LAYOUT_QUERY = "(min-width: 721px)";

function subscribeCompactLayout(onChange: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  const observer =
    typeof MutationObserver === "undefined"
      ? null
      : new MutationObserver(onChange);
  observer?.observe(document.documentElement, {
    attributes: true,
    attributeFilter: [COMPACT_LAYOUT_ATTRIBUTE],
  });
  const media =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(COMPACT_LAYOUT_QUERY)
      : null;
  media?.addEventListener("change", onChange);
  return () => {
    observer?.disconnect();
    media?.removeEventListener("change", onChange);
  };
}

/**
 * Whether the opt-in compact rail is drawn: `<html data-layout="compact">`, on a window
 * wide enough to be a desktop. The shell sets the attribute; this reads it without a prop
 * so every rail keeps one code path, and follows it live when the preference changes.
 */
function compactSidebarLayout(): boolean {
  if (typeof document === "undefined") return false;
  if (document.documentElement.getAttribute(COMPACT_LAYOUT_ATTRIBUTE) !== "compact")
    return false;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function")
    return true;
  return window.matchMedia(COMPACT_LAYOUT_QUERY).matches;
}

export function useCompactSidebarLayout(): boolean {
  return useSyncExternalStore(
    subscribeCompactLayout,
    compactSidebarLayout,
    () => false,
  );
}

/**
 * The session search field, drawn once wherever the rail has room for it: the actions row
 * of the standard rail, or the footer of the compact one. Both places keep the same
 * label, placeholder and ⌘K hint, so the key and the screen reader find one field.
 */
export function SessionSearchField({
  query,
  onChange,
  onOpen,
}: {
  query: string;
  onChange: (query: string) => void;
  onOpen: () => void;
}) {
  return (
    <label className="search-field">
      <Search size={15} />
      <input
        aria-label={t("세션 검색")}
        placeholder={t("검색")}
        value={query}
        onFocus={onOpen}
        onChange={(event) => onChange(event.target.value)}
      />
      <kbd>⌘K</kbd>
    </label>
  );
}

/**
 * The way back to a collapsed sidebar, drawn where the sidebar's own toolbar was: beside the macOS
 * window buttons, which the headers beside it leave room for (`.is-sidebar-collapsed` in App.css). A
 * click here eases the sidebar open; the key does not.
 *
 * Shown only while the sidebar is collapsed: with it open, its own button takes it away again.
 */
export function SidebarReveal({ onToggle }: { onToggle: () => void }) {
  const label = sidebarToggleLabel(false);
  return (
    <div className="sidebar-reveal">
      <button type="button" className="icon-button" title={label} aria-label={label} onClick={onToggle}>
        <PanelLeftOpen size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

/**
 * A grip on the sidebar's right edge: drag it, or Tab to it and use the arrows, Home and End. A
 * double-click puts the sidebar back at its default width. The width is held between
 * `SIDEBAR_MIN_WIDTH` and `SIDEBAR_MAX_WIDTH`, and to 40% of the window.
 *
 * Adapted from OpenBot's SidebarRail (MIT, CopilotKit/openbot, app/src/components/ui/sidebar.tsx),
 * on plain pointer events. Unlike that rail a click on it does nothing: hiding the sidebar is the
 * toolbar button's and the key's job, and a stray click on a 6px edge must not take the whole list
 * away.
 *
 * It sits in the shell beside the sidebar (see `.sidebar-grip`), so it reads the shell and the
 * sidebar it is drawn next to from the document rather than being handed them.
 */
export function SidebarGrip({
  width,
  onWidthChange,
  onWidthCommit,
  onWidthReset,
  onResizingChange,
}: {
  /** The width the person chose; the default until they do. */
  width: number | undefined;
  onWidthChange: (width: number) => void;
  onWidthCommit: (width: number) => void;
  onWidthReset: () => void;
  onResizingChange: (resizing: boolean) => void;
}) {
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    scale: number;
    shellWidth: number | undefined;
    latestX: number;
    frame: number | undefined;
    moved: boolean;
  } | null>(null);

  const letGo = useCallback((): void => {
    const held = drag.current;
    if (!held) return;
    drag.current = null;
    if (held.frame !== undefined) cancelAnimationFrame(held.frame);
    onResizingChange(false);
  }, [onResizingChange]);
  // a grip that goes away mid-drag (the sidebar was folded away by its key) lets go of it
  useEffect(() => letGo, [letGo]);

  const current = width ?? SIDEBAR_DEFAULT_WIDTH;

  const widthAt = (held: NonNullable<typeof drag.current>, pointerX: number): number =>
    sidebarWidthFromPointer({
      startWidth: held.startWidth,
      startX: held.startX,
      pointerX,
      scale: held.scale,
      shellWidth: held.shellWidth,
    });

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || drag.current) return;
    const shell = event.currentTarget.parentElement;
    const sidebar = shell?.querySelector<HTMLElement>(".sidebar");
    if (!shell || !sidebar) return;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // not capturable (a synthetic event): the drag follows the pointer without it
    }
    // Screen pixels per CSS pixel: the shell is zoomed. The sidebar's own computed width is in the
    // shell's pixels, its box on the screen is not, and the ratio is the zoom (as in resizable-split.tsx).
    const cssWidth = Number.parseFloat(getComputedStyle(sidebar).width);
    const box = sidebar.getBoundingClientRect();
    const measured = Number.isFinite(cssWidth) && cssWidth > 0 && box.width > 0;
    const scale = measured ? box.width / cssWidth : 1;
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: measured ? cssWidth : current,
      scale,
      shellWidth: shell.getBoundingClientRect().width > 0 ? shell.getBoundingClientRect().width / scale : undefined,
      latestX: event.clientX,
      frame: undefined,
      moved: false,
    };
    onResizingChange(true);
  };

  // Moves are folded into one width change a frame: each one lays the whole window out again.
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const held = drag.current;
    if (!held || held.pointerId !== event.pointerId) return;
    held.latestX = event.clientX;
    held.moved = true;
    if (held.frame !== undefined) return;
    held.frame = requestAnimationFrame(() => {
      held.frame = undefined;
      onWidthChange(widthAt(held, held.latestX));
    });
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    const held = drag.current;
    if (!held || held.pointerId !== event.pointerId) return;
    const moved = held.moved;
    const final = widthAt(held, event.clientX);
    letGo();
    // a click that did not move keeps the width as it was, not as the window had held it
    if (moved) onWidthCommit(final);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const shell = event.currentTarget.parentElement;
    const shellWidth = shell && shell.clientWidth > 0 ? shell.clientWidth : undefined;
    const next = sidebarWidthForKey(event.key, current, shellWidth);
    if (next === undefined) return;
    event.preventDefault();
    onWidthCommit(next);
  };

  return (
    <div
      className="sidebar-grip"
      role="separator"
      aria-orientation="vertical"
      aria-label={t("사이드바 폭 조절")}
      aria-valuenow={current}
      aria-valuemin={SIDEBAR_MIN_WIDTH}
      aria-valuemax={SIDEBAR_MAX_WIDTH}
      title={t("드래그해서 사이드바 폭을 조절합니다. 더블클릭하면 기본 폭으로 돌아갑니다.")}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={letGo}
      onLostPointerCapture={letGo}
      onKeyDown={onKeyDown}
      onDoubleClick={onWidthReset}
    />
  );
}
