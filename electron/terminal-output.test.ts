import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReplayBuffer, createOutputBatcher } from "./terminal-output.js";

describe("ReplayBuffer", () => {
  it("returns everything while it fits", () => {
    const buffer = new ReplayBuffer(16);
    buffer.push("hello ");
    buffer.push("world");
    expect(buffer.read()).toBe("hello world");
  });

  it("keeps only the tail, starting at a whole line", () => {
    const buffer = new ReplayBuffer(10);
    buffer.push("\x1b[32mdropped\x1b[0m\r\n");
    buffer.push("abc\r\n");
    buffer.push("kept\r\n");
    expect(buffer.read()).toBe("kept\r\n");
  });

  it("keeps a cut tail that has no line break to start from", () => {
    const buffer = new ReplayBuffer(4);
    buffer.push("abcdefgh");
    expect(buffer.read()).toBe("efgh");
  });

  it("stays within its limit however much arrives", () => {
    const buffer = new ReplayBuffer(1024);
    for (let index = 0; index < 10_000; index += 1) buffer.push(`line ${index}\r\n`);
    const text = buffer.read();
    expect(text.length).toBeLessThanOrEqual(1024);
    expect(text.endsWith("line 9999\r\n")).toBe(true);
    expect(text.startsWith("line ")).toBe(true);
  });

  describe("modes a cut takes with it", () => {
    it("starts a cut replay with the sequences that restore the modes the dropped output set", () => {
      const buffer = new ReplayBuffer(30);
      buffer.push("\x1b[?2004h\x1b[?25l\x1b[?1049hfirst\r\n");
      buffer.push("second line here\r\n");
      // 46 characters are over the limit already: the first line is cut, and what it set is restored
      expect(buffer.read()).toBe("\x1b[?1049h\x1b[?25l\x1b[?2004h" + "second line here\r\n");
      buffer.push("third line here!!\r\n");
      expect(buffer.read()).toBe("\x1b[?1049h\x1b[?25l\x1b[?2004h" + "third line here!!\r\n");
    });

    it("restores the modes of the part of the text the cut leaves out of a chunk", () => {
      const buffer = new ReplayBuffer(12);
      buffer.push(`\x1b[?2004h${"x".repeat(10)}\r\ntail\r\n`);
      expect(buffer.read()).toBe("\x1b[?2004htail\r\n");
    });

    it("restores nothing for a mode the dropped output turned off again", () => {
      const buffer = new ReplayBuffer(30);
      buffer.push("\x1b[?2004h\x1b[?25l\x1b[?1000h first\r\n\x1b[?2004l\x1b[?25h\x1b[?1000l\r\n");
      buffer.push("second line here\r\n");
      buffer.push("third line here!!\r\n");
      expect(buffer.read()).toBe("third line here!!\r\n");
    });

    it("does not restore a mode the kept tail sets itself", () => {
      const buffer = new ReplayBuffer(20);
      buffer.push(`${"m".repeat(30)}\r\n`);
      buffer.push("tail start\r\n\x1b[?1049hvim\r\n");
      expect(buffer.read()).toBe("\x1b[?1049hvim\r\n");
    });

    it("follows a mode sequence that two dropped chunks share", () => {
      const buffer = new ReplayBuffer(12);
      buffer.push("\x1b[?20");
      buffer.push("04h\r\n");
      buffer.push("ab\r\ncdefghij\r\n");
      expect(buffer.read()).toBe("\x1b[?2004hcdefghij\r\n");
    });

    it("adds nothing to a replay that was never cut, whatever modes it set", () => {
      const buffer = new ReplayBuffer(1024);
      buffer.push("\x1b[?2004h\x1b[?25l");
      buffer.push("prompt$ ");
      expect(buffer.read()).toBe("\x1b[?2004h\x1b[?25lprompt$ ");
    });

    it("keeps the modes of a program that ran for a long time, after much output", () => {
      const buffer = new ReplayBuffer(2048);
      buffer.push("\x1b[?1049h\x1b[?25l\x1b[?1002h\x1b[?1006h\x1b[?2004h\x1b[?1004h\x1b[?1h");
      for (let index = 0; index < 5000; index += 1) buffer.push(`frame ${index}\r\n`);
      const text = buffer.read();
      expect(text.startsWith("\x1b[?1049h\x1b[?25l\x1b[?1h\x1b[?2004h\x1b[?1004h\x1b[?1002h\x1b[?1006h")).toBe(true);
      expect(text.endsWith("frame 4999\r\n")).toBe(true);
      expect(text.length).toBeLessThanOrEqual(2048 + 80);
    });
  });
});

describe("createOutputBatcher", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends the first chunk at once, so an echo does not wait", () => {
    const send = vi.fn();
    createOutputBatcher(send, 5).push("a");
    expect(send.mock.calls).toEqual([["a"]]);
  });

  it("coalesces a burst into one send per window", () => {
    const send = vi.fn();
    const batcher = createOutputBatcher(send, 5);
    for (const chunk of ["a", "b", "c"]) batcher.push(chunk);
    expect(send.mock.calls).toEqual([["a"]]);
    vi.advanceTimersByTime(5);
    expect(send.mock.calls).toEqual([["a"], ["bc"]]);

    // Still inside the burst: the window reopened after that send.
    batcher.push("d");
    expect(send).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5);
    expect(send).toHaveBeenLastCalledWith("d");
  });

  it("goes back to sending at once after a quiet window", () => {
    const send = vi.fn();
    const batcher = createOutputBatcher(send, 5);
    batcher.push("a");
    vi.advanceTimersByTime(5);
    batcher.push("b");
    expect(send.mock.calls).toEqual([["a"], ["b"]]);
  });

  it("flushes what is waiting on request and drops it on discard", () => {
    const send = vi.fn();
    const batcher = createOutputBatcher(send, 5);
    batcher.push("a");
    batcher.push("b");
    batcher.flush();
    expect(send).toHaveBeenLastCalledWith("b");

    batcher.push("c");
    batcher.push("d");
    batcher.discard();
    vi.advanceTimersByTime(50);
    expect(send).toHaveBeenCalledTimes(3);
    expect(send).toHaveBeenLastCalledWith("c");
  });
});
