/**
 * What a paste into the composer does, as rules without a DOM.
 *
 * The thresholds and the claim rule follow OpenBot (MIT, CopilotKit/openbot):
 * app/src/components/channels/composer/pasted-text.ts (a long paste becomes a tile that puts the
 * text back when pressed) and shared/attachments.ts shouldClaimPaste (text wins over a file when the
 * clipboard carries both). The code is written for this app; see THIRD_PARTY_NOTICES.md.
 */

export const PASTE_TILE_THRESHOLD = 4_000;
export const MAX_PASTED_TEXTS = 5;

export interface PastedText {
  id: string;
  text: string;
}

export type PasteAction =
  | { type: "type" }
  | { type: "tile"; text: string }
  | { type: "attach"; files: File[] };

export function pastedTextBody(raw: string): string {
  return raw.replace(/\r\n?/gu, "\n");
}

export function pasteBecomesTile(text: string, tiles: number): boolean {
  if (tiles >= MAX_PASTED_TEXTS) return false;
  if (text.length <= PASTE_TILE_THRESHOLD) return false;
  return text.trim().length > 0;
}

export function textIsOnlyFileNames(text: string, names: readonly string[]): boolean {
  const lines = text
    .split(/\r\n?|\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.length > 0 && lines.every((line) => names.includes(line));
}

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
  tiles: number;
}): PasteAction {
  if (pasteBecomesTile(input.text, input.tiles))
    return { type: "tile", text: pastedTextBody(input.text) };
  if (pasteClaimsFiles(input.text, input.files)) return { type: "attach", files: [...input.files] };
  return { type: "type" };
}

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

export function pastedTextPreview(text: string, limit = 160): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1).trimEnd()}…`;
}

export function pastedTextStats(text: string): { lines: number; characters: number } {
  return { lines: text.split("\n").length, characters: text.length };
}

export function withPastedTexts(typed: string, pastes: readonly PastedText[]): string {
  return [typed.trim(), ...pastes.map((paste) => paste.text.replace(/\s+$/u, ""))]
    .filter((part) => part.length > 0)
    .join("\n\n");
}

export function textWithRestoredPaste(value: string, pasted: string): string {
  if (value.length === 0) return pasted;
  return value.endsWith("\n") ? `${value}${pasted}` : `${value}\n${pasted}`;
}
