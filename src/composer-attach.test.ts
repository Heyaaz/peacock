import { describe, expect, it, vi } from "vitest";
import type { FileAttachment, ImageAttachment } from "../shared/agent-contract";
import {
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  MAX_MESSAGE_FILES,
  MAX_MESSAGE_IMAGES,
  attachmentRoom,
  limitReason,
  mergeWithinLimit,
  prepareIntake,
  screenAttachment,
  unreadableReason,
} from "./composer-attach";
import type { AttachmentBridge } from "./composer-attach";
import { inlineImageAttachment } from "./composer-utils";

function file(name: string, type: string, size = 10): File {
  const made = new File(["x"], name, { type });
  Object.defineProperty(made, "size", { value: size });
  return made;
}

const image = (name: string): ImageAttachment => ({ id: name, name, mimeType: "image/png", data: "" });
const attachment = (name: string): FileAttachment => ({
  id: name,
  name,
  mimeType: "text/plain",
  size: 1,
  token: "t".repeat(43),
});

/** A desktop bridge that prepares anything native and fails the names it is told to. */
function bridge(failing: string[] = [], native: (file: File) => boolean = () => true) {
  return {
    isNativeFile: vi.fn(native),
    prepareImages: vi.fn(async (files: File[]) => {
      if (files.some((entry) => failing.includes(entry.name))) throw new Error("raw host failure");
      return files.map((entry) => image(entry.name));
    }),
    prepareFiles: vi.fn(async (files: File[]) => {
      if (files.some((entry) => failing.includes(entry.name))) throw new Error("raw host failure");
      return files.map((entry) => attachment(entry.name));
    }),
  } satisfies AttachmentBridge;
}

const inlineImage = async (entry: File): Promise<ImageAttachment> => image(entry.name);
const room = { images: MAX_MESSAGE_IMAGES, files: MAX_MESSAGE_FILES };

describe("screenAttachment", () => {
  it("names the format an image cannot be in", () => {
    expect(screenAttachment(file("a.svg", "image/svg+xml"), "image")).toContain("지원하지 않는 형식");
    expect(screenAttachment(file("a.heic", "image/heic"), "image")).toContain("지원하지 않는 형식");
    for (const type of ["image/png", "image/jpeg", "image/webp", "image/gif"])
      expect(screenAttachment(file("a", type), "image")).toBeUndefined();
  });

  it("refuses an image over 10 MiB and a file over 25 MiB, and takes both at the limit", () => {
    expect(screenAttachment(file("a.png", "image/png", MAX_IMAGE_BYTES + 1), "image")).toContain("10 MiB");
    expect(screenAttachment(file("a.png", "image/png", MAX_IMAGE_BYTES), "image")).toBeUndefined();
    expect(screenAttachment(file("a.log", "", MAX_FILE_BYTES + 1), "file")).toContain("25 MiB");
    expect(screenAttachment(file("a.log", "", MAX_FILE_BYTES), "file")).toBeUndefined();
  });

  it("takes any file regardless of its type", () => {
    expect(screenAttachment(file("Makefile", ""), "file")).toBeUndefined();
  });
});

