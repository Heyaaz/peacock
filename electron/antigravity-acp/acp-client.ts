/**
 * One `agy acp` process, spoken to over its stdio.
 *
 * ACP is JSON-RPC 2.0 over newline-delimited JSON: requests from this side wait
 * for a matching id, notifications are handed to the session's update handler,
 * and requests from the agent (permissions, file access) are answered by the
 * handler the controller installs. The process ends with the chat.
 */

/** The process the client talks to: a child process, or a fake in tests. */
export interface AcpProcess {
  readonly pid?: number | undefined;
  readonly stdin: {
    write(chunk: string): boolean;
    end(): void;
    on(event: "error", listener: (error: Error) => void): unknown;
  } | null;
  readonly stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  readonly stderr: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown } | null;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

/** A JSON-RPC error the agent returned, or one this client answers with. */
export class AcpError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpError";
  }
}

/** The process ended (or never started) while something waited on it. */
export class AcpExitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpExitError";
  }
}

/** The longest line kept while waiting for its end. */
const MAX_LINE_BYTES = 80 * 1024 * 1024;
/** How long a request waits unless the caller says otherwise. */
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
/** How much stderr is kept to explain an exit. */
const STDERR_TAIL = 4000;

export type AcpRequestHandler = (method: string, params: unknown, id: string | number) => Promise<unknown>;
export type AcpNotificationHandler = (method: string, params: unknown) => void;

export interface AcpClientOptions {
  log?(message: string, error?: unknown): void;
  onExit?(info: { code: number | null; signal: string | null; stderr: string }): void;
}

interface PendingCall {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: NodeJS.Timeout;
}

export class AcpClient {
  private buffer = "";
  private readonly calls = new Map<string | number, PendingCall>();
  private readonly exitListeners = new Set<(info: { code: number | null; signal: string | null; stderr: string }) => void>();
  private sequence = 0;
  private stderrTail = "";
  private exitInfo: { code: number | null; signal: string | null; stderr: string } | undefined;
  private closingFlag = false;
  private childExited = false;
  private requestHandler: AcpRequestHandler | undefined;
  private notificationHandler: AcpNotificationHandler | undefined;
  private readonly log: (message: string, error?: unknown) => void;

  constructor(
    private readonly child: AcpProcess,
    options: AcpClientOptions = {},
  ) {
    this.log = options.log ?? (() => undefined);
    if (options.onExit) this.exitListeners.add(options.onExit);
    child.stdout?.on("data", (chunk) => this.receive(typeof chunk === "string" ? chunk : chunk.toString("utf8")));
    child.stderr?.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + (typeof chunk === "string" ? chunk : chunk.toString("utf8"))).slice(-STDERR_TAIL);
    });
    child.stdin?.on("error", (error) => this.log("stdin", error));
    child.on("error", (error) => {
      this.childExited = true;
      this.ended(null, null, error.message);
    });
    child.on("exit", (code, signal) => {
      this.childExited = true;
      this.ended(code, signal);
    });
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get exited(): boolean {
    return this.exitInfo !== undefined;
  }

  /** Whether `close()` started the exit; an intentional stop is not a failure to report. */
  get closing(): boolean {
    return this.closingFlag;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  /** The agent's requests (permissions, file access) are answered by this handler. */
  onRequest(handler: AcpRequestHandler): void {
    this.requestHandler = handler;
  }

  /** The agent's notifications (`session/update`) are handed here in the order they arrive. */
  onNotification(handler: AcpNotificationHandler): void {
    this.notificationHandler = handler;
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = DEFAULT_CALL_TIMEOUT_MS): Promise<T> {
    if (this.exitInfo) return Promise.reject(this.exitError(`before ${method}`));
    return new Promise<T>((resolve, reject) => {
      const id = ++this.sequence;
      const call: PendingCall = {
        method,
        resolve: (value) => resolve(value as T),
        reject,
      };
      if (timeoutMs > 0) {
        call.timer = setTimeout(() => {
          if (this.calls.get(id) !== call) return;
          this.calls.delete(id);
          reject(new AcpError(`${method} did not answer within ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }
      this.calls.set(id, call);
      this.write({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.exitInfo) return;
    this.write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
  }

  close(): void {
    if (this.closingFlag) return;
    this.closingFlag = true;
    try {
      this.child.stdin?.end();
    } catch {
      // already closed
    }
    this.child.kill("SIGTERM");
    // `close()` stops waiting at once, but a CLI that ignores SIGTERM must not
    // outlive the window. The timer does not hold the process open.
    const force = setTimeout(() => {
      if (!this.childExited) this.child.kill("SIGKILL");
    }, 2_000);
    force.unref();
    this.ended(null, "SIGTERM");
  }

  onExit(listener: (info: { code: number | null; signal: string | null; stderr: string }) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  private write(message: Record<string, unknown>): void {
    try {
      this.child.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.log("writing to agy acp failed", error);
    }
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.log("agy acp wrote a line past the limit");
      this.buffer = "";
      return;
    }
    let at: number;
    while ((at = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, at).trim();
      this.buffer = this.buffer.slice(at + 1);
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        this.log("agy acp wrote a line that is not JSON");
        continue;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) continue;
      this.dispatch(message as Record<string, unknown>);
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    const method = typeof message.method === "string" ? message.method : undefined;
    const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : undefined;
    if (method !== undefined && id !== undefined) {
      void this.answerRequest(method, message.params, id);
      return;
    }
    if (method !== undefined) {
      try {
        this.notificationHandler?.(method, message.params);
      } catch (error) {
        this.log(`could not apply ${method}`, error);
      }
      return;
    }
    if (id === undefined) return;
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    clearTimeout(call.timer);
    const error = message.error;
    if (error && typeof error === "object") {
      const value = error as { code?: unknown; message?: unknown; data?: unknown };
      call.reject(new AcpError(typeof value.message === "string" ? value.message : `${call.method} failed`, typeof value.code === "number" ? value.code : undefined, value.data));
      return;
    }
    call.resolve(message.result);
  }

  private async answerRequest(method: string, params: unknown, id: string | number): Promise<void> {
    const handler = this.requestHandler;
    if (!handler) {
      this.write({ jsonrpc: "2.0", id, error: { code: -32601, message: `No handler for ${method}` } });
      return;
    }
    try {
      const result = await handler(method, params, id);
      this.write({ jsonrpc: "2.0", id, result: result === undefined ? {} : result });
    } catch (error) {
      const value = error as { code?: unknown; message?: unknown };
      this.write({
        jsonrpc: "2.0",
        id,
        error: {
          code: typeof value.code === "number" ? value.code : -32603,
          message: typeof value.message === "string" ? value.message : String(error),
        },
      });
    }
  }

  private ended(code: number | null, signal: string | null, detail?: string): void {
    if (this.exitInfo) return;
    const stderr = detail ? `${this.stderrTail}${this.stderrTail ? "\n" : ""}${detail}` : this.stderrTail;
    this.exitInfo = { code, signal, stderr };
    for (const call of this.calls.values()) {
      clearTimeout(call.timer);
      call.reject(this.exitError(`during ${call.method}`));
    }
    this.calls.clear();
    for (const listener of this.exitListeners) {
      try {
        listener(this.exitInfo);
      } catch (error) {
        this.log("exit listener failed", error);
      }
    }
  }

  private exitError(when: string): AcpExitError {
    const detail = this.stderrTail.trim();
    return new AcpExitError(`agy acp ended ${when}${detail ? `: ${detail}` : ""}`);
  }
}
