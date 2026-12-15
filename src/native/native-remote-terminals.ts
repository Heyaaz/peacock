import { invoke } from "@tauri-apps/api/core";
import type { AgentSession } from "../../shared/agent-contract";
import { toRemoteSession } from "../../shared/remote-protocol";
import { CoreAttachSession } from "../../electron/herdr-core/attach-session";
import type { HcConnection } from "../../electron/herdr-core/connection";

const PASSIVE_HISTORY_LINES = 1000;
const MAX_DIMENSION = 1000;
const MAX_INPUT_CHARS = 1024 * 1024;
const OUTPUT_FLUSH_MS = 8;
const OUTPUT_FLUSH_CHARS = 32 * 1024;

export type TerminalHostCode = "not-open" | "gone" | "failed" | "resized";

export type TerminalHostResult<T extends object = Record<never, never>> =
  | ({ ok: true } & T)
  | { ok: false; code: TerminalHostCode };

export interface RemoteTerminalConnection {
  hc: Pick<HcConnection, "call" | "open">;
}

export interface NativeRemoteTerminalsOptions {
  listSessions: () => Promise<AgentSession[]>;
  connect: (machineId: string) => Promise<RemoteTerminalConnection>;
  invokeNative?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  schedule?: (callback: () => void, delayMs: number) => unknown;
  cancel?: (handle: unknown) => void;
  log?: (message: string) => void;
}

export interface NativeRemoteTerminals {
  sync(): Promise<void>;
  attach(params: Record<string, unknown>): Promise<TerminalHostResult<{ cols: number; rows: number }>>;
  write(params: Record<string, unknown>): Promise<TerminalHostResult>;
  read(params: Record<string, unknown>): Promise<TerminalHostResult<{ text: string; complete: boolean }>>;
  pause(params: Record<string, unknown>): void;
  resume(params: Record<string, unknown>): void;
  detach(params: Record<string, unknown>): void;
  dispose(): void;
}

interface Attachment {
  attachId: string;
  address: string;
  cols: number;
  rows: number;
  hc: RemoteTerminalConnection["hc"];
  session: CoreAttachSession;
  buffer: string;
  timer: unknown;
  chain: Promise<void>;
  detached: boolean;
}

const changeListeners = new Set<() => void>();

export function subscribeRemoteTerminalsChanged(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

export function emitRemoteTerminalsChanged(): void {
  for (const listener of [...changeListeners]) listener();
}

export function clampDimension(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return 1;
  return Math.min(Math.floor(parsed), MAX_DIMENSION);
}

function hcKind(error: unknown): string | undefined {
  const kind = (error as { kind?: unknown } | null)?.kind;
  return typeof kind === "string" ? kind : undefined;
}

function remoteEnd(code: number | null, reason: Record<string, unknown> | null | undefined) {
  const why = typeof reason?.reason === "string" ? reason.reason : undefined;
  const signal = typeof reason?.signal === "number" ? reason.signal : undefined;
  const finished = typeof reason?.finished_ms === "number";
  if (typeof code === "number") return { exitCode: code, ...(signal === undefined ? {} : { signal }) };
  if (finished || why === "killed" || why === "exited" || why === "server_stop") {
    return {
      exitCode: signal === undefined ? 0 : 128 + signal,
      ...(signal === undefined ? {} : { signal }),
    };
  }
  return { exitCode: 0, disconnected: true };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

export function remoteTerminalRecords(sessions: readonly AgentSession[]): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const session of sessions) {
    if (!session.machineId || (session.agentKind ?? "shell") !== "shell") continue;
    const { terminalAddress: _address, ...row } = toRemoteSession(session) as AgentSession & {
      terminalAddress?: string;
    };
    records.push({
      id: session.id,
      machineId: session.machineId,
      agentKind: session.agentKind ?? "shell",
      row,
    });
  }
  return records;
}

