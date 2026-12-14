import type { TerminalColorScheme, TerminalSessionRecord } from "../shared/terminal-ipc.js";
import type { TerminalControlFrame } from "./terminal-session.js";

export interface TerminalEnd {
  exitCode: number;
  signal?: number;
  disconnected?: boolean;
}

export interface TerminalHandle {
  handle(frame: TerminalControlFrame): void;
  detach(): void;
  kill(): void;
}

export interface SessionTerminalRequest {
  record: TerminalSessionRecord;
  cols?: number;
  rows?: number;
  colorScheme?: TerminalColorScheme;
  restart: boolean;
  onData(data: string): void;
  onExit(end: TerminalEnd): void;
}

export interface SessionTerminalProvider {
  open(request: SessionTerminalRequest): Promise<TerminalHandle>;
  kill(record: TerminalSessionRecord): Promise<void>;
  killAll(): Promise<number>;
}
