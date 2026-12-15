import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { AcpProcess } from "./tauri-acp-client";
import { parseNativeError } from "./native-bridge";

export const ACP_EVENT_NAME = "native:acp";

type AcpNativeEvent =
  | { kind: "line"; id: string; line: string }
  | { kind: "stderr"; id: string; text: string }
  | { kind: "exit"; id: string; code: number | null; signal: number | null };

function parseAcpEvent(raw: unknown): AcpNativeEvent | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string") return undefined;
  if (value.kind === "line" && typeof value.line === "string") return { kind: "line", id: value.id, line: value.line };
  if (value.kind === "stderr" && typeof value.text === "string") return { kind: "stderr", id: value.id, text: value.text };
  if (value.kind === "exit")
    return {
      kind: "exit",
      id: value.id,
      code: typeof value.code === "number" ? value.code : null,
      signal: typeof value.signal === "number" ? value.signal : null,
    };
  return undefined;
}

const SIGNAL_NAMES: Readonly<Record<number, string>> = { 1: "SIGHUP", 2: "SIGINT", 9: "SIGKILL", 15: "SIGTERM" };

export interface AcpAvailability {
  installed: boolean;
  binary?: string;
  reason?: string;
}

export interface TauriAcpDeps {
  invokeNative?: typeof invoke;
  listenEvents?: (handler: (payload: unknown) => void) => Promise<UnlistenFn>;
}

const defaultListen = (handler: (payload: unknown) => void): Promise<UnlistenFn> =>
  listen<unknown>(ACP_EVENT_NAME, (event) => handler(event.payload));

export async function acpAvailability(invokeNative: typeof invoke = invoke): Promise<AcpAvailability> {
  try {
    const raw = await invokeNative<unknown>("native_acp_available");
    const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    return {
      installed: value.installed === true,
      ...(typeof value.binary === "string" ? { binary: value.binary } : {}),
      ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    };
  } catch (error) {
    return { installed: false, reason: parseNativeError(error).message };
  }
}

class TauriAcpProcess implements AcpProcess {
  pid: number | undefined;
  private readonly dataListeners = new Set<(chunk: string) => void>();
  private readonly errorTextListeners = new Set<(chunk: string) => void>();
  private readonly exitListeners = new Set<(code: number | null, signal: string | null) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private exited = false;
  private stopping = false;
  private unlisten: UnlistenFn | undefined;
  private writes: Promise<void> = Promise.resolve();
  private readonly id: string;
  private readonly invokeNative: typeof invoke;

  constructor(id: string, invokeNative: typeof invoke) {
    this.id = id;
    this.invokeNative = invokeNative;
  }

  readonly stdin = {
    write: (chunk: string): boolean => {
      if (this.exited) return false;
      this.writes = this.writes
        .then(() => this.invokeNative<void>("native_acp_write", { id: this.id, data: chunk }))
        .catch((error: unknown) => {
          for (const listener of this.errorListeners) listener(parseNativeError(error));
        });
      return true;
    },
    end: (): void => {
      this.stop();
    },
    on: (_event: "error", listener: (error: Error) => void): unknown => {
      this.errorListeners.add(listener);
      return undefined;
    },
  };

  readonly stdout = {
    on: (_event: "data", listener: (chunk: string) => void): unknown => {
      this.dataListeners.add(listener);
      return undefined;
    },
  };

  readonly stderr = {
    on: (_event: "data", listener: (chunk: string) => void): unknown => {
      this.errorTextListeners.add(listener);
      return undefined;
    },
  };

  on(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit" | "error", listener: ((code: number | null, signal: string | null) => void) | ((error: Error) => void)): unknown {
    if (event === "exit") this.exitListeners.add(listener as (code: number | null, signal: string | null) => void);
    else this.errorListeners.add(listener as (error: Error) => void);
    return undefined;
  }

  kill(): boolean {
    this.stop();
    return true;
  }

  attach(unlisten: UnlistenFn): void {
    this.unlisten = unlisten;
  }

  handle(event: AcpNativeEvent): void {
    if (event.id !== this.id || this.exited) return;
    if (event.kind === "line") {
      for (const listener of this.dataListeners) listener(`${event.line}\n`);
      return;
    }
    if (event.kind === "stderr") {
      for (const listener of this.errorTextListeners) listener(event.text);
      return;
    }
    this.exited = true;
    this.unlisten?.();
    const signal = event.signal === null ? null : (SIGNAL_NAMES[event.signal] ?? `signal ${event.signal}`);
    for (const listener of this.exitListeners) listener(event.code, signal);
  }

  private stop(): void {
    if (this.stopping || this.exited) return;
    this.stopping = true;
    void this.invokeNative<void>("native_acp_stop", { id: this.id }).catch(() => undefined);
  }
}

let processSequence = 0;

export async function spawnTauriAcp(
  sessionId: string,
  cwd: string,
  deps: TauriAcpDeps = {},
): Promise<AcpProcess> {
  const invokeNative = deps.invokeNative ?? invoke;
  const id = `${sessionId.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 120)}-${Date.now().toString(36)}-${++processSequence}`;
  const child = new TauriAcpProcess(id, invokeNative);
  const unlisten = await (deps.listenEvents ?? defaultListen)((payload) => {
    const event = parseAcpEvent(payload);
    if (event) child.handle(event);
  });
  child.attach(unlisten);
  try {
    const started = await invokeNative<unknown>("native_acp_start", { id, cwd });
    const pid = started && typeof started === "object" ? (started as Record<string, unknown>).pid : undefined;
    child.pid = typeof pid === "number" ? pid : undefined;
  } catch (error) {
    unlisten();
    throw parseNativeError(error);
  }
  return child;
}
