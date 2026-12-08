import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RemoteOperationOutcome } from "../../shared/remote-protocol.js";
import { OperationReceiptFile } from "./operation-receipts.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function receiptFile(): { store: OperationReceiptFile; file: string } {
  const directory = mkdtempSync(path.join(tmpdir(), "gajae-operation-receipts-"));
  directories.push(directory);
  const file = path.join(directory, "receipts.jsonl");
  return { store: new OperationReceiptFile(file), file };
}

function outcome(operationId: string, result: unknown = "prompt"): RemoteOperationOutcome {
  return {
    operationId,
    state: "completed",
    result,
    at: new Date(0).toISOString(),
  };
}

describe("operation receipts", () => {
  it("reads back what an earlier process wrote", async () => {
    const { store } = receiptFile();
    await store.append({ key: "d-1:op-1", outcome: outcome("op-1"), at: 10 });
    await store.append({ key: "d-1:op-2", outcome: outcome("op-2", null), at: 20 });
    const loaded = await store.load();
    expect(loaded).toEqual([
      { key: "d-1:op-1", outcome: outcome("op-1"), at: 10 },
      { key: "d-1:op-2", outcome: outcome("op-2", null), at: 20 },
    ]);
  });

  it("keeps the newest receipt when the same operation is written twice", async () => {
    const { store } = receiptFile();
    await store.append({ key: "d-1:op-1", outcome: outcome("op-1", "first"), at: 10 });
    await store.append({ key: "d-1:op-1", outcome: outcome("op-1", "second"), at: 20 });
    expect(await store.load()).toEqual([
      { key: "d-1:op-1", outcome: outcome("op-1", "second"), at: 20 },
    ]);
  });

  it("drops a line a crash cut short instead of losing the rest", async () => {
    const { store, file } = receiptFile();
    await store.append({ key: "d-1:op-1", outcome: outcome("op-1"), at: 10 });
    writeFileSync(file, readFileSync(file, "utf8") + '{"key":"d-1:op-2","outc');
    expect(await store.load()).toEqual([
      { key: "d-1:op-1", outcome: outcome("op-1"), at: 10 },
    ]);
  });

  it("refuses a line whose outcome could not be replayed", async () => {
    const { store, file } = receiptFile();
    writeFileSync(
      file,
      [
        JSON.stringify({ key: "d-1:op-1", at: 10, outcome: { operationId: "op-1", state: "weird", at: "x" } }),
        JSON.stringify({ key: 7, at: 10, outcome: outcome("op-2") }),
        "null",
        "",
      ].join("\n"),
    );
    expect(await store.load()).toEqual([]);
  });

  it("rewrites the file with only the receipts compaction keeps", async () => {
    const { store, file } = receiptFile();
    await store.append({ key: "d-1:op-1", outcome: outcome("op-1"), at: 10 });
    await store.append({ key: "d-1:op-2", outcome: outcome("op-2"), at: 20 });
    await store.compact([
      { key: "d-1:op-2", outcome: outcome("op-2"), at: 20 },
    ]);
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
    expect(await store.load()).toEqual([
      { key: "d-1:op-2", outcome: outcome("op-2"), at: 20 },
    ]);
  });
});
