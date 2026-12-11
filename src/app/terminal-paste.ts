import {
  TERMINAL_PASTE_IMAGE_EXTENSIONS,
  TERMINAL_PASTE_IMAGE_MAX_BYTES,
} from "../../shared/terminal-ipc";

/**
 * Files into a terminal: a file dropped on it, or an image on the clipboard, goes in as a path
 * the way Ghostty and iTerm do it. Claude Code attaches a pasted path to an image file as an image.
 */

/** Characters a shell reads as themselves anywhere in a word. Everything else gets a backslash. */
const PLAIN_PATH_CHARACTER = /^[\p{L}\p{N}\p{M}_\-.,:/@%+=]$/u;

/** C0 and C1 control characters and DEL: Enter, Tab, Escape and the like. */
function hasControlCharacter(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

/**
 * A path for a shell prompt, with a backslash before every character the shell would not take
 * literally (spaces, quotes, `$`, `&`, parentheses...), as Ghostty does for a dropped file.
 * A path with a control character (a newline in the name) is null: neither a backslash nor quotes
 * keep a line break from being typed as Enter, and it would run what follows.
 */
export function escapeShellPath(filePath: string): string | null {
  if (filePath === "" || hasControlCharacter(filePath)) return null;
  let escaped = "";
  for (const character of filePath) {
    escaped += PLAIN_PATH_CHARACTER.test(character) ? character : `\\${character}`;
  }
  return escaped;
}

/** The text to paste for these paths: each escaped, separated by a space. "" when none can be pasted. */
export function pathsPasteText(paths: readonly string[]): string {
  const escaped: string[] = [];
  for (const filePath of paths) {
    const path = escapeShellPath(filePath);
    if (path) escaped.push(path);
  }
  return escaped.join(" ");
}

/** The paths of dropped files. A file with no local path (the bridge says "" or throws) is left out. */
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
      // not a file the host can name
    }
  }
  return paths;
}

/** Whether a drag carries files (as opposed to text or a link). */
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

/**
 * The image on a clipboard that holds an image and no text, or null. A clipboard with text is
 * a text paste, whatever else it holds; one with an image type the terminal cannot take is left alone.
 */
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

/**
 * Text as a paste: wrapped in bracketed-paste markers when the program asked for them, with ESC
 * left out so the text cannot end the paste early and run as typed commands.
 */
export function bracketedPasteData(text: string, bracketed: boolean): string {
  if (!bracketed) return text;
  return `\x1b[200~${text.replaceAll("\x1b", "")}\x1b[201~`;
}

export interface TerminalFileInputOptions {
  /** The local path of a dropped file, "" when it has none. */
  pathForFile(file: File): string;
  /** Saves a clipboard image and resolves the path of the file it went to. */
  savePastedImage(mimeType: string, data: ArrayBuffer): Promise<string>;
  /** Whether a local path can go in now: the shell is running, on this computer. */
  canPaste(): boolean;
  /** Pastes text the way the emulator does, bracketed when the program wants it. */
  paste(text: string): void;
  focus?(): void;
  onError?(error: unknown): void;
}

/**
 * Takes files dropped on the terminal and images pasted into it, and keeps them from the rest of
 * the app: the app shell's own drop target would attach a dropped file to the chat composer.
 * Listens in the capture phase on the host so nothing inside it, or above it, sees those events.
 * Returns what removes the listeners.
 */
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
    // the app shell counts enters and leaves, and has not been told about the enters
    if (dragHasFiles(event.dataTransfer)) event.stopPropagation();
  };
  const onDrop = (event: DragEvent): void => {
    if (!dragHasFiles(event.dataTransfer)) return;
    take(event);
    if (!options.canPaste()) return;
    const text = pathsPasteText(droppedFilePaths(event.dataTransfer?.files, options.pathForFile));
    if (!text) return;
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
