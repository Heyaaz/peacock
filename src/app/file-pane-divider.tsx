import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { t } from "../i18n";

const DEFAULT_TREE_SHARE = 30;
const MIN_TREE_SHARE = 10;
const MAX_TREE_SHARE = 80;
const KEY_STEP = 5;
const STORAGE_KEY = "themis.filePane.treeShare";
const SHARE_PROPERTY = "--file-tree-share";

function clampTreeShare(share: number): number {
  return Math.round(Math.min(MAX_TREE_SHARE, Math.max(MIN_TREE_SHARE, share)) * 10) / 10;
}

function treeShareForKey(key: string, share: number): number | undefined {
  switch (key) {
    case "ArrowUp":
      return clampTreeShare(share - KEY_STEP);
    case "ArrowDown":
      return clampTreeShare(share + KEY_STEP);
    case "Home":
      return MIN_TREE_SHARE;
    case "End":
      return MAX_TREE_SHARE;
    default:
      return undefined;
  }
}

function readTreeShare(): number {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const share = raw?.trim() ? Number(raw) : Number.NaN;
    return Number.isFinite(share) ? clampTreeShare(share) : DEFAULT_TREE_SHARE;
  } catch {
    return DEFAULT_TREE_SHARE;
  }
}

function storeTreeShare(share: number | undefined): void {
  try {
    if (share === undefined) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, String(share));
  } catch {
  }
}

export function FilePaneDivider() {
  const ref = useRef<HTMLDivElement>(null);
  const [share, setShare] = useState(readTreeShare);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ pointerId: number; startY: number; startShare: number; height: number } | null>(null);

  useLayoutEffect(() => {
    ref.current?.parentElement?.style.setProperty(SHARE_PROPERTY, `${share}%`);
  }, [share]);

  useEffect(() => {
    const body = ref.current?.parentElement;
    return () => {
      body?.style.removeProperty(SHARE_PROPERTY);
    };
  }, []);

  const shareAt = (clientY: number): number => {
    const held = drag.current;
    return held ? clampTreeShare(held.startShare + ((clientY - held.startY) / held.height) * 100) : share;
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0 || drag.current) return;
    const body = event.currentTarget.parentElement?.getBoundingClientRect();
    if (!body || body.height <= 0) return;
    const tree = event.currentTarget.previousElementSibling?.getBoundingClientRect();
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
    }
    drag.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startShare: tree && tree.height > 0 ? (tree.height / body.height) * 100 : share,
      height: body.height,
    };
    setDragging(true);
  };

  const onPointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId === event.pointerId) setShare(shareAt(event.clientY));
  };

  const onPointerUp = (event: PointerEvent<HTMLDivElement>): void => {
    const held = drag.current;
    if (held?.pointerId !== event.pointerId) return;
    const next = shareAt(event.clientY);
    drag.current = null;
    setDragging(false);
    if (event.clientY === held.startY) return;
    setShare(next);
    storeTreeShare(next);
  };

  const onPointerCancel = (event: PointerEvent<HTMLDivElement>): void => {
    if (drag.current?.pointerId !== event.pointerId) return;
    drag.current = null;
    setDragging(false);
    setShare(readTreeShare());
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const next = treeShareForKey(event.key, share);
    if (next === undefined) return;
    event.preventDefault();
    setShare(next);
    storeTreeShare(next);
  };

  return (
    <div
      ref={ref}
      className="file-pane__divider"
      role="separator"
      aria-orientation="horizontal"
      aria-label={t("파일 목록 높이 조절")}
      aria-valuenow={Math.round(share)}
      aria-valuemin={MIN_TREE_SHARE}
      aria-valuemax={MAX_TREE_SHARE}
      title={t("드래그해서 파일 목록 높이를 조절합니다. 더블클릭하면 기본 높이로 돌아갑니다.")}
      tabIndex={0}
      data-dragging={dragging ? "" : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onPointerCancel}
      onKeyDown={onKeyDown}
      onDoubleClick={() => {
        setShare(DEFAULT_TREE_SHARE);
        storeTreeShare(undefined);
      }}
    />
  );
}
