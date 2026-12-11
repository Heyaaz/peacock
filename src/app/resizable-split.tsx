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
  siblingsWidth,
  widthForKey,
  widthFromPointer,
  writeStoredPanelWidth,
  type SiblingBox,
  type SidePanelKind,
} from "./panel-width";

const SLOT_CLASS = "side-panel-slot";
const HANDLE_CLASS = "side-panel-handle";

/**
 * What else is in the row besides the conversation: the other panels, measured as they are drawn.
 * The conversation (and any other element that grows to fill the row) is the room, not a
 * neighbour; an element laid over the row, hidden, or with no width takes none of it. A grip
 * belongs to its panel and is counted with it (see `siblingsWidth`).
 */
function measureSiblings(row: HTMLElement, slot: HTMLElement): SiblingBox[] {
  const boxes: SiblingBox[] = [];
  let before = true;
  for (const child of Array.from(row.children)) {
    if (child === slot) {
      before = false;
      continue;
    }
    if (!(child instanceof HTMLElement) || child.classList.contains(HANDLE_CLASS)) continue;
    const width = child.offsetWidth;
    if (child.hidden || width <= 0) continue;
    const resizable = child.classList.contains(SLOT_CLASS);
    if (!resizable) {
      const style = getComputedStyle(child);
      if (Number.parseFloat(style.flexGrow) > 0) continue;
      if (style.position === "absolute" || style.position === "fixed" || style.display === "none") continue;
    }
    boxes.push({ width, resizable, before });
  }
  return boxes;
}

/**
 * A panel beside the conversation (the in-app browser, the inspector) with a grip on its left
 * edge: drag it, or Tab to it and use the arrows, Home and End. A double-click puts the panel back
 * at its own default width. The width is kept for each kind of panel, across restarts.
 *
 * Where the conversation and the panel do not both fit (see `panelFitsBeside`) the panel is laid
 * over the conversation instead and has no grip; `onOverlayChange` tells the caller, which is
 * how a card waiting on the person can take the panel's place (use-cards-first.ts).
 *
 * The room is the width of this element's parent, the row the conversation and the panel share,
 * less the other panels in that row (the diff, the inspector beside the browser): the conversation
 * keeps its floor with all of them open, not only with this one (`measureSiblings`). The panel's
 * children are never remounted when it moves between beside and over, so a page in the browser
 * keeps its place.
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
  const [rowWidth, setRowWidth] = useState<number | undefined>(undefined);
  // Until the row is measured the panel takes no room. Mounting it beside the conversation at a
  // guessed width squeezed the transcript for the rest of that commit, and the rows it measured
  // then (tall, at a sliver of the width) threw its reading position off, even where the panel
  // then turned out to go over the conversation and never take a pixel from it.
  const [measured, setMeasured] = useState(false);
  // what the other panels in the row take of it
  const [taken, setTaken] = useState(0);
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

  // The room is what the row has less what the other panels in it take, whether or not this panel
  // is in it. Read again when the row, a neighbour or the set of neighbours changes.
  useLayoutEffect(() => {
    const slot = slotRef.current;
    const row = slot?.parentElement;
    if (!slot || !row) return;
    const measure = (): void => {
      // a row that is not laid out (hidden, or no layout engine) is no room to judge by
      setRowWidth(row.clientWidth > 0 ? row.clientWidth : undefined);
      setTaken(siblingsWidth(measureSiblings(row, slot)));
      setMeasured(true);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const resizes = new ResizeObserver(measure);
    const watch = (): void => {
      resizes.disconnect();
      resizes.observe(row);
      for (const child of Array.from(row.children))
        if (child !== slot && !child.classList.contains(HANDLE_CLASS)) resizes.observe(child);
    };
    watch();
    // a panel opened or closed beside this one changes nothing about the row's own size
    const changes = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(() => {
      watch();
      measure();
    });
    changes?.observe(row, { childList: true });
    return () => {
      resizes.disconnect();
      changes?.disconnect();
    };
  }, []);

  const room = rowWidth === undefined ? undefined : rowWidth - taken;
  const layout = panelLayout(stored, kind, room, rowWidth);
  const overlay = layout.overlay || !measured;
  const width = dragWidth ?? layout.width;
  const widest = maxPanelWidth(room);

  const reportOverlay = useRef(onOverlayChange);
  // declared before the effects that call it, so it is current when they run
  useEffect(() => {
    reportOverlay.current = onOverlayChange;
  });
  // a guess made before the row was measured is not news
  useEffect(() => {
    if (measured) reportOverlay.current?.(overlay);
  }, [overlay, measured]);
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
          className={HANDLE_CLASS}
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
        className={`${SLOT_CLASS}${overlay ? ` ${SLOT_CLASS}--overlay` : ""}`}
        data-panel={kind}
        style={{ width }}
      >
        {children}
      </div>
    </>
  );
}
