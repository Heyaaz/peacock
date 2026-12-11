import { describe, expect, it } from "vitest";
import {
  TERMINAL_FONTS,
  TERMINAL_NEWLINE_SEQUENCE,
  TERMINAL_OPTIONS,
  optionMetaSequence,
  terminalKeyAction,
} from "./terminal-ghostty";

const press = (
  key: string,
  modifiers: { meta?: boolean; alt?: boolean; ctrl?: boolean; shift?: boolean; composing?: boolean; keyCode?: number } = {},
) =>
  terminalKeyAction({
    key,
    metaKey: Boolean(modifiers.meta),
    altKey: Boolean(modifiers.alt),
    ctrlKey: Boolean(modifiers.ctrl),
    shiftKey: Boolean(modifiers.shift),
    ...(modifiers.composing === undefined ? {} : { isComposing: modifiers.composing }),
    ...(modifiers.keyCode === undefined ? {} : { keyCode: modifiers.keyCode }),
  });

describe("terminal keys", () => {
  it("moves and deletes the way Ghostty's macOS defaults do", () => {
    expect(press("ArrowLeft", { meta: true })).toEqual({ kind: "send", data: "\x01" });
    expect(press("ArrowRight", { meta: true })).toEqual({ kind: "send", data: "\x05" });
    expect(press("Backspace", { meta: true })).toEqual({ kind: "send", data: "\x15" });
    expect(press("ArrowLeft", { alt: true })).toEqual({ kind: "send", data: "\x1bb" });
    expect(press("ArrowRight", { alt: true })).toEqual({ kind: "send", data: "\x1bf" });
  });

  it("clears, selects, finds, and zooms on Command shortcuts", () => {
    expect(press("k", { meta: true })).toEqual({ kind: "clear" });
    expect(press("a", { meta: true })).toEqual({ kind: "selectAll" });
    expect(press("f", { meta: true })).toEqual({ kind: "find" });
    expect(press("=", { meta: true })).toEqual({ kind: "zoomIn" });
    expect(press("+", { meta: true, shift: true })).toEqual({ kind: "zoomIn" });
    expect(press("-", { meta: true })).toEqual({ kind: "zoomOut" });
    expect(press("0", { meta: true })).toEqual({ kind: "zoomReset" });
  });

  it("sends Escape and Return for Shift+Enter, the newline Claude Code and zsh take", () => {
    expect(press("Enter", { shift: true })).toEqual({ kind: "send", data: "\x1b\r" });
    expect(press("Enter", { shift: true })?.kind === "send" && TERMINAL_NEWLINE_SEQUENCE).toBe("\x1b\r");
  });

  it("leaves Enter to the emulator without Shift or with another modifier", () => {
    expect(press("Enter")).toBeNull();
    expect(press("Enter", { shift: true, ctrl: true })).toBeNull();
    expect(press("Enter", { shift: true, alt: true })).toBeNull();
    expect(press("Enter", { shift: true, meta: true })).toBeNull();
    expect(press("Enter", { meta: true })).toBeNull();
  });

  it("does not turn the Enter of an IME composition into a newline", () => {
    expect(press("Enter", { shift: true, composing: true })).toBeNull();
    expect(press("Enter", { shift: true, keyCode: 229 })).toBeNull();
    expect(press("Enter", { shift: true, composing: false, keyCode: 13 })).toEqual({
      kind: "send",
      data: "\x1b\r",
    });
    // the rest of the mappings do not depend on composition state
    expect(press("ArrowLeft", { meta: true, composing: true })).toEqual({ kind: "send", data: "\x01" });
  });

  it("leaves typing, copy, paste, and other combinations to the emulator", () => {
    expect(press("a")).toBeNull();
    expect(press("한")).toBeNull();
    expect(press("c", { meta: true })).toBeNull();
    expect(press("v", { meta: true })).toBeNull();
    expect(press("ArrowLeft")).toBeNull();
    expect(press("ArrowLeft", { meta: true, shift: true })).toBeNull();
    expect(press("a", { ctrl: true })).toBeNull();
  });
});

describe("terminal font and Option keys", () => {
  it("measures and draws in 14px, which the unzoomed terminal host shows as large as 13px was in the zoomed shell", () => {
    expect(TERMINAL_OPTIONS.fontSize).toBe(14);
    for (const [font] of TERMINAL_FONTS) expect(font).toMatch(/\b14px\b/u);
    expect(TERMINAL_FONTS.some(([font]) => font.includes("13px"))).toBe(false);
  });

  it("reads Option as Meta in xterm", () => {
    expect(TERMINAL_OPTIONS.macOptionIsMeta).toBe(true);
  });
});

describe("optionMetaSequence", () => {
  const option = (
    code: string,
    modifiers: { shift?: boolean; meta?: boolean; ctrl?: boolean; alt?: boolean; composing?: boolean; keyCode?: number } = {},
  ) =>
    optionMetaSequence({
      code,
      altKey: modifiers.alt ?? true,
      metaKey: Boolean(modifiers.meta),
      ctrlKey: Boolean(modifiers.ctrl),
      shiftKey: Boolean(modifiers.shift),
      ...(modifiers.composing === undefined ? {} : { isComposing: modifiers.composing }),
      ...(modifiers.keyCode === undefined ? {} : { keyCode: modifiers.keyCode }),
    });

  it("is Escape and the letter of the physical key, whatever Option made of it on a Mac", () => {
    expect(option("KeyB")).toBe("\x1bb");
    expect(option("KeyF")).toBe("\x1bf");
    expect(option("KeyD")).toBe("\x1bd");
    expect(option("KeyB", { shift: true })).toBe("\x1bB");
  });

  it("takes digits and unshifted punctuation by their keys, too", () => {
    expect(option("Digit1")).toBe("\x1b1");
    expect(option("Period")).toBe("\x1b.");
    expect(option("Minus")).toBe("\x1b-");
    expect(option("Backslash")).toBe("\x1b\\");
    expect(option("Backquote")).toBe("\x1b`");
    // what Shift makes of those keys depends on the layout
    expect(option("Digit1", { shift: true })).toBeNull();
    expect(option("Period", { shift: true })).toBeNull();
  });

  it("is nothing without Option, with another modifier, in a composition, or for any other key", () => {
    expect(option("KeyB", { alt: false })).toBeNull();
    expect(option("KeyB", { meta: true })).toBeNull();
    expect(option("KeyB", { ctrl: true })).toBeNull();
    expect(option("KeyB", { composing: true })).toBeNull();
    expect(option("KeyB", { keyCode: 229 })).toBeNull();
    expect(option("ArrowLeft")).toBeNull();
    expect(option("Enter")).toBeNull();
    expect(option("Space")).toBeNull();
    expect(option("")).toBeNull();
  });
});
