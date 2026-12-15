export const RECORD_RING_BYTES = 1024 * 1024;

export class RecordRing {
  readonly #cap: number;
  readonly #records: Uint8Array[] = [];
  #first = 0;
  #bytes = 0;

  constructor(cap = RECORD_RING_BYTES) {
    this.#cap = cap;
  }

  get next(): number {
    return this.#first + this.#records.length;
  }

  get first(): number {
    return this.#first;
  }

  get bytes(): number {
    return this.#bytes;
  }

  push(record: Uint8Array): number {
    this.#records.push(record);
    this.#bytes += record.byteLength;
    let evicted = 0;
    while (this.#bytes > this.#cap && this.#records.length > 1) {
      const oldest = this.#records.shift();
      if (oldest === undefined) break;
      this.#bytes -= oldest.byteLength;
      this.#first += 1;
      evicted += 1;
    }
    return evicted;
  }

  from(from: number): readonly Uint8Array[] | undefined {
    if (from < this.#first || from > this.next) return undefined;
    return this.#records.slice(from - this.#first);
  }
}