describe("prepareIntake", () => {
  it("lists a refused file with its own reason and still attaches the others", async () => {
    const result = await prepareIntake({
      files: [file("a.svg", "image/svg+xml"), file("shot.png", "image/png"), file("notes.txt", "text/plain")],
      room,
      bridge: bridge(),
      inlineImage,
    });
    expect(result.images.map((entry) => entry.name)).toEqual(["shot.png"]);
    expect(result.files.map((entry) => entry.name)).toEqual(["notes.txt"]);
    expect(result.rejected.map(({ name, reason }) => ({ name, reason }))).toEqual([
      { name: "a.svg", reason: screenAttachment(file("a.svg", "image/svg+xml"), "image") },
    ]);
  });

  it("gives every refusal its own line, with its own reason", async () => {
    const result = await prepareIntake({
      files: [file("a.svg", "image/svg+xml"), file("huge.log", "", MAX_FILE_BYTES + 1), file("b.heic", "image/heic")],
      room,
      bridge: bridge(),
      inlineImage,
    });
    expect(result.rejected.map((entry) => entry.name)).toEqual(["a.svg", "huge.log", "b.heic"]);
    expect(result.rejected[1]!.reason).toContain("25 MiB");
    expect(result.rejected[0]!.reason).toBe(result.rejected[2]!.reason);
    expect(new Set(result.rejected.map((entry) => entry.id)).size).toBe(3);
  });

  it("keeps two files of one name apart", async () => {
    const result = await prepareIntake({
      files: [file("screenshot.svg", "image/svg+xml"), file("screenshot.svg", "image/svg+xml")],
      room,
      bridge: bridge(),
      inlineImage,
    });
    expect(result.rejected).toHaveLength(2);
    expect(result.rejected[0]!.id).not.toBe(result.rejected[1]!.id);
  });

  it("lists the files left out by the cap instead of dropping them without a word", async () => {
    const result = await prepareIntake({
      files: [file("1.png", "image/png"), file("2.png", "image/png"), file("3.png", "image/png"), file("a.txt", "text/plain")],
      room: { images: 2, files: 5 },
      bridge: bridge(),
      inlineImage,
    });
    expect(result.images.map((entry) => entry.name)).toEqual(["1.png", "2.png"]);
    expect(result.files.map((entry) => entry.name)).toEqual(["a.txt"]);
    expect(result.rejected).toEqual([
      expect.objectContaining({ name: "3.png", reason: limitReason("image") }),
    ]);
  });

  it("counts files separately from images when the room is gone", async () => {
    const result = await prepareIntake({
      files: [file("a.txt", "text/plain"), file("b.txt", "text/plain")],
      room: { images: 6, files: 1 },
      bridge: bridge(),
      inlineImage,
    });
    expect(result.files.map((entry) => entry.name)).toEqual(["a.txt"]);
    expect(result.rejected).toEqual([expect.objectContaining({ name: "b.txt", reason: limitReason("file") })]);
  });

  it("does not let a file the host fails on take its neighbours down", async () => {
    const desktop = bridge(["bad.log", "bad.png"]);
    const result = await prepareIntake({
      files: [file("ok.log", "text/plain"), file("bad.log", "text/plain"), file("bad.png", "image/png"), file("ok.png", "image/png")],
      room,
      bridge: desktop,
      inlineImage,
    });
    expect(result.files.map((entry) => entry.name)).toEqual(["ok.log"]);
    expect(result.images.map((entry) => entry.name)).toEqual(["ok.png"]);
    expect(result.rejected.map(({ name, reason }) => ({ name, reason }))).toEqual([
      { name: "bad.log", reason: unreadableReason("file") },
      { name: "bad.png", reason: unreadableReason("image") },
    ]);
    // One call per file, so the host's all-or-nothing batch never decides for several.
    expect(desktop.prepareFiles).toHaveBeenCalledTimes(2);
    expect(desktop.prepareImages).toHaveBeenCalledTimes(2);
  });

  it("reads an image with no path on disk into the message and leases one that has a path", async () => {
    const desktop = bridge([], (entry) => entry.name !== "pasted.png");
    const reader = vi.fn(inlineImage);
    const result = await prepareIntake({
      files: [file("pasted.png", "image/png"), file("disk.png", "image/png")],
      room,
      bridge: desktop,
      inlineImage: reader,
    });
    expect(reader).toHaveBeenCalledTimes(1);
    expect(desktop.prepareImages).toHaveBeenCalledTimes(1);
    expect(result.images.map((entry) => entry.name)).toEqual(["pasted.png", "disk.png"]);
  });

  it("says a file with no path on disk cannot be attached", async () => {
    const result = await prepareIntake({
      files: [file("blob.txt", "text/plain")],
      room,
      bridge: bridge([], () => false),
      inlineImage,
    });
    expect(result.files).toEqual([]);
    expect(result.rejected[0]!.reason).toContain("디스크의 파일이 아니라");
  });

  it("without the desktop bridge reads images in and says files cannot be attached", async () => {
    const result = await prepareIntake({
      files: [file("a.png", "image/png"), file("a.txt", "text/plain")],
      room,
      bridge: undefined,
      inlineImage,
    });
    expect(result.images.map((entry) => entry.name)).toEqual(["a.png"]);
    expect(result.rejected).toEqual([
      expect.objectContaining({ name: "a.txt", reason: expect.stringContaining("원격 연결에서는") }),
    ]);
  });

  it("reports an inline read that fails", async () => {
    const result = await prepareIntake({
      files: [file("a.png", "image/png")],
      room,
      bridge: undefined,
      inlineImage: async () => {
        throw new Error("read failed");
      },
    });
    expect(result.rejected).toEqual([expect.objectContaining({ reason: unreadableReason("image") })]);
  });

  it("lets a picker that offers one kind decide the kind of every file", async () => {
    const result = await prepareIntake({
      files: [file("pic.png", "image/png")],
      room,
      bridge: bridge(),
      inlineImage,
      kind: "file",
    });
    expect(result.files.map((entry) => entry.name)).toEqual(["pic.png"]);
    expect(result.images).toEqual([]);
  });

  it("gives every image read in its own id, even when they are read in the same millisecond", async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const pictures = ["a.png", "b.png", "c.png"].map((name) => new File([png], name, { type: "image/png" }));
    // Prepared one after the other, so a clock reading and a position in the batch used to repeat.
    for (let run = 0; run < 20; run += 1) {
      const result = await prepareIntake({
        files: pictures,
        room,
        bridge: undefined,
        inlineImage: inlineImageAttachment,
      });
      const ids = result.images.map((entry) => entry.id);
      expect(ids).toHaveLength(3);
      expect(new Set(ids).size).toBe(3);
    }
  });

  it("is empty for nothing", async () => {
    expect(await prepareIntake({ files: [], room, bridge: bridge(), inlineImage })).toEqual({
      images: [],
      files: [],
      rejected: [],
    });
  });
});

describe("mergeWithinLimit", () => {
  it("keeps what fits in order and names what was left out", () => {
    expect(mergeWithinLimit(["a", "b"], ["c", "d", "e"], 4)).toEqual({
      merged: ["a", "b", "c", "d"],
      dropped: ["e"],
    });
    expect(mergeWithinLimit(["a"], ["b"], 4)).toEqual({ merged: ["a", "b"], dropped: [] });
    expect(mergeWithinLimit(["a", "b"], ["c"], 2)).toEqual({ merged: ["a", "b"], dropped: ["c"] });
  });
});

describe("attachmentRoom", () => {
  it("is what the cap leaves after the held and the on-their-way", () => {
    expect(attachmentRoom({ images: 4, files: 1 }, { images: 1, files: 2 })).toEqual({ images: 1, files: 2 });
  });

  it("never goes below zero", () => {
    expect(attachmentRoom({ images: 6, files: 5 }, { images: 3, files: 3 })).toEqual({ images: 0, files: 0 });
  });
});
