/*
 * Adapted from Doriterm (https://github.com/sisyphuslabs/doriterm), AGPL-3.0, Sisyphus Labs:
 * apps/web/src/terminal/synchronized-update.ts
 */

const ESC = 0x1b;
const CSI = 0x5b;
const QUESTION = 0x3f;
const SEMICOLON = 0x3b;
const H = 0x68;
const L = 0x6c;
const C = 0x63;
const ZERO = 0x30;
const NINE = 0x39;
const SYNCHRONIZED_OUTPUT = 2026;
const MAX_CARRY = 256;

const OPENING = new TextEncoder().encode("\u001b[?2026h");

export function opensUpdate(bytes: Uint8Array): boolean {
  return bytes.length >= OPENING.length && OPENING.every((byte, at) => bytes[at] === byte);
}

export class SynchronizedUpdate {
  #open = false;
  #opened = false;
  #carry: Uint8Array = new Uint8Array(0);

  get open(): boolean {
    return this.#open;
  }

  get opened(): boolean {
    return this.#opened;
  }

  advance(chunk: Uint8Array): number {
    const carried = this.#carry.length;
    const bytes = carried === 0 ? chunk : join(this.#carry, chunk);
    this.#carry = new Uint8Array(0);
    this.#opened = false;
    for (let index = 0; index < bytes.length; index++) {
      if (bytes[index] !== ESC) continue;
      const [mode, end] = read(bytes, index);
      if (end === -1) {
        if (bytes.length - index <= MAX_CARRY) this.#carry = bytes.slice(index);
        return chunk.length;
      }
      if (mode === null) continue;
      const wasOpen = this.#open;
      this.#open = mode;
      if (mode && !wasOpen) this.#opened = true;
      if (wasOpen && !mode) return Math.max(0, end - carried);
      index = end - 1;
    }
    return chunk.length;
  }
}

function join(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

function read(bytes: Uint8Array, at: number): [boolean | null, number] {
  const next = bytes[at + 1];
  if (next === undefined) return [null, -1];
  if (next === C) return [false, at + 2];
  if (next !== CSI) return [null, at + 1];
  if (bytes[at + 2] === undefined) return [null, -1];
  if (bytes[at + 2] !== QUESTION) return [null, at + 2];
  const params: number[] = [];
  let value = 0;
  for (let index = at + 3; index < bytes.length; index++) {
    const byte = bytes[index] ?? 0;
    if (byte >= ZERO && byte <= NINE) value = value * 10 + (byte - ZERO);
    else if (byte === SEMICOLON) {
      params.push(value);
      value = 0;
    } else {
      params.push(value);
      if ((byte !== H && byte !== L) || !params.includes(SYNCHRONIZED_OUTPUT)) return [null, index + 1];
      return [byte === H, index + 1];
    }
  }
  return [null, -1];
}
