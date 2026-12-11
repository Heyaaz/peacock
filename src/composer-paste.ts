/**
 * What a paste into the composer does, as rules without a DOM.
 *
 * The thresholds and the claim rule follow OpenBot (MIT, CopilotKit/openbot):
 * app/src/components/channels/composer/pasted-text.ts (a long paste becomes a tile that puts the
 * text back when pressed) and shared/attachments.ts shouldClaimPaste (text wins over a file when the
 * clipboard carries both). The code is written for this app; see THIRD_PARTY_NOTICES.md.
 */

/** A paste longer than this is held as a tile instead of being typed into the box. */
export const PASTE_TILE_THRESHOLD = 4_000;
/** Tiles one draft can hold. Past it a long paste is typed, as before, rather than refused. */
export const MAX_PASTED_TEXTS = 5;

/** One long paste kept apart from the typed text until the message is sent. */
export interface PastedText {
  id: string;
  text: string;
}

export type PasteAction =
  /** Leave the paste to the textarea. */
  | { type: "type" }
  /** Hold the text as a tile. */
  | { type: "tile"; text: string }
  /** Attach the files the clipboard carries, the way a drop does. */
  | { type: "attach"; files: File[] };

/** The text a paste is kept as: the line endings a textarea would have given it. */
export function pastedTextBody(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n");
}

/** Whether a paste of `text` becomes a tile, given the tiles the draft already holds. */
export function pasteBecomesTile(text: string, tiles: number): boolean {
  if (tiles >= MAX_PASTED_TEXTS) return false;
  if (text.length <= PASTE_TILE_THRESHOLD) return false;
  // Whitespace alone is nothing to hold.
  return text.trim().length > 0;
}

/**
 * Whether the text that came with a pasted file is only that file's name.
 *
 * Finder puts the name of a copied file on the clipboard as text beside the file itself, so the text
 * there is a label for the file rather than something the person copied.
 */
export function textIsOnlyFileNames(text: string, names: readonly string[]): boolean {
  const lines = text
    .split(/\r\n?|\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 && lines.every((line) => names.includes(line));
}

/**
 * Whether files on the clipboard are what was pasted, rather than a companion of its text.
 *
 * Text wins whenever the clipboard carries any: copying a cell from a spreadsheet puts an image of it
 * and its text on the clipboard, and attaching the picture would type nothing. The exceptions are a
 * clipboard with no text, one whose text is only the file names, and one whose text is a single link
 * beside images (an image copied out of a web page carries its address).
 */
export function pasteClaimsFiles(text: string, files: readonly File[]): boolean {
  if (files.length === 0) return false;
  const body = text.trim();
  if (body.length === 0) return true;
  if (textIsOnlyFileNames(body, files.map((file) => file.name))) return true;
  return /^https?:\/\/\S+$/u.test(body) && files.every((file) => file.type.startsWith("image/"));
}

export function decidePaste(input: {
  text: string;
  files: readonly File[];
  /** Tiles the draft already holds. */
  tiles: number;
}): PasteAction {
  if (pasteBecomesTile(input.text, input.tiles))
    return { type: "tile", text: pastedTextBody(input.text) };
  if (pasteClaimsFiles(input.text, input.files)) return { type: "attach", files: [...input.files] };
  return { type: "type" };
}

/** The files a paste event carries, from the list or, failing that, from its items. */
export function clipboardFiles(clipboard: {
  files?: ArrayLike<File> | null;
  items?: ArrayLike<{ kind: string; getAsFile(): File | null }> | null;
}): File[] {
  const listed = Array.from(clipboard.files ?? []);
  if (listed.length > 0) return listed;
  return Array.from(clipboard.items ?? []).flatMap((item) => {
    const file = item.kind === "file" ? item.getAsFile() : null;
    return file ? [file] : [];
  });
}

/** The first words of a paste, for the tooltip of its tile. */
export function pastedTextPreview(text: string, limit = 160): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1).trimEnd()}…`;
}

export function pastedTextStats(text: string): { lines: number; characters: number } {
  return { lines: text.split("\n").length, characters: text.length };
}

/**
 * The message a draft sends: the typed words, then each held paste, one blank line apart. That is
 * what typing the paste into the box would have sent, so the agent reads all of it either way.
 */
export function withPastedTexts(typed: string, pastes: readonly PastedText[]): string {
  return [typed.trim(), ...pastes.map((paste) => paste.text.replace(/\s+$/u, ""))]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

/** The box's text after a tile is pressed: what was there, then the paste on a line of its own. */
export function textWithRestoredPaste(value: string, pasted: string): string {
  if (value.length === 0) return pasted;
  return value.endsWith("\n") ? `${value}${pasted}` : `${value}\n${pasted}`;
}
