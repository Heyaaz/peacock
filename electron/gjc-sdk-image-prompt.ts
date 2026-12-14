import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { SdkCliError } from "./gjc-sdk-cli.js";
import { openRelay, RelayRefusal, type RelayTransport } from "./gjc-sdk-relay.js";

export interface UploadImage {
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  bytes: Buffer;
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const CHUNK_BYTES = 96 * 1024;

export async function readUploadImages(
  images: ReadonlyArray<{ nativePath?: string }>,
): Promise<UploadImage[] | undefined> {
  if (images.length === 0) return undefined;
  const read: UploadImage[] = [];
  for (const image of images) {
    if (!image.nativePath) return undefined;
    let bytes: Buffer;
    try {
      bytes = await readFile(image.nativePath);
    } catch {
      return undefined;
    }
    const mimeType = imageMimeType(bytes);
    if (!mimeType || bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return undefined;
    read.push({ mimeType, bytes });
  }
  return read;
}

function imageMimeType(bytes: Buffer): UploadImage["mimeType"] | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.subarray(0, 4).toString("latin1") === "GIF8") return "image/gif";
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP")
    return "image/webp";
  return undefined;
}

export class ImagePromptNotSentError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
    this.name = "ImagePromptNotSentError";
  }
}

export async function promptWithImages(
  transport: RelayTransport,
  sessionId: string,
  prompt: { text: string; clientRef: string; images: readonly UploadImage[] },
): Promise<{ turnId?: string }> {
  const relay = openRelay(transport, sessionId);
  let promptSent = false;
  try {
    await relay.ready;
    const staged: Array<{ id: string }> = [];
    for (const image of prompt.images) {
      const begun = await relay.control("turn.image.begin", {
        mimeType: image.mimeType,
        byteLength: image.bytes.length,
        sha256: createHash("sha256").update(image.bytes).digest("hex"),
      });
      const id = typeof begun.id === "string" ? begun.id : "";
      if (!id) throw new ImagePromptNotSentError("GJC did not open an image upload");
      let sequence = typeof begun.nextSequence === "number" ? begun.nextSequence : 0;
      for (let at = 0; at < image.bytes.length; at += CHUNK_BYTES) {
        const appended = await relay.control("turn.image.append", {
          id,
          sequence,
          data: image.bytes.subarray(at, at + CHUNK_BYTES).toString("base64"),
        });
        sequence = typeof appended.nextSequence === "number" ? appended.nextSequence : sequence + 1;
      }
      await relay.control("turn.image.finish", { id });
      staged.push({ id });
    }
    promptSent = true;
    const accepted = await relay.control("turn.prompt", {
      text: prompt.text,
      clientRef: prompt.clientRef,
      stagedImages: staged,
    });
    return typeof accepted.turnId === "string" ? { turnId: accepted.turnId } : {};
  } catch (error) {
    if (error instanceof RelayRefusal) throw new ImagePromptNotSentError(error.message, error.code);
    if (!promptSent) {
      throw error instanceof ImagePromptNotSentError
        ? error
        : new ImagePromptNotSentError(error instanceof Error ? error.message : String(error));
    }
    throw new SdkCliError(
      "uncertain_after_send",
      "The image prompt was sent but its outcome is uncertain",
    );
  } finally {
    relay.close();
  }
}
