const OPENING = "user\nThe following is a <SYSTEM_MESSAGE> not actually sent by the user.";
const CLOSING = "\n</SYSTEM_MESSAGE>";

function startsWord(text: string, at: number): boolean {
  return at === 0 || /\s/.test(text[at - 1]!);
}

function openingAt(text: string): number {
  let at = text.indexOf(OPENING);
  while (at > 0 && !startsWord(text, at)) at = text.indexOf(OPENING, at + 1);
  return at;
}

function unfinishedOpeningAt(text: string): number {
  for (let at = Math.max(0, text.length - OPENING.length + 1); at < text.length; at += 1) {
    if (startsWord(text, at) && OPENING.startsWith(text.slice(at))) return at;
  }
  return text.length;
}

export function withoutInventedSystemMessages(text: string, streaming = false): string {
  let shown = "";
  let rest = text;
  for (let at = openingAt(rest); at >= 0; at = openingAt(rest)) {
    shown += rest.slice(0, at);
    const end = rest.indexOf(CLOSING, at + OPENING.length);
    if (end < 0) return shown;
    rest = rest.slice(end + CLOSING.length);
  }
  return shown + (streaming ? rest.slice(0, unfinishedOpeningAt(rest)) : rest);
}
