import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  TERMINAL_PASTE_IMAGE_EXTENSIONS,
  TERMINAL_PASTE_IMAGE_MAX_BYTES,
} from "../shared/terminal-ipc.js";

/** Where a terminal paste puts its images, inside the system temporary folder. */
export const TERMINAL_PASTE_DIRECTORY_NAME = "peacock-paste";

export interface PastedImageOptions {
  /** The folder the file goes in; `peacock-paste` inside the temporary folder when unset. */
  directory?: string;
  now?: () => Date;
}

function imageExtension(mimeType: unknown): string {
  if (
    typeof mimeType !== "string" ||
    !Object.prototype.hasOwnProperty.call(TERMINAL_PASTE_IMAGE_EXTENSIONS, mimeType)
  )
    throw new Error("Pasted image type is not supported");
  return TERMINAL_PASTE_IMAGE_EXTENSIONS[mimeType]!;
}

function imageBytes(data: unknown): Uint8Array {
  if (Object.prototype.toString.call(data) === "[object ArrayBuffer]") {
    const buffer = data as ArrayBuffer;
    if (buffer.byteLength > TERMINAL_PASTE_IMAGE_MAX_BYTES) throw new Error("Pasted image is too large");
    return new Uint8Array(buffer);
  }
  if (ArrayBuffer.isView(data)) {
    if (data.byteLength > TERMINAL_PASTE_IMAGE_MAX_BYTES) throw new Error("Pasted image is too large");
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new Error("Pasted image data is invalid");
}

/**
 * Writes a clipboard image to a new file in the temporary folder and resolves its absolute path.
 * A terminal agent (Claude Code) attaches an image when a path to one is pasted into it. The
 * type and size come from the renderer, so both are checked here, before anything is written.
 */
export async function savePastedTerminalImage(
  mimeType: unknown,
  data: unknown,
  options: PastedImageOptions = {},
): Promise<string> {
  const extension = imageExtension(mimeType);
  const bytes = imageBytes(data);
  if (bytes.byteLength === 0) throw new Error("Pasted image is empty");
  const directory = options.directory ?? path.join(tmpdir(), TERMINAL_PASTE_DIRECTORY_NAME);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const stamp = (options.now?.() ?? new Date()).toISOString().replace(/\D/gu, "");
  const filePath = path.join(directory, `paste-${stamp}-${randomBytes(4).toString("hex")}.${extension}`);
  // "wx" never writes over, or through a link at, a path that already exists.
  await writeFile(filePath, bytes, { flag: "wx", mode: 0o600 });
  return filePath;
}
