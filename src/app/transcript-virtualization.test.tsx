import { describe, expect, it } from "vitest";
import {
  appendProgressBlock,
  GAJAE_PROGRESS_ROW_HEIGHT,
  groupTranscriptItems,
  isNearTranscriptBottom,
  gajaeEmoticonFor,
  resolveTurnProgress,
  transcriptBlockIndexForItem,
  transcriptRowEstimate,
  TRANSCRIPT_BOTTOM_EPSILON_PX,
  type TurnActivityKind,
} from "../transcript-utils";
import {
  GESTURE_WINDOW_MS,
  transcriptAnchorScrollTop,
  transcriptFollowDecision,
  transcriptGestureClaimsView,
  transcriptRestoreSettled,
  transcriptRestoreWidthDecision,
  transcriptViewportAnchor,
  type TranscriptAnchorRow,
} from "./transcript";
import type { TranscriptItem } from "../backend/types";

const message = (id: string, content: string): TranscriptItem =>
  ({
    id,
    sessionId: "session-1",
    kind: "message",
    role: "assistant",
    content,
    createdAt: "now",
  }) as unknown as TranscriptItem;

const tool = (id: string): TranscriptItem =>
  ({
    id,
    sessionId: "session-1",
    kind: "tool",
    name: "bash",
    description: "bash",
    status: "completed",
    createdAt: "now",
  }) as unknown as TranscriptItem;

describe("locating a search hit that is not mounted", () => {
  it("finds the block index of an item rendered inside a collapsed tool run", () => {
    const items = [
      message("m1", "first"),
      tool("t1"),
      tool("t2"),
      tool("t3"),
      message("m2", "second"),
    ];
    const blocks = groupTranscriptItems(items);

    expect(blocks).toHaveLength(3);
    expect(transcriptBlockIndexForItem(blocks, "t3")).toBe(1);
    expect(transcriptBlockIndexForItem(blocks, "m2")).toBe(2);
    expect(transcriptBlockIndexForItem(blocks, "m1")).toBe(0);
  });

  it("reports a missing item instead of pointing at the first block", () => {
    const blocks = groupTranscriptItems([message("m1", "first"), tool("t1")]);
    expect(transcriptBlockIndexForItem(blocks, "gone")).toBe(-1);
  });

  it("treats a bottom-anchored scroll as following while rows are still mounting", () => {
    const clientHeight = 617;
    const scrollHeight = 146_000;
    const landedShortBy = 577;
    const scrollTop = scrollHeight - clientHeight - landedShortBy;

    expect(isNearTranscriptBottom(scrollHeight, scrollTop, clientHeight)).toBe(
      false,
    );
    expect(
      isNearTranscriptBottom(scrollHeight, scrollTop, clientHeight, clientHeight),
    ).toBe(true);

    expect(
      isNearTranscriptBottom(
        scrollHeight,
        scrollHeight / 2,
        clientHeight,
        clientHeight,
      ),
    ).toBe(false);
  });

  it("decides following from the scroll position, not from a mounted final block", () => {
    const clientHeight = 720;
    const scrollHeight = 150_000;
    const atDistance = (px: number) =>
      isNearTranscriptBottom(
        scrollHeight,
        scrollHeight - clientHeight - px,
        clientHeight,
        Math.round(clientHeight / 3),
      );

    expect(atDistance(1000)).toBe(false);
    expect(atDistance(2000)).toBe(false);

    expect(atDistance(400)).toBe(false);

    expect(atDistance(200)).toBe(true);
    expect(atDistance(0)).toBe(true);
  });

  it("keeps block ids stable so the virtualizer does not remount rows", () => {
    const first = groupTranscriptItems([message("m1", "a"), tool("t1")]);
    const second = groupTranscriptItems([
      message("m1", "a"),
      tool("t1"),
      tool("t2"),
    ]);
    expect(second[0].id).toBe(first[0].id);
    expect(second[1].id).toBe(first[1].id);
  });
});

