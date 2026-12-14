import {
  shouldFollowTranscript,
  TRANSCRIPT_BOTTOM_EPSILON_PX as BOTTOM_EPSILON_PX,
} from "../transcript-utils";

export const GESTURE_WINDOW_MS = 400;

export const RESTORE_STABLE_FRAMES = 3;
export const RESTORE_MAX_FRAMES = 60;

export const LATEST_SETTLE_MAX_FRAMES = 60;

export interface TranscriptAnchorRow {
  key: string;
  top: number;
  height: number;
}

export interface TranscriptViewportAnchor {
  key: string;
  offset: number;
}

export function transcriptViewportAnchor(
  rows: TranscriptAnchorRow[],
  viewportTop: number,
): TranscriptViewportAnchor | null {
  for (const row of rows) {
    if (row.top + row.height <= viewportTop) continue;
    return { key: row.key, offset: row.top - viewportTop };
  }
  return null;
}

export function transcriptAnchorScrollTop(
  windowTop: number,
  rowStart: number,
  offset: number,
): number {
  return windowTop + rowStart - offset;
}

export function transcriptRestoreSettled(
  frame: {
    landed: boolean;
    remaining: number;
    measuring: boolean;
    unchangedGeometry: boolean;
  },
  follow: boolean,
): boolean {
  if (!frame.landed || frame.measuring || !frame.unchangedGeometry) return false;
  return follow ? frame.remaining <= BOTTOM_EPSILON_PX : true;
}

export function transcriptReadingWidth(scroller: HTMLElement): number {
  return scroller.offsetWidth;
}

export function transcriptRestoreWidthDecision(
  readingWidth: number,
  lastWidth: number,
  coveredWidth: number,
): "unchanged" | "covered" | "restore" {
  if (readingWidth === lastWidth) return "unchanged";
  return readingWidth === coveredWidth ? "covered" : "restore";
}

export function transcriptGestureClaimsView(
  deltaY: number,
  remaining: number,
): boolean {
  return deltaY < 0 || remaining > BOTTOM_EPSILON_PX;
}

export function transcriptFollowDecision(frame: {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  reading: boolean;
  gestureAgeMs: number;
}): { following: boolean; reading: boolean } {
  const remaining = frame.scrollHeight - frame.scrollTop - frame.clientHeight;
  const arrived =
    remaining <= BOTTOM_EPSILON_PX &&
    (!frame.reading || frame.gestureAgeMs >= GESTURE_WINDOW_MS);
  const reading = frame.reading && !arrived;
  return {
    reading,
    following:
      arrived ||
      shouldFollowTranscript(
        frame.scrollHeight,
        frame.scrollTop,
        frame.clientHeight,
        reading,
      ),
  };
}

export function layoutTopWithin(
  element: HTMLElement,
  container: HTMLElement,
): number | null {
  const box = container.getBoundingClientRect();
  const scale = container.offsetHeight > 0 ? box.height / container.offsetHeight : 1;
  if (!scale) return null;
  return (element.getBoundingClientRect().top - box.top) / scale + container.scrollTop;
}

export function transcriptSelectionActive(
  selection: Pick<Selection, "isCollapsed" | "anchorNode" | "focusNode"> | null,
  scroller: Node | null,
): boolean {
  if (!selection || !scroller || selection.isCollapsed) return false;
  return (
    (selection.anchorNode !== null && scroller.contains(selection.anchorNode)) ||
    (selection.focusNode !== null && scroller.contains(selection.focusNode))
  );
}

export interface TranscriptSelectionHold {
  held: boolean;
  claimedView: boolean;
}

export const NO_SELECTION_HOLD: TranscriptSelectionHold = {
  held: false,
  claimedView: false,
};

export function transcriptSelectionHoldStep(
  hold: TranscriptSelectionHold,
  frame: {
    active: boolean;
    following: boolean;
  },
): { hold: TranscriptSelectionHold; resume: boolean } {
  if (frame.active) {
    if (hold.held) return { hold, resume: false };
    return {
      hold: { held: true, claimedView: frame.following },
      resume: false,
    };
  }
  if (!hold.held) return { hold, resume: false };
  return { hold: NO_SELECTION_HOLD, resume: hold.claimedView };
}

export function transcriptScrollMovedUp(previousTop: number, top: number): boolean {
  return top < previousTop - 1;
}

export function sentRequestTakesView(frame: {
  selectionHeld: boolean;
  composerFocused: boolean;
}): boolean {
  return !frame.selectionHeld || frame.composerFocused;
}

export function transcriptScrollIsOwn(top: number, ownTop: number | null): boolean {
  return ownTop !== null && Math.abs(top - ownTop) < 1;
}
