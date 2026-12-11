import type { TerminalSessionRecord } from "../../shared/terminal-ipc.js";
import type { HcConnection } from "../herdr-core/connection.js";
import type { PassiveTerminalHandle } from "../mesh/routed-terminal-provider.js";

export { TerminalResizedError } from "../mesh/routed-terminal-provider.js";

/** How a phone's attach ended on the computer's side: the program exited, or the line to it dropped. */
export interface RemoteTerminalEnd {
  exitCode: number;
  signal?: number;
  disconnected?: boolean;
}

/** A phone's live view of a terminal (mobile M4): type, pause, let go. No resize, no kill. */
export type RemoteTerminalAttachment = PassiveTerminalHandle;

/**
 * What the remote server reaches another computer's terminals through (mobile design M3/M4).
 *
 * The server is created before the mesh exists, so it gets this relay through a thunk and asks again on every
 * request. It only reads: it never starts, restarts or ends a terminal. A session the desktop has not opened
 * yet has no terminal, and the phone is told to open it there first instead of having one made for it.
 */
export interface RemoteTerminalRelay {
  /** Every stored terminal session; the server's gate picks the ones a device may see. */
  list(): TerminalSessionRecord[];
  get(sessionId: string): TerminalSessionRecord | undefined;
  /** The terminal's screen and `lines` of history, as text. Throws {@link TerminalNotOpenError} when it has none. */
  readScreen(record: TerminalSessionRecord, lines: number): Promise<{ text: string; complete: boolean }>;
  /**
   * Attaches a passive viewer at the terminal's current size (mobile M4). Throws {@link TerminalNotOpenError}
   * or {@link TerminalGoneError} instead of making a terminal.
   */
  attach(
    record: TerminalSessionRecord,
    handlers: { onData: (data: string) => void; onExit: (end: RemoteTerminalEnd) => void },
  ): Promise<RemoteTerminalAttachment>;
}

/** The session has no terminal on its computer yet: the desktop opens one, a phone never does. */
export class TerminalNotOpenError extends Error {
  constructor() {
    super("Open this terminal on the desktop first");
    this.name = "TerminalNotOpenError";
  }
}

/** The terminal the session had is gone (its program ended or the computer forgot it). */
export class TerminalGoneError extends Error {
  constructor() {
    super("This terminal has ended");
    this.name = "TerminalGoneError";
  }
}

export interface TerminalRelayDeps {
  store: { get(sessionId: string): TerminalSessionRecord | undefined; list(): TerminalSessionRecord[] };
  /** The connection to the computer the terminal runs on (`RemoteMachineManager.connect`). */
  connect(machineId: string): Promise<Pick<HcConnection, "call">>;
  /** Passive attaches to a running terminal (`RoutedTerminalProvider.attachExisting`); none, no live view. */
  provider?: {
    attachExisting(
      record: TerminalSessionRecord,
      handlers: { onData: (data: string) => void; onExit: (end: RemoteTerminalEnd) => void },
    ): Promise<PassiveTerminalHandle>;
  };
}

export class MeshTerminalRelay implements RemoteTerminalRelay {
  constructor(protected readonly deps: TerminalRelayDeps) {}

  list(): TerminalSessionRecord[] {
    return this.deps.store.list();
  }

  get(sessionId: string): TerminalSessionRecord | undefined {
    return this.deps.store.get(sessionId);
  }

  async readScreen(record: TerminalSessionRecord, lines: number): Promise<{ text: string; complete: boolean }> {
    const { machineId, address } = this.located(record);
    const hc = await this.deps.connect(machineId);
    try {
      const read = await hc.call("terminal.read", { terminal: address, lines });
      return { text: read.text, complete: read.complete };
    } catch (error) {
      throw goneOr(error);
    }
  }

  async attach(
    record: TerminalSessionRecord,
    handlers: { onData: (data: string) => void; onExit: (end: RemoteTerminalEnd) => void },
  ): Promise<RemoteTerminalAttachment> {
    const provider = this.deps.provider;
    if (!provider) throw new Error("Live terminals are not available on this host");
    const { machineId, address } = this.located(record);
    try {
      return await provider.attachExisting({ ...record, machineId, terminalAddress: address }, handlers);
    } catch (error) {
      throw goneOr(error);
    }
  }

  /** Where the record's terminal is, read fresh from the store: the desktop may have bound or dropped it since. */
  protected located(record: TerminalSessionRecord): { machineId: string; address: string } {
    const current = this.deps.store.get(record.id) ?? record;
    if (!current.machineId) throw new TerminalGoneError();
    if (!current.terminalAddress) throw new TerminalNotOpenError();
    return { machineId: current.machineId, address: current.terminalAddress };
  }
}

/** hc's `not_found` for the terminal is an ended terminal; anything else (the line, a timeout) stays as it was. */
export function goneOr(error: unknown): unknown {
  const kind = (error as { kind?: unknown } | null)?.kind;
  return kind === "not_found" ? new TerminalGoneError() : error;
}
