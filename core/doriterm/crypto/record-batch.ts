import { MAX_MESSAGE, TAG_LENGTH } from "./noise/cipher-state.js";
import { MAX_PLAINTEXT } from "./transport.js";

export const RECORD_LENGTH_BYTES = 2;

export const MAX_BATCH_BYTES = 512 * 1024;

export const DEFAULT_BATCH_WINDOW_MS = 16;

const FULL_FRAMED_RECORD = RECORD_LENGTH_BYTES + MAX_MESSAGE;
const FULL_RECORDS_PER_BATCH = Math.floor(MAX_BATCH_BYTES / FULL_FRAMED_RECORD);
const REMAINDER_BYTES = MAX_BATCH_BYTES - FULL_RECORDS_PER_BATCH * FULL_FRAMED_RECORD;
const TAIL_PLAINTEXT = Math.max(0, REMAINDER_BYTES - RECORD_LENGTH_BYTES - TAG_LENGTH);

export const MAX_BATCH_PLAINTEXT = FULL_RECORDS_PER_BATCH * MAX_PLAINTEXT + TAIL_PLAINTEXT;

export interface RecordBatcherClock {
  readonly now?: () => number;
  readonly schedule?: (callback: () => void, delayMs: number) => () => void;
}

export interface RecordBatchingOptions {
  readonly enabled?: boolean | undefined;
  readonly windowMs?: number | undefined;
  readonly maxBatchBytes?: number | undefined;
  readonly clock?: RecordBatcherClock | undefined;
}

export interface ResolvedBatchingOptions {
  readonly enabled: boolean;
  readonly windowMs: number;
  readonly maxBatchBytes: number;
  readonly clock: RecordBatcherClock;
}

export function resolveBatchingOptions(option: boolean | RecordBatchingOptions | undefined): ResolvedBatchingOptions {
  if (option === undefined || option === false) {
    return { enabled: false, windowMs: 0, maxBatchBytes: MAX_BATCH_BYTES, clock: {} };
  }
  if (option === true) {
    return { enabled: true, windowMs: 0, maxBatchBytes: MAX_BATCH_BYTES, clock: {} };
  }
  const enabled = option.enabled ?? true;
  const windowMs = option.windowMs ?? 0;
  const maxBatchBytes = option.maxBatchBytes ?? MAX_BATCH_BYTES;
  if (!Number.isFinite(windowMs) || windowMs < 0) {
    throw new RangeError(`batch windowMs must be a non-negative finite number, got ${windowMs}`);
  }
  if (!Number.isInteger(maxBatchBytes) || maxBatchBytes < RECORD_LENGTH_BYTES + MAX_MESSAGE) {
    throw new RangeError(
      `maxBatchBytes must be an integer >= ${RECORD_LENGTH_BYTES + MAX_MESSAGE}, got ${maxBatchBytes}`,
    );
  }
  return { enabled, windowMs, maxBatchBytes, clock: option.clock ?? {} };
}

