import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { t } from "../i18n";
import {
  MIN_PANEL_WIDTH,
  clearStoredPanelWidth,
  maxPanelWidth,
  panelLayout,
  readStoredPanelWidth,
  widthForKey,
  widthFromPointer,
  writeStoredPanelWidth,
  type SidePanelKind,
} from "./panel-width";

/**
 * A panel beside the conversation (the in-app browser, the inspector) with a grip on its left
 * edge: drag it, or Tab to it and use the arrows, Home and End. A double-click puts the panel back
 * at its own default width. The width is kept for each kind of panel, across restarts.
 *
 * Where the conversation and the panel do not both fit (see `panelFitsBeside`) the panel is laid
 * over the conversation instead and has no grip; `onOverlayChange` tells the caller, which is
 * how a card waiting on the person can take the panel's place (use-cards-first.ts).
 *
 * The room is the width of this element's parent, the row the conversation and the panel share.
 * The panel's children are never remounted when it moves between beside and over, so a page in
 * the browser keeps its place.
 *
 * Adapted from OpenBot's DetailPanel (MIT, CopilotKit/openbot,
 * app/src/components/layout/detail-panel.tsx), on plain pointer events instead of
 * react-resizable-panels.
 */
export function ResizableSidePanel({
  kind,
  onOverlayChange,
  children,
}: {
  /** Which panel this is. A mounted panel keeps its kind. */
  kind: SidePanelKind;
  /** Told whether the panel is over the conversation, and `false` when it goes away. */
  onOverlayChange?: (overlay: boolean) => void;
  children: ReactNode;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<number | undefined>(undefined);
  const [stored, setStored] = useState<number | undefined>(() => readStoredPanelWidth(kind));
  // the width while the grip is held; the stored width takes over when it is let go
  const [dragWidth, setDragWidth] = useState<number | undefined>(undefined);
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    scale: number;
    latestX: number;
    frame: number | undefined;
  } | null>(null);

  // The room is what the row has, whether or not the panel is in it.
  useLayoutEffect(() => {
    const row = slotRef.current?.parentElement;
    if (!row) return;
    // a row that is not laid out (hidden, or no layout engine) is no room to judge by
    const measure = (width: number): void => setRoom(width > 0 ? width : undefined);
    measure(row.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) measure(entry.contentRect.width);
    });
    observer.observe(row);
    return () => observer.disconnect();
  }, []);

  const layout = panelLayout(stored, kind, room);
  const { overlay } = layout;
  const width = dragWidth ?? layout.width;
  const widest = maxPanelWidth(room);

  const reportOverlay = useRef(onOverlayChange);
  // declared before the effects that call it, so it is current when they run
  useEffect(() => {
    reportOverlay.current = onOverlayChange;
  });
  useEffect(() => {
    reportOverlay.current?.(overlay);
  }, [overlay]);
  useEffect(() => () => reportOverlay.current?.(false), []);

  // a drag that is let go of without keeping its width: the pointer was cancelled, or the grip went away
  const cancelDrag = useCallback((): void => {
    const held = drag.current;
    if (!held) return;
    drag.current = null;
    if (held.frame !== undefined) cancelAnimationFrame(held.frame);
    setDragWidth(undefined);
  }, []);
  // a grip that goes away mid-drag (the window got narrow) lets go of it
  useEffect(() => {
    if (overlay) cancelDrag();
  }, [overlay, cancelDrag]);
  useEffect(() => cancelDrag, [cancelDrag]);

  function finishDrag(pointerX: number): void {
    const held = drag.current;
    if (!held) return;
    cancelDrag();
    // a click that did not move keeps the width as it was, not as the room had held it
    if (pointerX === held.startX) return;
    const final = widthFromPointer({
      startWidth: held.startWidth,
      startX: held.startX,
      pointerX,
      scale: held.scale,
      room,
    });
    setStored(final);
    writeStoredPanelWidth(kind, final);
  }

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || drag.current) return;
    const rect = slotRef.current?.getBoundingClientRect();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // not capturable (a synthetic event): the drag follows the pointer without it
    }
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: width,
      // screen pixels per CSS pixel: the shell is zoomed
      scale: rect && rect.width > 0 && width > 0 ? rect.width / width : 1,
      latestX: event.clientX,
      frame: undefined,
    };
  };

  // Moves are folded into one width change a frame: each one lays out the conversation, and
  // the browser's native view follows every layout with a message to the main process.
  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const held = drag.current;
    if (!held || held.pointerId !== event.pointerId) return;
    held.latestX = event.clientX;
    if (held.frame !== undefined) return;
    held.frame = requestAnimationFrame(() => {
      held.frame = undefined;
      setDragWidth(
        widthFromPointer({
          startWidth: held.startWidth,
          startX: held.startX,
          pointerX: held.latestX,
          scale: held.scale,
          room,
        }),
      );
    });
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId === event.pointerId) finishDrag(event.clientX);
  };

  const onPointerCancel = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId === event.pointerId) cancelDrag();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const next = widthForKey(event.key, width, room);
    if (next === undefined) return;
    event.preventDefault();
    setStored(next);
    writeStoredPanelWidth(kind, next);
  };

  const resetWidth = useCallback((): void => {
    setStored(undefined);
    clearStoredPanelWidth(kind);
  }, [kind]);

  return (
    <>
      {!overlay && (
        <div
          className="side-panel-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label={t("패널 폭 조절")}
          aria-valuenow={width}
          aria-valuemin={MIN_PANEL_WIDTH}
          aria-valuemax={Number.isFinite(widest) ? widest : undefined}
          title={t("드래그해서 패널 폭을 조절합니다. 더블클릭하면 기본 폭으로 돌아갑니다.")}
          tabIndex={0}
          data-dragging={dragWidth === undefined ? undefined : ""}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onLostPointerCapture={onPointerCancel}
          onKeyDown={onKeyDown}
          onDoubleClick={resetWidth}
        />
      )}
      <div
        ref={slotRef}
        className={`side-panel-slot${overlay ? " side-panel-slot--overlay" : ""}`}
        data-panel={kind}
        style={{ width }}
      >
        {children}
      </div>
    </>
  );
}