describe("holding the reading position across a width change", () => {
  const row = (
    key: string,
    top: number,
    height: number,
  ): TranscriptAnchorRow => ({ key, top, height });

  it("anchors on the row under the viewport top, not an overscan row above it", () => {
    const rows = [
      row("block-a", -900, 400),
      row("block-b", -500, 620),
      row("block-c", 120, 300),
    ];
    expect(transcriptViewportAnchor(rows, 0)).toEqual({
      key: "block-b",
      offset: -500,
    });
  });

  it("keeps the anchored block and its offset when the rows above are re-measured", () => {
    const windowTop = 44;
    const anchor = transcriptViewportAnchor(
      [
        row("block-a", windowTop + 700, 300),
        row("block-b", windowTop + 1000, 500),
        row("block-c", windowTop + 1500, 260),
      ],
      1200,
    );
    expect(anchor).toEqual({ key: "block-b", offset: -156 });

    const movedStart = 1120;
    const restored = transcriptAnchorScrollTop(windowTop, movedStart, anchor!.offset);
    expect(restored).toBe(1320);
    expect(windowTop + movedStart - restored).toBe(anchor!.offset);
  });

  it("skips rows that end above the edge and reports the gap's next row", () => {
    const rows = [row("a", 0, 100), row("b", 118, 90)];
    expect(transcriptViewportAnchor(rows, 100)).toEqual({
      key: "b",
      offset: 18,
    });
    expect(transcriptViewportAnchor(rows, 0)).toEqual({ key: "a", offset: 0 });
    expect(transcriptViewportAnchor([row("a", 0, 100)], 140)).toBeNull();
  });

  it("keeps correcting while mounted rows are still on the size estimate", () => {
    const frame = {
      landed: true,
      remaining: 0,
      measuring: false,
      unchangedGeometry: true,
    };
    expect(transcriptRestoreSettled(frame, true)).toBe(true);
    expect(transcriptRestoreSettled({ ...frame, measuring: true }, true)).toBe(false);
    expect(transcriptRestoreSettled({ ...frame, measuring: true }, false)).toBe(false);
  });

  it("requires the write to land and the geometry to hold still", () => {
    const settled = {
      landed: true,
      remaining: 0,
      measuring: false,
      unchangedGeometry: true,
    };
    expect(transcriptRestoreSettled({ ...settled, landed: false }, true)).toBe(false);
    expect(
      transcriptRestoreSettled({ ...settled, unchangedGeometry: false }, true),
    ).toBe(false);
    expect(transcriptRestoreSettled({ ...settled, remaining: 902 }, true)).toBe(false);
    expect(transcriptRestoreSettled({ ...settled, remaining: 1 }, true)).toBe(true);
    expect(
      transcriptRestoreSettled(
        { ...settled, remaining: TRANSCRIPT_BOTTOM_EPSILON_PX },
        true,
      ),
    ).toBe(true);
    expect(
      transcriptRestoreSettled(
        { ...settled, remaining: TRANSCRIPT_BOTTOM_EPSILON_PX + 1 },
        true,
      ),
    ).toBe(false);
    expect(transcriptRestoreSettled({ ...settled, remaining: 109_274 }, false)).toBe(
      true,
    );
  });
});

describe("restoring only when the reading width really changed", () => {
  const SCROLLBAR_PX = 9;
  const WINDOW_READING_WIDTH = 494;
  const COLUMN_PX = WINDOW_READING_WIDTH - 48;

  it("ignores the width a scrollbar subtracts from the column", () => {
    expect(COLUMN_PX + SCROLLBAR_PX).not.toBe(COLUMN_PX);

    expect(
      transcriptRestoreWidthDecision(WINDOW_READING_WIDTH, WINDOW_READING_WIDTH, 0),
    ).toBe("unchanged");
    expect(
      transcriptRestoreWidthDecision(WINDOW_READING_WIDTH, WINDOW_READING_WIDTH, 260),
    ).toBe("unchanged");
  });

  it("does not let a keystroke restart a restoration already in flight", () => {
    const opened = 286;
    expect(transcriptRestoreWidthDecision(opened, WINDOW_READING_WIDTH, opened)).toBe(
      "covered",
    );
    expect(transcriptRestoreWidthDecision(350, opened, opened)).toBe("restore");
  });

  it("starts a restoration when the space itself changes", () => {
    const opened = 286;
    expect(transcriptRestoreWidthDecision(opened, WINDOW_READING_WIDTH, 0)).toBe(
      "restore",
    );
    expect(
      transcriptRestoreWidthDecision(WINDOW_READING_WIDTH, opened, opened),
    ).toBe("restore");
  });
});

