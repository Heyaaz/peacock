/**
 * What the main process does with a shell's output before it reaches a view.
 *
 * node-pty delivers output in 1 KiB chunks on macOS, so a busy shell produces
 * tens of thousands of chunks a second. Both helpers keep the cost of a chunk
 * independent of how much is already buffered.
 */

import { TerminalModeTracker } from "./terminal-modes.js";

/** A cut replay starts at the next line within this many characters, if there is one. */
const REPLAY_LINE_SEARCH = 4096;

/**
 * The tail of a shell's output. Chunks are kept as they came and joined only
 * when a view asks, because flattening the whole tail per chunk was what capped
 * terminal throughput.
 *
 * What was cut off may have changed the terminal's modes (a program hid the cursor, asked for
 * bracketed paste, entered the alternate screen, turned mouse reporting on), and the tail will not
 * say so. Each dropped chunk goes through a mode tracker, and a cut read starts with the sequences
 * that restore the modes as they stood where the tail begins.
 */
export class ReplayBuffer {
  private chunks: string[] = [];
  private length = 0;
  private trimmed = false;
  /** The modes after everything dropped so far. */
  private readonly dropped = new TerminalModeTracker();

  constructor(private readonly limit: number) {}

  push(chunk: string): void {
    this.chunks.push(chunk);
    this.length += chunk.length;
    while (this.chunks.length > 1 && this.length - this.chunks[0]!.length >= this.limit) {
      const dropped = this.chunks.shift()!;
      this.length -= dropped.length;
      this.dropped.feed(dropped);
      this.trimmed = true;
    }
  }

  read(): string {
    const text = this.chunks.join("");
    if (!this.trimmed && text.length <= this.limit) return text;
    // The cut can land inside an escape sequence, which would print as junk.
    const kept = text.slice(-this.limit);
    const newline = kept.slice(0, REPLAY_LINE_SEARCH).indexOf("\n");
    const tail = newline < 0 ? kept : kept.slice(newline + 1);
    const modes = this.dropped.clone();
    modes.feed(text.slice(0, text.length - tail.length));
    return modes.restore() + tail;
  }
}

export interface OutputBatcher {
  push(data: string): void;
  /** Sends what is waiting now, so an event sent next stays behind the output before it. */
  flush(): void;
  /** Forgets what is waiting. For output a view will get some other way, or nobody will read. */
  discard(): void;
}

/** How long bulk output collects before it crosses to the renderer. */
export const TERMINAL_OUTPUT_BATCH_MS = 5;

/**
 * Coalesces output into one send per window. The first chunk after a quiet
 * moment goes straight out and opens the window, so a keystroke's echo never
 * waits for it.
 */
export function createOutputBatcher(
  send: (data: string) => void,
  windowMs: number = TERMINAL_OUTPUT_BATCH_MS,
): OutputBatcher {
  let pending = "";
  let timer: ReturnType<typeof setTimeout> | undefined;

  const stop = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  const open = (): void => {
    timer = setTimeout(closeWindow, windowMs);
    timer.unref?.();
  };
  const take = (): void => {
    if (!pending) return;
    const data = pending;
    pending = "";
    send(data);
  };
  function closeWindow(): void {
    timer = undefined;
    if (!pending) return;
    take();
    open();
  }

  return {
    push(data: string): void {
      if (timer !== undefined) {
        pending += data;
        return;
      }
      send(data);
      open();
    },
    flush(): void {
      stop();
      take();
    },
    discard(): void {
      stop();
      pending = "";
    },
  };
}
