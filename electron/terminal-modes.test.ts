import { describe, expect, it } from "vitest";
import { TerminalModeTracker } from "./terminal-modes.js";

const restored = (...chunks: string[]): string => {
  const tracker = new TerminalModeTracker();
  for (const chunk of chunks) tracker.feed(chunk);
  return tracker.restore();
};

describe("TerminalModeTracker", () => {
  it("restores nothing for a terminal that is in its default modes", () => {
    expect(restored()).toBe("");
    expect(restored("plain text\r\n\x1b[31mred\x1b[0m")).toBe("");
  });

  it("restores each mode a program turned on or off", () => {
    expect(restored("\x1b[?25l")).toBe("\x1b[?25l");
    expect(restored("\x1b[?1h")).toBe("\x1b[?1h");
    expect(restored("\x1b[?2004h")).toBe("\x1b[?2004h");
    expect(restored("\x1b[?1004h")).toBe("\x1b[?1004h");
    expect(restored("\x1b[?1049h")).toBe("\x1b[?1049h");
    expect(restored("\x1b[?47h")).toBe("\x1b[?47h");
    expect(restored("\x1b[?1047h")).toBe("\x1b[?1047h");
    expect(restored("\x1b[?1000h")).toBe("\x1b[?1000h");
    expect(restored("\x1b[?1002h")).toBe("\x1b[?1002h");
    expect(restored("\x1b[?1003h")).toBe("\x1b[?1003h");
    expect(restored("\x1b[?1006h")).toBe("\x1b[?1006h");
  });

  it("restores a mode that is on, not one that was turned on and off again", () => {
    expect(restored("\x1b[?2004h", "\x1b[?2004l")).toBe("");
    expect(restored("\x1b[?25l", "\x1b[?25h")).toBe("");
    expect(restored("\x1b[?1049h", "\x1b[?1049l")).toBe("");
    expect(restored("\x1b[?1000h\x1b[?1006h", "\x1b[?1000l\x1b[?1006l")).toBe("");
    expect(restored("\x1b[?1049h", "\x1b[?47l")).toBe("");
    // the mouse level a program asked for last, as the mode it asked it by
    expect(restored("\x1b[?1000h\x1b[?1002h")).toBe("\x1b[?1002h");
  });

  it("follows several modes in one sequence, and a mode with a subparameter", () => {
    expect(restored("\x1b[?1049;2004;25l")).toBe("\x1b[?25l");
    expect(restored("\x1b[?1;2004;1006h")).toBe("\x1b[?1h\x1b[?2004h\x1b[?1006h");
    expect(restored("\x1b[?01h")).toBe("\x1b[?1h");
    // 1004:1 is mode 1004 with a subparameter, no cursor-key mode
    expect(restored("\x1b[?1004:1h")).toBe("\x1b[?1004h");
  });

  it("restores the alternate screen first, then the rest, in a fixed order", () => {
    expect(restored("\x1b[?2004h\x1b[?25l\x1b[?1049h\x1b[?1000h\x1b[?1006h\x1b[?1h\x1b[?1004h")).toBe(
      "\x1b[?1049h\x1b[?25l\x1b[?1h\x1b[?2004h\x1b[?1004h\x1b[?1000h\x1b[?1006h",
    );
  });

  it("finds a sequence cut at any point between two chunks", () => {
    const sequence = "\x1b[?2004h\x1b[?25l";
    for (let cut = 1; cut < sequence.length; cut += 1) {
      expect(restored(sequence.slice(0, cut), sequence.slice(cut)), `cut at ${cut}`).toBe(
        "\x1b[?25l\x1b[?2004h",
      );
    }
  });

  it("is not fooled by text, other sequences, or a sequence that is not a mode", () => {
    expect(restored("echo '?25l' [?2004h")).toBe("");
    expect(restored("\x1b[2004h\x1b[?2004\x1b[31m")).toBe("");
    expect(restored("\x1b[>4;2m\x1b[?2004$p")).toBe("");
    // a sequence that is abandoned for another one does not complete
    expect(restored("\x1b[?200\x1b[?25l")).toBe("\x1b[?25l");
  });

  it("puts every mode back on a full reset, and the cursor and cursor keys on a soft one", () => {
    expect(restored("\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[?1h\x1b[?1000h", "\x1bc")).toBe("");
    expect(restored("\x1b[?1049h\x1b[?2004h\x1b[?25l\x1b[?1h", "\x1b[!p")).toBe("\x1b[?1049h\x1b[?2004h");
    expect(restored("\x1b[?25l\x1bc\x1b[?2004h")).toBe("\x1b[?2004h");
  });

  it("can be cloned and read on without changing the original", () => {
    const tracker = new TerminalModeTracker();
    tracker.feed("\x1b[?2004h\x1b[?1");
    const copy = tracker.clone();
    copy.feed("049h\x1b[?25l");
    expect(copy.restore()).toBe("\x1b[?1049h\x1b[?25l\x1b[?2004h");
    expect(tracker.restore()).toBe("\x1b[?2004h");
    tracker.feed("h");
    expect(tracker.restore()).toBe("\x1b[?1h\x1b[?2004h");
  });
});
