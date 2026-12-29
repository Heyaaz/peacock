import { describe, expect, it } from "vitest";
import type { TranscriptItem } from "../backend/types";
import {
  TRANSCRIPT_RAIL_MIN_PANE_PX,
  activeTurnId,
  plainPreview,
  railKeyTarget,
  railTurns,
  sameTurns,
  scrollTopToShow,
  transcriptRailFits,
  transcriptTurns,
  type TurnRow,
} from "./transcript-turns";

function message(id: string, role: "user" | "assistant", content: string): TranscriptItem {
  return { id, sessionId: "s-1", kind: "message", role, content, createdAt: "now" };
}

const row = (item: TranscriptItem): TurnRow => ({ kind: "item", id: item.id, item });

describe("plainPreview", () => {
  it("reads markdown as the words a preview shows", () => {
    expect(plainPreview("## Title\n\n- **bold** and `code` with [a link](https://x.test)", 200)).toBe(
      "Title bold and code with a link",
    );
  });

  it("drops fence lines but keeps what was fenced", () => {
    expect(plainPreview("```ts\nconst a = 1;\n```", 200)).toBe("const a = 1;");
  });

  it("cuts a long text with an ellipsis and never reads past its start", () => {
    const long = "word ".repeat(500);
    const cut = plainPreview(long, 40);
    expect(cut.length).toBeLessThanOrEqual(41);
    expect(cut.endsWith("…")).toBe(true);
  });

  it("is stable for the same text", () => {
    expect(plainPreview("a  b", 10)).toBe("a b");
    expect(plainPreview("a  b", 10)).toBe("a b");
  });
});

describe("transcriptTurns", () => {
  it("starts a turn at each user message and takes the first assistant message as its reply", () => {
    const rows: TurnRow[] = [
      row(message("u1", "user", "첫 요청")),
      { kind: "tools", id: "tools-1" },
      row(message("a1", "assistant", "**첫** 답")),
      row(message("a1b", "assistant", "두 번째 말")),
      row(message("u2", "user", "둘째 요청")),
    ];
    expect(transcriptTurns(rows)).toEqual([
      { id: "u1", blockIndex: 0, prompt: "첫 요청", reply: "첫 답" },
      { id: "u2", blockIndex: 4, prompt: "둘째 요청", reply: "" },
    ]);
  });

  it("leaves out anything before the first request, and rows that are not messages", () => {
    const rows: TurnRow[] = [
      row(message("a0", "assistant", "인사")),
      { kind: "progress", id: "progress" },
      row(message("u1", "user", "요청")),
    ];
    expect(transcriptTurns(rows).map((turn) => turn.id)).toEqual(["u1"]);
  });

  it("names a request that only carried files by leaving its prompt empty", () => {
    const attached = message(
      "u1",
      "user",
      '<local-attachments>\n- "/tmp/a.png"\n</local-attachments>',
    );
    expect(transcriptTurns([row(attached)])[0]?.prompt).toBe("");
  });

  it("is empty for a conversation with no requests", () => {
    expect(transcriptTurns([])).toEqual([]);
  });
});

describe("sameTurns", () => {
  const turn = { id: "u1", blockIndex: 0, prompt: "p", reply: "r" };

  it("compares what the rail draws, not where the rows sit", () => {
    expect(sameTurns([turn], [{ ...turn, blockIndex: 9 }])).toBe(true);
    expect(sameTurns([turn], [{ ...turn, reply: "r2" }])).toBe(false);
    expect(sameTurns([turn], [])).toBe(false);
  });
});

describe("activeTurnId", () => {
  const starts = [
    { id: "a", start: 0 },
    { id: "b", start: 500 },
    { id: "c", start: 1_200 },
  ];

  it("is the last turn to start above the line", () => {
    expect(activeTurnId(starts, 100, false)).toBe("a");
    expect(activeTurnId(starts, 500, false)).toBe("b");
    expect(activeTurnId(starts, 1_000, false)).toBe("b");
    expect(activeTurnId(starts, 5_000, false)).toBe("c");
  });

  it("is the first turn when none has started above the line", () => {
    expect(activeTurnId(starts, -50, false)).toBe("a");
  });

  it("is the last turn at the end of the conversation, even one too short to reach the line", () => {
    expect(activeTurnId(starts, 100, true)).toBe("c");
  });

  it("is nothing without turns", () => {
    expect(activeTurnId([], 100, false)).toBeNull();
    expect(activeTurnId([], 100, true)).toBeNull();
  });
});

