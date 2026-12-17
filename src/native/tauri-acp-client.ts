
export interface AcpProcess {
  readonly pid?: number | undefined;
  readonly stdin: {
    write(chunk: string): boolean;
    end(): void;
    on(event: "error", listener: (error: Error) => void): unknown;
  } | null;
  readonly stdout: { on(event: "data", listener: (chunk: string) => void): unknown } | null;
  readonly stderr: { on(event: "data", listener: (chunk: string) => void): unknown } | null;
  on(event: "exit", listener: (code: number | null, signal: string | null) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  kill(signal?: "SIGTERM" | "SIGKILL"): boolean;
}

export class AcpError extends Error {
  readonly code?: number;
  readonly data?: unknown;

  constructor(message: string, code?: number, data?: unknown) {
    super(message);
    this.name = "AcpError";
    this.code = code;
    this.data = data;
  }
}

export class AcpExitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcpExitError";
  }
}

const MAX_LINE_BYTES = 80 * 1024 * 1024;
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const STDERR_TAIL = 4000;

export type AcpRequestHandler = (method: string, params: unknown, id: string | number) => Promise<unknown>;
export type AcpNotificationHandler = (method: string, params: unknown) => void;

export interface AcpClientOptions {
  label?: string;
  log?(message: string, error?: unknown): void;
  onExit?(info: { code: number | null; signal: string | null; stderr: string }): void;
}

interface PendingCall {
  method: string;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer?: ReturnType<typeof setTimeout>;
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
  private readonly label: string;
  private readonly log: (message: string, error?: unknown) => void;
  private readonly child: AcpProcess;

  constructor(child: AcpProcess, options: AcpClientOptions = {}) {
    this.child = child;
    this.label = options.label ?? "agy acp";
    this.log = options.log ?? (() => undefined);
    if (options.onExit) this.exitListeners.add(options.onExit);
    child.stdout?.on("data", (chunk) => this.receive(chunk));
    child.stderr?.on("data", (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL);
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

  get closing(): boolean {
    return this.closingFlag;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  onRequest(handler: AcpRequestHandler): void {
    this.requestHandler = handler;
  }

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
    } catch (error) {
      this.log(`closing ${this.label} input failed`, error);
    }
    if (!this.childExited) this.child.kill("SIGTERM");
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
      this.log(`writing to ${this.label} failed`, error);
    }
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.log(`${this.label} wrote a line past the limit`);
      this.buffer = "";
      return;
    }
    let start = 0;
    let at: number;
    while ((at = this.buffer.indexOf("\n", start)) >= 0) {
      const line = this.buffer.slice(start, at).trim();
      start = at + 1;
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        this.log(`${this.label} wrote a line that is not JSON`);
        continue;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) continue;
      this.dispatch(message as Record<string, unknown>);
    }
    if (start > 0) this.buffer = this.buffer.slice(start);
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
    return new AcpExitError(`${this.label} ended ${when}${detail ? `: ${detail}` : ""}`);
  }
}