export function createNativeRemoteTerminals(options: NativeRemoteTerminalsOptions): NativeRemoteTerminals {
  const invokeNative = options.invokeNative ?? invoke;
  const schedule = options.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const cancel = options.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const log = options.log ?? ((message) => console.warn(message));
  const attachments = new Map<string, Attachment>();

  const locate = async (
    sessionId: string,
  ): Promise<{ machineId: string; address: string } | { code: "gone" | "not-open" }> => {
    const sessions = await options.listSessions();
    const session = sessions.find((candidate) => candidate.id === sessionId);
    if (!session?.machineId) return { code: "gone" };
    if (!session.terminalAddress) return { code: "not-open" };
    return { machineId: session.machineId, address: session.terminalAddress };
  };

  const failure = (error: unknown): { ok: false; code: TerminalHostCode } => {
    if (hcKind(error) === "not_found") return { ok: false, code: "gone" };
    log("remote terminal operation failed: " + (error instanceof Error ? error.message : String(error)));
    return { ok: false, code: "failed" };
  };

  const send = (attachment: Attachment, task: () => Promise<unknown>): void => {
    attachment.chain = attachment.chain.then(async () => {
      try {
        await task();
      } catch {
        drop(attachment);
      }
    });
  };

  const flush = (attachment: Attachment): void => {
    if (attachment.timer !== undefined) {
      cancel(attachment.timer);
      attachment.timer = undefined;
    }
    if (!attachment.buffer) return;
    const data = attachment.buffer;
    attachment.buffer = "";
    send(attachment, () => invokeNative("native_remote_terminal_output", { attachId: attachment.attachId, data }));
  };

  const drop = (attachment: Attachment): void => {
    if (attachment.detached) return;
    attachment.detached = true;
    if (attachment.timer !== undefined) cancel(attachment.timer);
    attachment.timer = undefined;
    attachment.buffer = "";
    attachments.delete(attachment.attachId);
    attachment.session.kill();
  };

  const output = (attachment: Attachment, data: string): void => {
    if (attachment.detached) return;
    attachment.buffer += data;
    if (attachment.buffer.length >= OUTPUT_FLUSH_CHARS) {
      flush(attachment);
      return;
    }
    attachment.timer ??= schedule(() => {
      attachment.timer = undefined;
      flush(attachment);
    }, OUTPUT_FLUSH_MS);
  };

  const exited = (attachment: Attachment, code: number | null, reason: Record<string, unknown> | null | undefined): void => {
    if (attachment.detached) return;
    flush(attachment);
    const end = remoteEnd(code, reason) as { exitCode: number; signal?: number; disconnected?: boolean };
    attachment.detached = true;
    attachments.delete(attachment.attachId);
    send(attachment, () =>
      invokeNative("native_remote_terminal_exit", {
        attachId: attachment.attachId,
        exitCode: end.exitCode,
        signal: end.signal ?? null,
        disconnected: end.disconnected ?? null,
      }),
    );
  };

  return {
    async sync() {
      const sessions = await options.listSessions();
      await invokeNative("native_remote_terminals_sync", { records: remoteTerminalRecords(sessions) });
    },

    async attach(params) {
      const attachId = text(params.attachId);
      const sessionId = text(params.sessionId);
      if (!attachId || !sessionId || attachments.has(attachId)) return { ok: false, code: "failed" };
      try {
        const located = await locate(sessionId);
        if ("code" in located) return { ok: false, code: located.code };
        const { hc } = await options.connect(located.machineId);
        const listed = await hc.call("terminal.list", {});
        const live = listed.terminals.find((terminal) => terminal.address === located.address && terminal.finished_ms == null);
        if (!live) return { ok: false, code: "gone" };
        const cols = clampDimension(live.cols);
        const rows = clampDimension(live.rows);
        const attachment: Attachment = {
          attachId,
          address: located.address,
          cols,
          rows,
          hc,
          buffer: "",
          timer: undefined,
          chain: Promise.resolve(),
          detached: false,
          session: undefined as unknown as CoreAttachSession,
        };
        attachment.session = new CoreAttachSession({
          hc,
          terminal: located.address,
          cols,
          rows,
          passive: true,
          history: PASSIVE_HISTORY_LINES,
          onData: (data) => output(attachment, data),
          onExit: (code, reason) => exited(attachment, code, reason),
        });
        attachments.set(attachId, attachment);
        return { ok: true, cols, rows };
      } catch (error) {
        return failure(error);
      }
    },

    async write(params) {
      const attachment = attachments.get(text(params.attachId) ?? "");
      if (!attachment || attachment.detached) return { ok: false, code: "gone" };
      const data = params.data;
      if (typeof data !== "string" || !data || data.length > MAX_INPUT_CHARS) return { ok: true };
      try {
        const now = await attachment.hc.call("terminal.get", { terminal: attachment.address });
        if (now.finished_ms != null) return { ok: false, code: "gone" };
        if (clampDimension(now.cols) !== attachment.cols || clampDimension(now.rows) !== attachment.rows) {
          return { ok: false, code: "resized" };
        }
        if (attachment.detached) return { ok: false, code: "gone" };
        attachment.session.write(data);
        return { ok: true };
      } catch (error) {
        return failure(error);
      }
    },

    async read(params) {
      const sessionId = text(params.sessionId);
      const lines = typeof params.lines === "number" ? params.lines : 200;
      if (!sessionId) return { ok: false, code: "gone" };
      try {
        const located = await locate(sessionId);
        if ("code" in located) return { ok: false, code: located.code };
        const { hc } = await options.connect(located.machineId);
        const read = await hc.call("terminal.read", { terminal: located.address, lines });
        return { ok: true, text: read.text, complete: read.complete };
      } catch (error) {
        return failure(error);
      }
    },

    pause(params) {
      const attachment = attachments.get(text(params.attachId) ?? "");
      if (attachment && !attachment.detached) attachment.session.pause();
    },

    resume(params) {
      const attachment = attachments.get(text(params.attachId) ?? "");
      if (attachment && !attachment.detached) attachment.session.resume();
    },

    detach(params) {
      const attachment = attachments.get(text(params.attachId) ?? "");
      if (attachment) drop(attachment);
    },

    dispose() {
      for (const attachment of [...attachments.values()]) drop(attachment);
    },
  };
}
