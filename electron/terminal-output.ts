
import { TerminalModeTracker } from "./terminal-modes.js";

const REPLAY_LINE_SEARCH = 4096;

export class ReplayBuffer {
  private chunks: string[] = [];
  private length = 0;
  private trimmed = false;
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
  flush(): void;
  discard(): void;
}

export const TERMINAL_OUTPUT_BATCH_MS = 5;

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
