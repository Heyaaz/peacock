import {
  terminalColorEnvironment,
  type TerminalSessionRecord,
} from "../../shared/terminal-ipc.js";
import { CoreAttachSession } from "../herdr-core/attach-session.js";
import { HcError, type HcConnection } from "../herdr-core/connection.js";
import { AGENT_LABEL, SESSION_LABEL, type TerminalBindingStore } from "../herdr-core/terminals.js";
import type { SessionTerminalProvider, SessionTerminalRequest, TerminalHandle } from "../terminal-backend.js";
import type { TerminalControlFrame } from "../terminal-session.js";
import { clampTerminalDimension, TERMINAL_MAX_INPUT_CHARS } from "../terminal-shell.js";
import type { RemoteMachineManager } from "./remote-machine-manager.js";

function remoteEndOf(code: number | null, reason: Record<string, unknown> | null | undefined) {
  const why = typeof reason?.reason === "string" ? reason.reason : undefined;
  const signal = typeof reason?.signal === "number" ? reason.signal : undefined;
  const finished = typeof reason?.finished_ms === "number";
  if (typeof code === "number") return { exitCode: code, ...(signal === undefined ? {} : { signal }) };
  if (finished || why === "killed" || why === "exited" || why === "server_stop") {
    return { exitCode: signal === undefined ? 0 : 128 + signal, ...(signal === undefined ? {} : { signal }) };
  }
  return { exitCode: 0, disconnected: true };
}

/** Scrollback a phone's attach starts with: enough to read back, less to send over the mesh and the tailnet. */
const PASSIVE_HISTORY_LINES = 1000;

/** The terminal changed size since a passive viewer attached at the old one: it attaches again, at the new one. */
export class TerminalResizedError extends Error {
  constructor() {
    super("The terminal changed size; attach again");
    this.name = "TerminalResizedError";
  }
}

/**
 * A passive viewer's hold on another computer's terminal (mobile M4). It can type, pause and let go; it has
 * no way to resize the terminal or end it.
 */
export interface PassiveTerminalHandle {
  readonly cols: number;
  readonly rows: number;
  /**
   * Types `data`, once hc says the terminal still has the size this viewer attached at: typing makes the viewer
   * hc's active one, and an active viewer of an old size would take the terminal back to it.
   * Throws {@link TerminalResizedError} when it does not, before anything is typed.
   */
  write(data: string): Promise<void>;
  pause(): void;
  resume(): void;
  detach(): void;
}

/**
 * Routes terminal session operations to either the local Mac's `HcSessionTerminals`
 * or a paired Doriterm remote machine (Windows PC / Home Mac) over E2EE Relay.
 */
export class RoutedTerminalProvider implements SessionTerminalProvider {
  constructor(
    private readonly local: SessionTerminalProvider | undefined,
    private readonly remote: RemoteMachineManager,
    private readonly store: TerminalBindingStore,
  ) {}

  async open(request: SessionTerminalRequest): Promise<TerminalHandle> {
    const record = this.store.get(request.record.id) ?? request.record;
    if (!record.machineId) {
      if (!this.local) throw new Error("Local herdr-core provider is unavailable");
      return this.local.open(request);
    }
    return this.openRemote(record, request);
  }

  async kill(record: TerminalSessionRecord): Promise<void> {
    const stored = this.store.get(record.id) ?? record;
    if (!stored.machineId) {
      await this.local?.kill(stored);
      return;
    }
    if (!stored.terminalAddress) return;
    try {
      const hc = await this.remote.connect(stored.machineId);
      await hc.call("terminal.kill", { terminal: stored.terminalAddress });
    } catch {
      // remote machine may already be offline or terminal already gone
    } finally {
      this.store.bindTerminal(stored.id, undefined);
    }
  }

  async killAll(): Promise<number> {
    return (await this.local?.killAll()) ?? 0;
  }

