/**
 * Terminal defaults taken from Ghostty, as `ghostty +show-config --default` and
 * `ghostty +list-keybinds --default` report them on macOS.
 */

export const TERMINAL_OPTIONS = {
  cursorBlink: true,
  cursorStyle: "block",
  fontFamily: '"Gajae Terminal Mono", Menlo, "Gajae Terminal Symbols", monospace',
  // The app shell is zoomed (`.app-shell`), and the terminal host undoes that zoom so the mouse maps to
  // cells (see `.terminal-pane__host`). 14px here shows as large as 13px did inside the 1.1 zoom.
  fontSize: 14,
  lineHeight: 1,
  drawBoldTextInBrightColors: false,
  scrollback: 10_000,
  macOptionClickForcesSelection: true,
  // Option+B/F and the like are Meta (ESC-prefixed) keys, as in Ghostty's `macos-option-as-alt`.
  macOptionIsMeta: true,
} as const;

/** The fonts a terminal has to measure its cells with. */
export const TERMINAL_FONTS: ReadonlyArray<readonly [font: string, sample?: string]> = [
  ['14px "Gajae Terminal Mono"'],
  ['bold 14px "Gajae Terminal Mono"'],
  ['14px "Gajae Terminal Symbols"', "󰆍"],
];

/** The punctuation keys that Option turns into Meta + the key's own character, by physical key. */
const META_PUNCTUATION: ReadonlyMap<string, string> = new Map([
  ["Minus", "-"],
  ["Equal", "="],
  ["BracketLeft", "["],
  ["BracketRight", "]"],
  ["Backslash", "\\"],
  ["Semicolon", ";"],
  ["Quote", "'"],
  ["Comma", ","],
  ["Period", "."],
  ["Slash", "/"],
  ["Backquote", "`"],
]);

/**
 * Option as Meta, for an emulator that reads the typed character: on a Mac, Option+B types "∫", so
 * what reaches the terminal is ESC and "∫", and a shell's `backward-word` is never run. Meta is ESC and
 * the key's own character, which the physical key (`code`) names whatever the layout or input source
 * (Korean 2-set included) made of it. Null for anything else, composition included.
 */
export function optionMetaSequence(
  event: Pick<KeyboardEvent, "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "code"> &
    Partial<Pick<KeyboardEvent, "isComposing" | "keyCode">>,
): string | null {
  if (!event.altKey || event.metaKey || event.ctrlKey) return null;
  if (event.isComposing || event.keyCode === 229) return null;
  const letter = /^Key([A-Z])$/u.exec(event.code);
  if (letter) return `\x1b${event.shiftKey ? letter[1] : letter[1]!.toLowerCase()}`;
  // what Shift makes of a digit or a punctuation key depends on the layout
  if (event.shiftKey) return null;
  const digit = /^Digit([0-9])$/u.exec(event.code);
  if (digit) return `\x1b${digit[1]}`;
  const punctuation = META_PUNCTUATION.get(event.code);
  return punctuation === undefined ? null : `\x1b${punctuation}`;
}

export type TerminalKeyAction =
  | { kind: "send"; data: string }
  | { kind: "clear" }
  | { kind: "selectAll" }
  | { kind: "find" }
  | { kind: "zoomIn" }
  | { kind: "zoomOut" }
  | { kind: "zoomReset" };

/**
 * Escape then carriage return. Claude Code reads it as a newline (VS Code's `/terminal-setup`
 * binds Shift+Enter to it), and zsh's default bindings take it as a line break inside the line.
 */
export const TERMINAL_NEWLINE_SEQUENCE = "\x1b\r";

/** What a key press means beyond what the emulator does with it, or null for nothing extra. */
export function terminalKeyAction(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "altKey" | "ctrlKey" | "shiftKey"> &
    Partial<Pick<KeyboardEvent, "isComposing" | "keyCode">>,
): TerminalKeyAction | null {
  if (event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    // An Enter during an IME composition (keyCode 229 is the browsers' mark for one) belongs to the IME.
    if (event.isComposing || event.keyCode === 229) return null;
    return { kind: "send", data: TERMINAL_NEWLINE_SEQUENCE };
  }
  if (event.metaKey && !event.ctrlKey && !event.altKey) {
    if (event.key === "+" || (event.key === "=" && !event.shiftKey)) return { kind: "zoomIn" };
    if (event.key === "-" && !event.shiftKey) return { kind: "zoomOut" };
  }
  if (event.ctrlKey || event.shiftKey) return null;
  if (event.metaKey && !event.altKey) {
    switch (event.key) {
      case "ArrowLeft":
        return { kind: "send", data: "\x01" };
      case "ArrowRight":
        return { kind: "send", data: "\x05" };
      case "Backspace":
        return { kind: "send", data: "\x15" };
      case "k":
        return { kind: "clear" };
      case "a":
        return { kind: "selectAll" };
      case "f":
        return { kind: "find" };
      case "0":
        return { kind: "zoomReset" };
      default:
        return null;
    }
  }
  if (event.altKey && !event.metaKey) {
    if (event.key === "ArrowLeft") return { kind: "send", data: "\x1bb" };
    if (event.key === "ArrowRight") return { kind: "send", data: "\x1bf" };
  }
  return null;
}
