import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  TERMINAL_PASTE_IMAGE_EXTENSIONS,
  TERMINAL_PASTE_IMAGE_MAX_BYTES,
} from "../shared/terminal-ipc.js";
import { TERMINAL_PASTE_DIRECTORY_NAME, savePastedTerminalImage } from "./terminal-paste-image.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const directory = () => {
  const root = mkdtempSync(path.join(tmpdir(), "terminal-paste-"));
  roots.push(root);
  return path.join(root, "peacock-paste");
};
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const arrayBuffer = (bytes: Uint8Array): ArrayBuffer =>
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

describe("savePastedTerminalImage", () => {
  it("writes the bytes to a new private file with a timestamp and the type's extension", async () => {
    const folder = directory();
    const saved = await savePastedTerminalImage("image/png", arrayBuffer(PNG), {
      directory: folder,
      now: () => new Date("2026-12-10T10:19:41.285Z"),
    });
    expect(path.dirname(saved)).toBe(folder);
    expect(path.basename(saved)).toMatch(/^paste-20261210101941285-[0-9a-f]{8}\.png$/u);
    expect(new Uint8Array(readFileSync(saved))).toEqual(PNG);
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
  });

  it("takes png, jpeg, gif and webp, and gives each its own extension", async () => {
    const folder = directory();
    const names: string[] = [];
    for (const [type, extension] of Object.entries(TERMINAL_PASTE_IMAGE_EXTENSIONS)) {
      const saved = await savePastedTerminalImage(type, arrayBuffer(PNG), { directory: folder });
      expect(path.extname(saved)).toBe(`.${extension}`);
      names.push(path.basename(saved));
    }
    expect(Object.keys(TERMINAL_PASTE_IMAGE_EXTENSIONS).sort()).toEqual([
      "image/gif",
      "image/jpeg",
      "image/png",
      "image/webp",
    ]);
    expect(new Set(names).size).toBe(names.length);
  });

  it("gives two pastes in the same millisecond two files", async () => {
    const folder = directory();
    const now = () => new Date("2026-12-10T10:19:41.285Z");
    const first = await savePastedTerminalImage("image/png", arrayBuffer(PNG), { directory: folder, now });
    const second = await savePastedTerminalImage("image/png", arrayBuffer(PNG), { directory: folder, now });
    expect(first).not.toBe(second);
    expect(await readdir(folder)).toHaveLength(2);
  });

  it("accepts a Uint8Array or Buffer view of part of a larger buffer", async () => {
    const folder = directory();
    const big = new Uint8Array([9, 9, ...PNG, 9]);
    const saved = await savePastedTerminalImage("image/png", big.subarray(2, 2 + PNG.byteLength), { directory: folder });
    expect(new Uint8Array(readFileSync(saved))).toEqual(PNG);
    const fromBuffer = await savePastedTerminalImage("image/png", Buffer.from(PNG), { directory: folder });
    expect(new Uint8Array(readFileSync(fromBuffer))).toEqual(PNG);
  });

  it("refuses a type that is not one of the four, and writes nothing", async () => {
    const folder = directory();
    for (const type of ["image/svg+xml", "image/tiff", "image/bmp", "application/pdf", "text/plain", "image/png; x=1", "IMAGE/PNG", "", "constructor", "__proto__", "toString"]) {
      await expect(savePastedTerminalImage(type, arrayBuffer(PNG), { directory: folder })).rejects.toThrow(/type/u);
    }
    for (const type of [undefined, null, 7, {}, ["image/png"]]) {
      await expect(savePastedTerminalImage(type, arrayBuffer(PNG), { directory: folder })).rejects.toThrow(/type/u);
    }
    await expect(readdir(folder)).rejects.toThrow();
  });

  it("refuses data that is not bytes, and empty data", async () => {
    const folder = directory();
    for (const data of [undefined, null, "png", 12, {}, [1, 2, 3], { byteLength: 3 }]) {
      await expect(savePastedTerminalImage("image/png", data, { directory: folder })).rejects.toThrow(/invalid/u);
    }
    await expect(savePastedTerminalImage("image/png", new ArrayBuffer(0), { directory: folder })).rejects.toThrow(/empty/u);
    await expect(readdir(folder)).rejects.toThrow();
  });

  it("refuses an image over the size limit and takes one at the limit", async () => {
    const folder = directory();
    await expect(
      savePastedTerminalImage("image/png", new ArrayBuffer(TERMINAL_PASTE_IMAGE_MAX_BYTES + 1), { directory: folder }),
    ).rejects.toThrow(/too large/u);
    await expect(
      savePastedTerminalImage("image/png", new Uint8Array(TERMINAL_PASTE_IMAGE_MAX_BYTES + 1), { directory: folder }),
    ).rejects.toThrow(/too large/u);
    await expect(readdir(folder)).rejects.toThrow();
    expect(TERMINAL_PASTE_IMAGE_MAX_BYTES).toBe(25 * 1024 * 1024);
    const saved = await savePastedTerminalImage("image/png", new ArrayBuffer(TERMINAL_PASTE_IMAGE_MAX_BYTES), { directory: folder });
    expect(statSync(saved).size).toBe(TERMINAL_PASTE_IMAGE_MAX_BYTES);
  });

  it("defaults to a peacock-paste folder in the temporary folder", async () => {
    expect(TERMINAL_PASTE_DIRECTORY_NAME).toBe("peacock-paste");
    const saved = await savePastedTerminalImage("image/gif", arrayBuffer(PNG));
    try {
      expect(path.dirname(saved)).toBe(path.join(tmpdir(), "peacock-paste"));
      expect(path.isAbsolute(saved)).toBe(true);
    } finally {
      rmSync(saved, { force: true });
    }
  });
});
