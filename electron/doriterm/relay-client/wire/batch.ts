import { RELAY_MESSAGE_CAP } from "./limits.js";
import { MUX_HEADER_BYTES, MuxError, muxHeader, MuxType } from "./mux.js";

/**
 * BATCH (contract v1.13): one WebSocket message carrying several mux frames, so a burst across sessions costs the relay
 * one message instead of one per frame. The frame is `[8 u8][sessionId 0 u32 LE]` followed by one or more
 * `[len u32 LE][mux frame]`; an inner frame is never itself a BATCH, and the whole message stays within
 * {@link RELAY_MESSAGE_CAP}. Peers opt in by dialing the uplink with `?batch=1`; an uplink that did not never sees one.
 */
export const BATCH_QUERY = ["batch", "1"] as const;
export const BATCH_LENGTH_BYTES = 4;

/** The size of the BATCH message that carries frames whose lengths add up to `frameBytes`. */
export const batchBytes = (frameCount: number, frameBytes: number): number =>
  MUX_HEADER_BYTES + frameCount * BATCH_LENGTH_BYTES + frameBytes;

export function encodeBatch(frames: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  if (frames.length === 0) throw new MuxError("a BATCH carries at least one frame");
  let frameBytes = 0;
  for (const frame of frames) {
    if (frame.byteLength < MUX_HEADER_BYTES) throw new MuxError(`a frame of ${frame.byteLength} bytes has no header`);
    if (frame[0] === MuxType.Batch) throw new MuxError("a BATCH cannot carry a BATCH");
    frameBytes += frame.byteLength;
  }
  const total = batchBytes(frames.length, frameBytes);
  if (total > RELAY_MESSAGE_CAP) throw new MuxError(`a BATCH of ${total} bytes exceeds ${RELAY_MESSAGE_CAP}`);
  const out = muxHeader(MuxType.Batch, 0, total - MUX_HEADER_BYTES);
  const view = new DataView(out.buffer);
  let at = MUX_HEADER_BYTES;
  for (const frame of frames) {
    view.setUint32(at, frame.byteLength, true);
    out.set(frame, at + BATCH_LENGTH_BYTES);
    at += BATCH_LENGTH_BYTES + frame.byteLength;
  }
  return out;
}

/** Splits a BATCH payload into its frames, zero-copy views of `payload`; any malformed length refuses the whole BATCH. */
export function decodeBatch(payload: Uint8Array): Uint8Array[] {
  if (payload.byteLength === 0) throw new MuxError("a BATCH carries at least one frame");
  if (payload.byteLength + MUX_HEADER_BYTES > RELAY_MESSAGE_CAP) {
    throw new MuxError(`a BATCH of ${payload.byteLength + MUX_HEADER_BYTES} bytes exceeds ${RELAY_MESSAGE_CAP}`);
  }
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const frames: Uint8Array[] = [];
  let at = 0;
  while (at < payload.byteLength) {
    if (payload.byteLength - at < BATCH_LENGTH_BYTES)
      throw new MuxError(`BATCH has ${payload.byteLength - at} stray bytes`);
    const length = view.getUint32(at, true);
    at += BATCH_LENGTH_BYTES;
    if (length < MUX_HEADER_BYTES) throw new MuxError(`a BATCH frame of ${length} bytes has no header`);
    if (length > payload.byteLength - at) throw new MuxError(`a BATCH frame of ${length} bytes overruns the BATCH`);
    const frame = payload.subarray(at, at + length);
    if (frame[0] === MuxType.Batch) throw new MuxError("a BATCH cannot carry a BATCH");
    frames.push(frame);
    at += length;
  }
  return frames;
}
