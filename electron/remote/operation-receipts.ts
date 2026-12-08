import { appendFile, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { RemoteOperationOutcome } from "../../shared/remote-protocol.js";

/**
 * Completed control outcomes, kept across a host restart.
 *
 * A phone that loses the answer to a control request asks the host for the
 * recorded outcome and never sends the instruction twice. That promise used to
 * end at a host restart, when the in-memory log was empty and a retry whose
 * answer never arrived ran the command again. This file is what survives.
 */
export interface RemoteOperationReceipt {
  /** Device + operation ID, the same key the in-memory log uses. */
  key: string;
  outcome: RemoteOperationOutcome;
  /** When the outcome was recorded, in milliseconds; the TTL is measured from here. */
  at: number;
}

export interface RemoteOperationReceipts {
  /** Reads what an earlier process wrote; unreadable lines are not receipts. */
  load(): Promise<RemoteOperationReceipt[]>;
  /** Resolves once this receipt would survive a crash. */
  append(receipt: RemoteOperationReceipt): Promise<void>;
  /** Rewrites the file with only the receipts still worth keeping. */
  compact(receipts: readonly RemoteOperationReceipt[]): Promise<void>;
}

/** One JSON object per line. A crash can leave a partial last line, which `load` drops. */
export class OperationReceiptFile implements RemoteOperationReceipts {
  constructor(private readonly file: string) {}

  async load(): Promise<RemoteOperationReceipt[]> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch {
      // No file yet is the normal first run.
      return [];
    }
    const byKey = new Map<string, RemoteOperationReceipt>();
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        // A line cut short by a crash, or a file someone edited.
        continue;
      }
      const receipt = receiptFrom(value);
      if (receipt) byKey.set(receipt.key, receipt);
    }
    return [...byKey.values()];
  }

  async append(receipt: RemoteOperationReceipt): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await appendFile(this.file, `${JSON.stringify(receipt)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }

  async compact(receipts: readonly RemoteOperationReceipt[]): Promise<void> {
    const temporary = `${this.file}.tmp-${process.pid}`;
    try {
      await writeFile(
        temporary,
        receipts.map((receipt) => `${JSON.stringify(receipt)}\n`).join(""),
        { encoding: "utf8", mode: 0o600 },
      );
      await rename(temporary, this.file);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}

/** One stored line, only when its shape can be replayed as an outcome. */
function receiptFrom(value: unknown): RemoteOperationReceipt | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const outcome = row.outcome;
  if (
    typeof row.key !== "string" ||
    !row.key ||
    typeof row.at !== "number" ||
    !Number.isFinite(row.at) ||
    !outcome ||
    typeof outcome !== "object" ||
    Array.isArray(outcome)
  )
    return undefined;
  const body = outcome as Record<string, unknown>;
  if (
    typeof body.operationId !== "string" ||
    (body.state !== "completed" && body.state !== "failed") ||
    typeof body.at !== "string"
  )
    return undefined;
  return {
    key: row.key,
    at: row.at,
    outcome: {
      operationId: body.operationId,
      state: body.state,
      at: body.at,
      ...("result" in body ? { result: body.result } : {}),
      ...("message" in body && typeof body.message === "string"
        ? { message: body.message }
        : {}),
    },
  };
}