export function packRecordBatch(records: readonly Uint8Array[], maxBatchBytes = MAX_BATCH_BYTES): Uint8Array {
  if (records.length === 0) throw new RangeError("a record batch must contain at least one Noise record");
  let total = 0;
  for (const record of records) {
    if (record.byteLength < TAG_LENGTH || record.byteLength > MAX_MESSAGE) {
      throw new RangeError(`Noise record length ${record.byteLength} is outside ${TAG_LENGTH}..${MAX_MESSAGE}`);
    }
    total += RECORD_LENGTH_BYTES + record.byteLength;
  }
  if (total > maxBatchBytes) {
    throw new RangeError(`record batch of ${total} bytes exceeds maxBatchBytes (${maxBatchBytes})`);
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let offset = 0;
  for (const record of records) {
    view.setUint16(offset, record.byteLength, true);
    offset += RECORD_LENGTH_BYTES;
    out.set(record, offset);
    offset += record.byteLength;
  }
  return out;
}

export function packRecordBatches(
  records: readonly Uint8Array[],
  maxBatchBytes = MAX_BATCH_BYTES,
  firstBatchMaxBytes?: number,
): Uint8Array[] {
  if (records.length === 0) return [];
  const batches: Uint8Array[] = [];
  let current: Uint8Array[] = [];
  let currentBytes = 0;
  let activeLimit = maxBatchBytes;
  const firstRecord = records[0];
  if (
    firstRecord !== undefined &&
    firstBatchMaxBytes !== undefined &&
    firstBatchMaxBytes < maxBatchBytes &&
    firstBatchMaxBytes >= RECORD_LENGTH_BYTES + firstRecord.byteLength
  ) {
    activeLimit = firstBatchMaxBytes;
  }
  for (const record of records) {
    if (record.byteLength < TAG_LENGTH || record.byteLength > MAX_MESSAGE) {
      throw new RangeError(`Noise record length ${record.byteLength} is outside ${TAG_LENGTH}..${MAX_MESSAGE}`);
    }
    const framed = RECORD_LENGTH_BYTES + record.byteLength;
    if (current.length > 0 && currentBytes + framed > activeLimit) {
      batches.push(packRecordBatch(current, maxBatchBytes));
      current = [];
      currentBytes = 0;
      activeLimit = maxBatchBytes;
    }
    current.push(record);
    currentBytes += framed;
  }
  if (current.length > 0) batches.push(packRecordBatch(current, maxBatchBytes));
  return batches;
}

export function unpackRecordBatch(bytes: Uint8Array, maxBatchBytes = MAX_BATCH_BYTES): Uint8Array[] {
  if (bytes.byteLength < RECORD_LENGTH_BYTES + TAG_LENGTH) {
    throw new RangeError(`record batch of ${bytes.byteLength} bytes is too short`);
  }
  if (bytes.byteLength > maxBatchBytes) {
    throw new RangeError(`record batch of ${bytes.byteLength} bytes exceeds ${maxBatchBytes}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const records: Uint8Array[] = [];
  let offset = 0;
  while (offset < bytes.byteLength) {
    if (offset + RECORD_LENGTH_BYTES > bytes.byteLength) {
      throw new RangeError("truncated Noise record length prefix in batch");
    }
    const length = view.getUint16(offset, true);
    offset += RECORD_LENGTH_BYTES;
    if (length < TAG_LENGTH) {
      throw new RangeError(`Noise record length ${length} in batch is shorter than its ${TAG_LENGTH}-byte tag`);
    }
    if (offset + length > bytes.byteLength) {
      throw new RangeError(`truncated Noise record in batch: need ${length} bytes, have ${bytes.byteLength - offset}`);
    }
    records.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  return records;
}

export interface RecordBatcherOptions extends RecordBatcherClock {
  readonly windowMs?: number;
  readonly maxBatchBytes?: number;
  readonly availableBytes?: () => number | undefined;
}

const defaultSchedule = (callback: () => void, delayMs: number): (() => void) => {
  const handle = setTimeout(callback, delayMs);
  return () => clearTimeout(handle);
};

export class RecordBatcher {
  readonly #emit: (batch: Uint8Array) => void;
  readonly #windowMs: number;
  readonly #maxBatchBytes: number;
  readonly #availableBytes: (() => number | undefined) | undefined;
  readonly #now: () => number;
  readonly #schedule: (callback: () => void, delayMs: number) => () => void;
  readonly #queued: Uint8Array[] = [];
  #queuedBytes = 0;
  #lastFlushedAt = Number.NEGATIVE_INFINITY;
  #cancelTimer: (() => void) | undefined;

  constructor(emit: (batch: Uint8Array) => void, options: RecordBatcherOptions = {}) {
    this.#emit = emit;
    this.#windowMs = options.windowMs ?? 0;
    this.#maxBatchBytes = options.maxBatchBytes ?? MAX_BATCH_BYTES;
    this.#availableBytes = options.availableBytes;
    this.#now = options.now ?? (() => performance.now());
    this.#schedule = options.schedule ?? defaultSchedule;
  }

  get queuedRecords(): number {
    return this.#queued.length;
  }

  get queuedBytes(): number {
    return this.#queuedBytes;
  }

  push(records: readonly Uint8Array[], immediate = false): void {
    if (records.length === 0) return;
    if (this.#windowMs <= 0 || immediate) {
      this.#clearTimer();
      const all = this.#queued.length === 0 ? records : [...this.#queued.splice(0), ...records];
      this.#queuedBytes = 0;
      this.#emitBatches(all);
      return;
    }
    if (this.#queued.length === 0 && this.#now() - this.#lastFlushedAt >= this.#windowMs) {
      this.#clearTimer();
      this.#emitBatches(records);
      return;
    }
    for (const record of records) {
      const framed = RECORD_LENGTH_BYTES + record.byteLength;
      if (this.#queued.length > 0 && this.#queuedBytes + framed > this.#maxBatchBytes) {
        this.#flushQueued();
      }
      this.#queued.push(record);
      this.#queuedBytes += framed;
      if (this.#queuedBytes >= this.#maxBatchBytes) {
        this.#flushQueued();
      }
    }
    if (this.#queued.length > 0 && this.#cancelTimer === undefined) {
      const delay = Math.max(0, this.#windowMs - (this.#now() - this.#lastFlushedAt));
      this.#cancelTimer = this.#schedule(() => {
        this.#cancelTimer = undefined;
        this.#flushQueued();
      }, delay);
    }
  }

  flush(): void {
    this.#clearTimer();
    this.#flushQueued();
  }

  clear(): void {
    this.#clearTimer();
    this.#queued.length = 0;
    this.#queuedBytes = 0;
  }

  #flushQueued(): void {
    if (this.#queued.length === 0) return;
    this.#clearTimer();
    const pending = this.#queued.splice(0);
    this.#queuedBytes = 0;
    this.#emitBatches(pending);
  }

  #emitBatches(records: readonly Uint8Array[]): void {
    this.#lastFlushedAt = this.#now();
    const firstLimit = this.#availableBytes?.();
    for (const batch of packRecordBatches(records, this.#maxBatchBytes, firstLimit)) {
      this.#emit(batch);
    }
  }

  #clearTimer(): void {
    if (this.#cancelTimer === undefined) return;
    const cancel = this.#cancelTimer;
    this.#cancelTimer = undefined;
    cancel();
  }
}
