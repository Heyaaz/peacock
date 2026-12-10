import type { FileAttachment, ImageAttachment } from "../shared/agent-contract";
import { t } from "./i18n";

/**
 * How a batch of files becomes attachments, one file at a time, so that each refusal has its own
 * reason. The old path prepared the whole batch in one call and reported whichever failure came
 * first for all of it, and the cap quietly cut the rest.
 *
 * The idea (a line per refused file, the cap counted as a refusal too) follows OpenBot (MIT,
 * CopilotKit/openbot): app/src/components/channels/composer/rejected-files.tsx and
 * lib/channels/attachments.ts. The code is written for this app; see THIRD_PARTY_NOTICES.md.
 */

export const MAX_MESSAGE_IMAGES = 6;
export const MAX_MESSAGE_FILES = 5;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
export const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export type AttachKind = "image" | "file";

/** One file that did not become an attachment, and why. */
export interface RejectedFile {
  /**
   * Not the name: two files with one name (a `screenshot.png` from two folders) are an ordinary
   * drop, and each must keep its own line.
   */
  id: string;
  name: string;
  reason: string;
}

export function attachmentLimit(kind: AttachKind): number {
  return kind === "image" ? MAX_MESSAGE_IMAGES : MAX_MESSAGE_FILES;
}

export function limitReason(kind: AttachKind): string {
  return kind === "image"
    ? t`메시지당 이미지는 최대 ${MAX_MESSAGE_IMAGES}장이라 추가하지 못했습니다`
    : t`메시지당 파일은 최대 ${MAX_MESSAGE_FILES}개라 추가하지 못했습니다`;
}

/**
 * Why a file cannot be attached from what the file itself says, or undefined when it can.
 * Reading it can still fail afterwards; that is reported by `unreadableReason`.
 */
export function screenAttachment(
  file: { type: string; size: number },
  kind: AttachKind,
): string | undefined {
  if (kind === "image" && !IMAGE_MIME_TYPES.has(file.type))
    return t("지원하지 않는 형식입니다. PNG, JPEG, WebP, GIF만 첨부할 수 있습니다.");
  if (kind === "image" && file.size > MAX_IMAGE_BYTES)
    return t("10 MiB를 넘어 첨부할 수 없습니다.");
  if (kind === "file" && file.size > MAX_FILE_BYTES)
    return t("25 MiB를 넘어 첨부할 수 없습니다.");
  return undefined;
}

/** The host refuses without saying more, so this is as precise as the app can be. */
export function unreadableReason(kind: AttachKind): string {
  return kind === "image"
    ? t("이미지를 읽지 못했습니다. 이동·삭제됐거나 읽는 중 바뀌었을 수 있습니다.")
    : t("파일을 읽지 못했습니다. 폴더이거나 이동·삭제됐을 수 있습니다.");
}

/** Why an attachment the last page held is not back: it cannot be leased again, or its file is gone. */
export function reattachReason(cause: "lost" | "gone"): string {
  return cause === "gone"
    ? t("파일을 찾지 못했습니다. 다시 첨부하세요.")
    : t("앱을 다시 시작하거나 새로 고친 뒤에는 되살릴 수 없습니다. 다시 첨부하세요.");
}

/** What the batch is told about the files kept out, one line each, in the order they arrived. */
export function rejection(name: string, reason: string): RejectedFile {
  return { id: `rejected-${crypto.randomUUID()}`, name, reason };
}

/**
 * Join prepared attachments to the ones a draft already holds, up to `limit`, and say which were
 * left out so the caller can name them and give their leases back.
 */
export function mergeWithinLimit<T>(
  current: readonly T[],
  prepared: readonly T[],
  limit: number,
): { merged: T[]; dropped: T[] } {
  const merged = [...current, ...prepared].slice(0, limit);
  return { merged, dropped: prepared.filter((item) => !merged.includes(item)) };
}

export interface AttachmentBridge {
  isNativeFile(file: File): boolean;
  prepareImages(files: File[]): Promise<ImageAttachment[]>;
  prepareFiles(files: File[]): Promise<FileAttachment[]>;
}

export interface Intake {
  images: ImageAttachment[];
  files: FileAttachment[];
  rejected: RejectedFile[];
}

/**
 * Prepare each file of a drop, paste or pick on its own.
 *
 * A refused file never takes another down with it: it is listed with its reason and the rest are
 * attached. `room` is how many more of each kind the message can take, so files past it are listed
 * as left out instead of being cut after the fact.
 */
export async function prepareIntake(input: {
  files: readonly File[];
  room: { images: number; files: number };
  /** Without the desktop bridge (a remote device) an image is read in and a file cannot be attached. */
  bridge: AttachmentBridge | undefined;
  inlineImage: (file: File) => Promise<ImageAttachment>;
  /** Fixes the kind of every file, for a picker that only offers one; by default the file's type decides. */
  kind?: AttachKind;
}): Promise<Intake> {
  const intake: Intake = { images: [], files: [], rejected: [] };
  const room = { ...input.room };
  for (const file of input.files) {
    const kind: AttachKind = input.kind ?? (file.type.startsWith("image/") ? "image" : "file");
    const refuse = (reason: string): void => {
      intake.rejected.push(rejection(file.name, reason));
    };
    const screened = screenAttachment(file, kind);
    if (screened) {
      refuse(screened);
      continue;
    }
    const slot = kind === "image" ? "images" : "files";
    if (room[slot] <= 0) {
      refuse(limitReason(kind));
      continue;
    }
    try {
      if (kind === "image") {
        const prepared =
          input.bridge && input.bridge.isNativeFile(file)
            ? await input.bridge.prepareImages([file])
            : [await input.inlineImage(file)];
        intake.images.push(...prepared);
        room.images -= prepared.length;
      } else if (!input.bridge) {
        refuse(t("원격 연결에서는 파일 첨부를 지원하지 않습니다. 이미지를 사용해 주세요."));
      } else if (!input.bridge.isNativeFile(file)) {
        refuse(t("디스크의 파일이 아니라 첨부할 수 없습니다. 파일을 끌어다 놓거나 파일 첨부 버튼을 사용해 주세요."));
      } else {
        const prepared = await input.bridge.prepareFiles([file]);
        intake.files.push(...prepared);
        room.files -= prepared.length;
      }
    } catch {
      refuse(unreadableReason(kind));
    }
  }
  return intake;
}

/** How many of each kind a draft can still take, counting what is already on its way in. */
export function attachmentRoom(
  held: { images: number; files: number },
  inFlight: { images: number; files: number },
): { images: number; files: number } {
  return {
    images: Math.max(0, MAX_MESSAGE_IMAGES - held.images - inFlight.images),
    files: Math.max(0, MAX_MESSAGE_FILES - held.files - inFlight.files),
  };
}