  /**
   * Attaches a passive viewer (a phone, mobile M4) to the terminal another computer already runs for
   * `record`, at the size it has now. Unlike `open` it never starts, restarts or ends one: a terminal that is
   * not there (or has finished) throws, and the caller tells the phone so.
   */
  async attachExisting(
    record: TerminalSessionRecord,
    handlers: { onData: (data: string) => void; onExit: (end: ReturnType<typeof remoteEndOf>) => void },
  ): Promise<PassiveTerminalHandle> {
    const stored = this.store.get(record.id) ?? record;
    if (!stored.machineId || !stored.terminalAddress) throw new Error("This terminal is not open on its computer");
    const address = stored.terminalAddress;
    const hc = await this.remote.connect(stored.machineId);
    const live = await this.findTerminal(hc, address);
    if (!live) throw new HcError("not_found", `terminal ${address} is not running`);
    const cols = clampTerminalDimension(live.cols);
    const rows = clampTerminalDimension(live.rows);
    let detached = false;
    const session = new CoreAttachSession({
      hc,
      terminal: address,
      cols,
      rows,
      passive: true,
      history: PASSIVE_HISTORY_LINES,
      onData: (data) => {
        if (!detached) handlers.onData(data);
      },
      onExit: (code, reason) => {
        if (detached) return;
        detached = true;
        handlers.onExit(remoteEndOf(code, reason));
      },
    });
    return {
      cols,
      rows,
      write: async (data) => {
        if (detached) throw new Error("This attach has ended");
        if (typeof data !== "string" || !data || data.length > TERMINAL_MAX_INPUT_CHARS) return;
        const now = await hc.call("terminal.get", { terminal: address });
        if (now.finished_ms != null) throw new HcError("not_found", `terminal ${address} has finished`);
        if (clampTerminalDimension(now.cols) !== cols || clampTerminalDimension(now.rows) !== rows)
          throw new TerminalResizedError();
        if (detached) throw new Error("This attach has ended");
        session.write(data);
      },
      pause: () => {
        if (!detached) session.pause();
      },
      resume: () => {
        if (!detached) session.resume();
      },
      detach: () => {
        if (detached) return;
        detached = true;
        session.kill();
      },
    };
  }

  private async openRemote(
    record: TerminalSessionRecord,
    request: SessionTerminalRequest,
  ): Promise<TerminalHandle> {
    const machineId = record.machineId!;
    const hc = await this.remote.connect(machineId);
    const coreId = this.remote.coreInfo(machineId)?.core.id ?? machineId;

    let address = record.terminalAddress;
    let existing = address ? await this.findTerminal(hc, address) : undefined;
    if (existing && request.restart) {
      await hc.call("terminal.kill", { terminal: existing.address }).catch(() => undefined);
      existing = undefined;
    }

    if (!existing) {
      const cols = clampTerminalDimension(request.cols ?? 80);
      const rows = clampTerminalDimension(request.rows ?? 24);
      const cwd = record.workspace && record.workspace !== "~" ? record.workspace : undefined;
      const argv = record.remoteArgv && record.remoteArgv.length > 0 ? record.remoteArgv : undefined;
      const env = terminalColorEnvironment(request.colorScheme);
      const started = await hc.call("terminal.run", {
        ...(argv ? { argv } : {}),
        ...(cwd ? { cwd } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        labels: { [SESSION_LABEL]: record.id, [AGENT_LABEL]: record.agentKind ?? "shell" },
        no_parent: true,
        no_notify: true,
        size: { cols, rows },
      });
      address = started.address;
      this.store.bindTerminal(record.id, { coreId, terminalAddress: address });
    } else if (record.coreId !== coreId || record.terminalAddress !== existing.address) {
      address = existing.address;
      this.store.bindTerminal(record.id, { coreId, terminalAddress: address });
    }

    return this.attachRemote(hc, address!, request);
  }

  private async findTerminal(hc: HcConnection, address: string) {
    const listed = await hc.call("terminal.list", {});
    return listed.terminals.find((t) => t.address === address && t.finished_ms == null);
  }

  private attachRemote(
    hc: HcConnection,
    address: string,
    request: SessionTerminalRequest,
  ): TerminalHandle {
    let detached = false;
    let cols = clampTerminalDimension(request.cols ?? 80);
    let rows = clampTerminalDimension(request.rows ?? 24);
    let paused = false;

    const session = new CoreAttachSession({
      hc,
      terminal: address,
      cols,
      rows,
      onData: (data) => {
        if (!detached) request.onData(data);
      },
      onExit: (code, reason) => {
        if (detached) return;
        detached = true;
        request.onExit(remoteEndOf(code, reason));
      },
    });

    return {
      handle: (frame: TerminalControlFrame) => {
        if (detached) return;
        if (frame.t === "i") {
          if (typeof frame.d !== "string" || !frame.d || frame.d.length > TERMINAL_MAX_INPUT_CHARS) return;
          session.write(frame.d);
        } else if (frame.t === "r") {
          const nextCols = clampTerminalDimension(frame.c);
          const nextRows = clampTerminalDimension(frame.r);
          if (nextCols === cols && nextRows === rows) return;
          cols = nextCols;
          rows = nextRows;
          session.resize(cols, rows);
        } else if (frame.t === "p" && frame.paused !== paused) {
          paused = frame.paused;
          if (paused) session.pause();
          else session.resume();
        }
      },
      detach: () => {
        if (detached) return;
        detached = true;
        session.kill();
      },
      kill: () => {
        if (!detached) {
          detached = true;
          session.kill();
        }
        void hc.call("terminal.kill", { terminal: address }).catch(() => undefined);
      },
    };
  }
}