describe("transcriptRailFits", () => {
  it("needs the pane to hold the rail clear of the reading column", () => {
    expect(transcriptRailFits(TRANSCRIPT_RAIL_MIN_PANE_PX - 1)).toBe(false);
    expect(transcriptRailFits(TRANSCRIPT_RAIL_MIN_PANE_PX)).toBe(true);
    expect(transcriptRailFits(0)).toBe(false);
  });
});

describe("railKeyTarget", () => {
  it("moves along the marks and stops at the ends", () => {
    expect(railKeyTarget("ArrowDown", 0, 3)).toBe(1);
    expect(railKeyTarget("ArrowDown", 2, 3)).toBe(2);
    expect(railKeyTarget("ArrowUp", 1, 3)).toBe(0);
    expect(railKeyTarget("ArrowUp", 0, 3)).toBe(0);
    expect(railKeyTarget("Home", 2, 3)).toBe(0);
    expect(railKeyTarget("End", 0, 3)).toBe(2);
  });

  it("leaves other keys alone", () => {
    expect(railKeyTarget("Enter", 0, 3)).toBeNull();
    expect(railKeyTarget("ArrowDown", 0, 0)).toBeNull();
  });
});

describe("scrollTopToShow", () => {
  it("keeps the position when the mark is in view", () => {
    expect(scrollTopToShow(100, 200, 150, 12)).toBe(100);
  });

  it("scrolls the least that brings the mark into view", () => {
    expect(scrollTopToShow(100, 200, 40, 12)).toBe(40);
    expect(scrollTopToShow(100, 200, 300, 12)).toBe(112);
  });
});

describe("railTurns", () => {
  const loadedTurn = (id: string, blockIndex: number) => ({ id, blockIndex, prompt: `loaded ${id}`, reply: `reply ${id}` });
  const summary = (id: string) => ({ id, text: `**asked** ${id}`, createdAt: "09:00" });

  it("is the loaded turns when the session lists no requests", () => {
    const loaded = [loadedTurn("r2", 0)];
    expect(railTurns(loaded, undefined)).toEqual(loaded);
    expect(railTurns(loaded, [])).toEqual(loaded);
  });

  it("covers every listed request, keeping a loaded one's row and reply", () => {
    const turns = railTurns([loadedTurn("r3", 0), loadedTurn("r4", 5)], ["r1", "r2", "r3", "r4"].map(summary));
    expect(turns.map((turn) => [turn.id, turn.blockIndex])).toEqual([
      ["r1", -1],
      ["r2", -1],
      ["r3", 0],
      ["r4", 5],
    ]);
    expect(turns[0]?.prompt).toBe("asked r1");
    expect(turns[0]?.reply).toBe("");
    expect(turns[2]?.reply).toBe("reply r3");
  });

  it("leaves out the messages that wake a conductor, also when the list cut them", () => {
    const wake = (count: number) =>
      `[Themis] 맡긴 위임이 끝났습니다: ${Array.from({ length: count }, (_, at) => `dlg-41c84272b17${at} (completed)`).join(", ")}. wait 도구로 결과를 받으세요.`;
    const listed = [
      summary("r1"),
      { ...summary("w1"), text: wake(1) },
      { ...summary("w2"), text: `${wake(9).slice(0, 239)}…` },
      { ...summary("w3"), text: wake(9).slice(0, 240) },
    ];
    expect(railTurns([], listed).map((turn) => turn.id)).toEqual(["r1"]);
  });

  it("keeps a loaded request the list does not have yet after the one before it", () => {
    const turns = railTurns([loadedTurn("r2", 0), loadedTurn("new", 4)], ["r1", "r2"].map(summary));
    expect(turns.map((turn) => turn.id)).toEqual(["r1", "r2", "new"]);
  });
});
