import type { TerminalSessionRecord } from "../../shared/terminal-ipc.js";
import type { HcConnection } from "../herdr-core/connection.js";
import type { PassiveTerminalHandle } from "../mesh/routed-terminal-provider.js";

export { TerminalResizedError } from "../mesh/routed-terminal-provider.js";

export interface RemoteTerminalEnd {
  exitCode: number;
  signal?: number;
  disconnected?: boolean;
}

export type RemoteTerminalAttachment = PassiveTerminalHandle;

export interface RemoteTerminalRelay {
  list(): TerminalSessionRecord[];
  get(sessionId: string): TerminalSessionRecord | undefined;
  readScreen(record: TerminalSessionRecord, lines: number): Promise<{ text: string; complete: boolean }>;
  attach(
    record: TerminalSessionRecord,
    handlers: { onData: (data: string) => void; onExit: (end: RemoteTerminalEnd) => void },
  ): Promise<RemoteTerminalAttachment>;
}

export class TerminalNotOpenError extends Error {
  constructor() {
    super("Open this terminal on the desktop first");
    this.name = "TerminalNotOpenError";
  }
}

export class TerminalGoneError extends Error {
  constructor() {
    super("This terminal has ended");
    this.name = "TerminalGoneError";
  }
}

export interface TerminalRelayDeps {
  store: { get(sessionId: string): TerminalSessionRecord | undefined; list(): TerminalSessionRecord[] };
  connect(machineId: string): Promise<Pick<HcConnection, "call">>;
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

  protected located(record: TerminalSessionRecord): { machineId: string; address: string } {
    const current = this.deps.store.get(record.id) ?? record;
    if (!current.machineId) throw new TerminalGoneError();
    if (!current.terminalAddress) throw new TerminalNotOpenError();
    return { machineId: current.machineId, address: current.terminalAddress };
  }
}

export function goneOr(error: unknown): unknown {
  const kind = (error as { kind?: unknown } | null)?.kind;
  return kind === "not_found" ? new TerminalGoneError() : error;
}
