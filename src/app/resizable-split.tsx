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
  kind: SidePanelKind;
  onOverlayChange?: (overlay: boolean) => void;
  children: ReactNode;
}) {
  const slotRef = useRef<HTMLDivElement>(null);
  const [rowWidth, setRowWidth] = useState<number | undefined>(undefined);
  const [measured, setMeasured] = useState(false);
  const [taken, setTaken] = useState(0);
  const [stored, setStored] = useState<number | undefined>(() => readStoredPanelWidth(kind));
  const [dragWidth, setDragWidth] = useState<number | undefined>(undefined);
  const drag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    scale: number;
    latestX: number;
    frame: number | undefined;
  } | null>(null);

  useLayoutEffect(() => {
    const slot = slotRef.current;
    const row = slot?.parentElement;
    if (!slot || !row) return;
    const measure = (): void => {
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
  useEffect(() => {
    reportOverlay.current = onOverlayChange;
  });
  useEffect(() => {
    if (measured) reportOverlay.current?.(overlay);
  }, [overlay, measured]);
  useEffect(() => () => reportOverlay.current?.(false), []);

  const cancelDrag = useCallback((): void => {
    const held = drag.current;
    if (!held) return;
    drag.current = null;
    if (held.frame !== undefined) cancelAnimationFrame(held.frame);
    setDragWidth(undefined);
  }, []);
  useEffect(() => {
    if (overlay) cancelDrag();
  }, [overlay, cancelDrag]);
  useEffect(() => cancelDrag, [cancelDrag]);

  function finishDrag(pointerX: number): void {
    const held = drag.current;
    if (!held) return;
    cancelDrag();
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
    }
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: width,
      scale: rect && rect.width > 0 && width > 0 ? rect.width / width : 1,
      latestX: event.clientX,
      frame: undefined,
    };
  };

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
