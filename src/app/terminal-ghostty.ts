
export const TERMINAL_OPTIONS = {
  cursorBlink: true,
  cursorStyle: "block",
  fontFamily: '"Gajae Terminal Mono", Menlo, "Gajae Terminal Symbols", monospace',
  fontSize: 13,
  lineHeight: 1,
  drawBoldTextInBrightColors: false,
  scrollback: 10_000,
  macOptionClickForcesSelection: true,
  macOptionIsMeta: true,
} as const;

export const TERMINAL_TEXT_FONTS: ReadonlyArray<readonly [font: string, sample?: string]> = [
  [`${TERMINAL_OPTIONS.fontSize}px "Gajae Terminal Mono"`],
  [`bold ${TERMINAL_OPTIONS.fontSize}px "Gajae Terminal Mono"`],
];

export const TERMINAL_FONTS: ReadonlyArray<readonly [font: string, sample?: string]> = [
  ...TERMINAL_TEXT_FONTS,
  [`${TERMINAL_OPTIONS.fontSize}px "Gajae Terminal Symbols"`, "󰆍"],
];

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

export function optionMetaSequence(
  event: Pick<KeyboardEvent, "altKey" | "metaKey" | "ctrlKey" | "shiftKey" | "code"> &
    Partial<Pick<KeyboardEvent, "isComposing" | "keyCode">>,
): string | null {
  if (!event.altKey || event.metaKey || event.ctrlKey) return null;
  if (event.isComposing || event.keyCode === 229) return null;
  const letter = /^Key([A-Z])$/u.exec(event.code);
  if (letter) return `\x1b${event.shiftKey ? letter[1] : letter[1]!.toLowerCase()}`;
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

export const TERMINAL_NEWLINE_SEQUENCE = "\x1b\r";

export function terminalKeyAction(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "altKey" | "ctrlKey" | "shiftKey"> &
    Partial<Pick<KeyboardEvent, "isComposing" | "keyCode">>,
): TerminalKeyAction | null {
  if (event.key === "Enter" && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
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
