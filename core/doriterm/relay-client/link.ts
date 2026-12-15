import type { ByteLink, Unsubscribe } from "../crypto/link.js";

export type { ByteLink, Unsubscribe };

export class LinkClosedError extends Error {
  override readonly name = "LinkClosedError";
}

export type DataListener = (bytes: Uint8Array) => void | Promise<void>;
export type CloseListener = (error: Error | undefined) => void;

export class RelayCloseError extends Error {
  override readonly name = "RelayCloseError";
  readonly code: number;
  readonly reason: string;

  constructor(code: number, reason: string, options?: ErrorOptions) {
    super(`relay socket closed with ${code}${reason === "" ? "" : `: ${reason}`}`, options);
    this.code = code;
    this.reason = reason;
  }
}
