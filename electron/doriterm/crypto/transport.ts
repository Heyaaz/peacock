import { type CipherState, MAX_MESSAGE, TAG_LENGTH } from "./noise/cipher-state.js";

export const MAX_PLAINTEXT = MAX_MESSAGE - TAG_LENGTH;
export const REKEY_INTERVAL = 2 ** 20;

const EMPTY = new Uint8Array(0);

export class Transport {
  readonly #send: CipherState;
  readonly #receive: CipherState;

  constructor(send: CipherState, receive: CipherState) {
    this.#send = send;
    this.#receive = receive;
  }

  seal(plaintext: Uint8Array): Uint8Array[] {
    const records: Uint8Array[] = [];
    let offset = 0;
    do {
      const chunk = plaintext.subarray(offset, offset + MAX_PLAINTEXT);
      records.push(this.#send.encryptWithAd(EMPTY, chunk));
      offset += MAX_PLAINTEXT;
    } while (offset < plaintext.byteLength);
    return records;
  }

  open(record: Uint8Array): Uint8Array {
    if (record.byteLength > MAX_MESSAGE) throw new RangeError("record exceeds 65535 bytes");
    return this.#receive.decryptWithAd(EMPTY, record);
  }
}