describe("keeping a small downward scroll from jumping to the bottom", () => {
  const VIEWPORT_PX = 760;
  const CONTENT_PX = 40_000;
  const reading = (
    remaining: number,
    readingIntent: boolean,
    gestureAgeMs = 0,
  ) => ({
    scrollHeight: CONTENT_PX,
    scrollTop: CONTENT_PX - VIEWPORT_PX - remaining,
    clientHeight: VIEWPORT_PX,
    reading: readingIntent,
    gestureAgeMs,
  });
  const NEAR_BOTTOM_PX = 300;

  it("keeps the reading position after a small downward scroll near the bottom", () => {
    expect(transcriptGestureClaimsView(109, NEAR_BOTTOM_PX)).toBe(true);

    const held = transcriptFollowDecision(reading(NEAR_BOTTOM_PX - 109, true));
    expect(held.following).toBe(false);
    expect(held.reading).toBe(true);

    expect(
      transcriptFollowDecision(reading(NEAR_BOTTOM_PX - 109, false)).following,
    ).toBe(true);
  });

  it("holds the position while incoming chunks grow the content below it", () => {
    let readingIntent = true;
    let scrollHeight = CONTENT_PX;
    const scrollTop = CONTENT_PX - VIEWPORT_PX - NEAR_BOTTOM_PX;
    for (const [index, chunk] of [180, 240, 90, 420, 160].entries()) {
      scrollHeight += chunk;
      const decision = transcriptFollowDecision({
        scrollHeight,
        scrollTop,
        clientHeight: VIEWPORT_PX,
        reading: readingIntent,
        gestureAgeMs: 500 + index * 250,
      });
      readingIntent = decision.reading;
      expect(decision.following).toBe(false);
      expect(decision.reading).toBe(true);
      expect(scrollHeight - scrollTop - VIEWPORT_PX).toBeGreaterThan(
        NEAR_BOTTOM_PX,
      );
    }
  });

  it("arms no deferred correction while the view is away from the bottom", () => {
    for (const age of [0, 80, 120, 121, 399, 401, 5_000]) {
      const decision = transcriptFollowDecision(
        reading(NEAR_BOTTOM_PX, true, age),
      );
      expect(decision.following).toBe(false);
      expect(decision.reading).toBe(true);
    }
  });

  it("hands the view back on reaching the newest content, and only then", () => {
    expect(transcriptFollowDecision(reading(109, true, 900)).following).toBe(
      false,
    );

    const arrived = transcriptFollowDecision(reading(0, true, 900));
    expect(arrived.following).toBe(true);
    expect(arrived.reading).toBe(false);

    const openingEvent = transcriptFollowDecision(reading(0, true, 150));
    expect(openingEvent.reading).toBe(true);

    expect(transcriptFollowDecision(reading(2, true, 150)).following).toBe(true);
    expect(transcriptFollowDecision(reading(2, true, 150)).reading).toBe(true);
    expect(transcriptFollowDecision(reading(4, true, 150)).following).toBe(false);
    const windowEnded = transcriptFollowDecision(
      reading(TRANSCRIPT_BOTTOM_EPSILON_PX - 1, true, GESTURE_WINDOW_MS),
    );
    expect(windowEnded.following).toBe(true);
    expect(windowEnded.reading).toBe(false);
    const stillInside = transcriptFollowDecision(
      reading(TRANSCRIPT_BOTTOM_EPSILON_PX - 1, true, GESTURE_WINDOW_MS - 1),
    );
    expect(stillInside.reading).toBe(true);

    const asked = transcriptFollowDecision(reading(0, false));
    expect(asked.following).toBe(true);
    expect(asked.reading).toBe(false);
  });

  it("keeps the slack a scrollbar drag to the end needs", () => {
    expect(transcriptFollowDecision(reading(577, false)).following).toBe(true);
    expect(transcriptFollowDecision(reading(2_000, false)).following).toBe(false);

    expect(transcriptGestureClaimsView(109, 0)).toBe(false);
    expect(transcriptGestureClaimsView(-109, 0)).toBe(true);
  });
});

describe("gajae progress row height", () => {
  const user = {
    id: "user-1",
    sessionId: "session-1",
    kind: "message" as const,
    role: "user" as const,
    content: "고쳐 줘",
    createdAt: "now",
  };

  it("keeps a fixed estimate when the progress row changes kind", () => {
    const kinds: TurnActivityKind[] = [
      "thinking",
      "tool",
      "waiting",
      "approval",
      "done",
      "error",
    ];
    for (const kind of kinds) {
      expect(transcriptRowEstimate("progress")).toBe(GAJAE_PROGRESS_ROW_HEIGHT);
      expect(gajaeEmoticonFor(kind)).toBeTruthy();
    }

    const items = [user];
    const grouped = groupTranscriptItems(items);
    const running = resolveTurnProgress(
      items,
      { status: "running" },
      "session-1",
      undefined,
      1_000,
    );
    const withProgress = appendProgressBlock(grouped, running.progress);
    const height = (blocks: readonly { kind: string }[]) =>
      blocks.reduce(
        (sum, block) =>
          sum +
          transcriptRowEstimate(block.kind === "progress" ? "progress" : "item"),
        0,
      );
    expect(height(withProgress) - height(grouped)).toBe(GAJAE_PROGRESS_ROW_HEIGHT);

    const done = resolveTurnProgress(
      items,
      { status: "idle" },
      "session-1",
      running.stored,
      4_000,
    );
    expect(done.progress?.work.kind).toBe("done");
    expect(height(appendProgressBlock(grouped, done.progress))).toBe(
      height(withProgress),
    );
    expect(withProgress.slice(0, grouped.length).map((block) => block.id)).toEqual(
      grouped.map((block) => block.id),
    );
    expect(appendProgressBlock(grouped, done.progress).at(-1)?.id).toBe(
      withProgress.at(-1)?.id,
    );
  });
});
