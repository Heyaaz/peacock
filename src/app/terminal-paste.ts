import {
  TERMINAL_PASTE_IMAGE_EXTENSIONS,
  TERMINAL_PASTE_IMAGE_MAX_BYTES,
} from "../../shared/terminal-ipc";


const PLAIN_PATH_CHARACTER = /^[\p{L}\p{N}\p{M}_\-.,:/@%+=]$/u;

function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

export function escapeShellPath(filePath: string): string | null {
  if (filePath === "" || hasControlCharacter(filePath)) return null;
  let escaped = "";
  for (const character of filePath) {
    escaped += PLAIN_PATH_CHARACTER.test(character) ? character : `\\${character}`;
  }
  return escaped;
}

export function pathsPasteText(paths: readonly string[]): string {
  const escaped: string[] = [];
  for (const filePath of paths) {
    const path = escapeShellPath(filePath);
    if (path) escaped.push(path);
  }
  return escaped.join(" ");
}

export function droppedFilePaths(
  files: ArrayLike<File> | null | undefined,
  pathForFile: (file: File) => string,
): string[] {
  const paths: string[] = [];
  for (const file of Array.from(files ?? [])) {
    try {
      const filePath = pathForFile(file);
      if (typeof filePath === "string" && filePath !== "") paths.push(filePath);
    } catch {
    }
  }
  return paths;
}

export function dragHasFiles(dataTransfer: { readonly types: ArrayLike<string> } | null | undefined): boolean {
  return Array.from(dataTransfer?.types ?? []).includes("Files");
}

export interface ClipboardLike {
  getData(format: string): string;
  readonly items?: ArrayLike<{ readonly kind: string; readonly type: string; getAsFile(): File | null }>;
  readonly files?: ArrayLike<File>;
}

function supportedImageType(type: string): boolean {
  return Object.prototype.hasOwnProperty.call(TERMINAL_PASTE_IMAGE_EXTENSIONS, type);
}

export function clipboardImageFile(clipboard: ClipboardLike | null | undefined): File | null {
  if (!clipboard || clipboard.getData("text/plain") !== "") return null;
  for (const item of Array.from(clipboard.items ?? [])) {
    if (item.kind !== "file" || !supportedImageType(item.type)) continue;
    const file = item.getAsFile();
    if (file) return file;
  }
  for (const file of Array.from(clipboard.files ?? [])) {
    if (supportedImageType(file.type)) return file;
  }
  return null;
}

export function bracketedPasteData(text: string, bracketed: boolean): string {
  if (!bracketed) return text;
  return `\x1b[200~${text.replaceAll("\x1b", "")}\x1b[201~`;
}

export interface TerminalFileInputOptions {
  pathForFile(file: File): string;
  savePastedImage(mimeType: string, data: ArrayBuffer): Promise<string>;
  canPaste(): boolean;
  paste(text: string): void;
  focus?(): void;
  onError?(error: unknown): void;
}

export function attachTerminalFileInput(host: HTMLElement, options: TerminalFileInputOptions): () => void {
  let removed = false;
  const take = (event: Event): void => {
    event.preventDefault();
    event.stopPropagation();
  };
  const onDragEnter = (event: DragEvent): void => {
    if (dragHasFiles(event.dataTransfer)) take(event);
  };
  const onDragOver = (event: DragEvent): void => {
    if (!dragHasFiles(event.dataTransfer)) return;
    take(event);
    if (event.dataTransfer) event.dataTransfer.dropEffect = options.canPaste() ? "copy" : "none";
  };
  const onDragLeave = (event: DragEvent): void => {
    if (dragHasFiles(event.dataTransfer)) event.stopPropagation();
  };
  const onDrop = (event: DragEvent): void => {
    if (!dragHasFiles(event.dataTransfer)) return;
    take(event);
    if (!options.canPaste()) return;
    const text = pathsPasteText(droppedFilePaths(event.dataTransfer?.files, options.pathForFile));
    if (!text) {
      for (const image of Array.from(event.dataTransfer?.files ?? [])) {
        if (supportedImageType(image.type)) void pasteImage(image);
      }
      return;
    }
    options.paste(text);
    options.focus?.();
  };
  const pasteImage = async (image: File): Promise<void> => {
    try {
      if (image.size > TERMINAL_PASTE_IMAGE_MAX_BYTES) return;
      const filePath = await options.savePastedImage(image.type, await image.arrayBuffer());
      const text = pathsPasteText([filePath]);
      if (removed || !text || !options.canPaste()) return;
      options.paste(text);
      options.focus?.();
    } catch (error) {
      options.onError?.(error);
    }
  };
  const onPaste = (event: ClipboardEvent): void => {
    const image = clipboardImageFile(event.clipboardData);
    if (!image) return;
    take(event);
    if (!options.canPaste()) return;
    void pasteImage(image);
  };
  host.addEventListener("dragenter", onDragEnter, true);
  host.addEventListener("dragover", onDragOver, true);
  host.addEventListener("dragleave", onDragLeave, true);
  host.addEventListener("drop", onDrop, true);
  host.addEventListener("paste", onPaste, true);
  return () => {
    removed = true;
    host.removeEventListener("dragenter", onDragEnter, true);
    host.removeEventListener("dragover", onDragOver, true);
    host.removeEventListener("dragleave", onDragLeave, true);
    host.removeEventListener("drop", onDrop, true);
    host.removeEventListener("paste", onPaste, true);
  };
}
