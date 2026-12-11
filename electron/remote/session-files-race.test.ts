import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * A folder swapped for a link while a phone's listing reads it (design M6): the listing is checked again once
 * read, as a file is once open, and refused rather than handing over what the link points at.
 */

const swap = vi.hoisted(() => ({ before: undefined as undefined | (() => void) }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readdir: (async (...args: Parameters<typeof actual.readdir>) => {
      const change = swap.before;
      swap.before = undefined;
      change?.();
      return (actual.readdir as (...values: unknown[]) => unknown)(...args);
    }) as typeof actual.readdir,
  };
});

const { listSessionDirectory } = await import("./session-files.js");

const directories: string[] = [];

afterEach(() => {
  swap.before = undefined;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("listSessionDirectory under a swap", () => {
  it("refuses a folder that became a link to outside while it was read", async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "gajae-remote-m6race-")));
    directories.push(base);
    const root = path.join(base, "proj");
    const outside = path.join(base, "outside");
    mkdirSync(path.join(root, "src"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(path.join(root, "src", "app.ts"), "");
    writeFileSync(path.join(outside, "secret.txt"), "");
    swap.before = () => {
      renameSync(path.join(root, "src"), path.join(root, "src-moved"));
      symlinkSync(outside, path.join(root, "src"));
    };
    await expect(listSessionDirectory(root, "src")).rejects.toThrow("changed while it was being read");
  });

  it("lists a folder that stayed put", async () => {
    const base = realpathSync(mkdtempSync(path.join(tmpdir(), "gajae-remote-m6race-")));
    directories.push(base);
    const root = path.join(base, "proj");
    mkdirSync(path.join(root, "src"), { recursive: true });
    writeFileSync(path.join(root, "src", "app.ts"), "");
    await expect(listSessionDirectory(root, "src")).resolves.toMatchObject({ entries: [{ path: "src/app.ts" }] });
  });
});
