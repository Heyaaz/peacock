import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";


const LIFECYCLE_GLOBALS = new Set([
  "session.create",
  "session.fork",
  "session.resume",
  "session.close",
  "session.delete",
]);

export async function brokerExec(
  executable: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    signal?: AbortSignal;
    terminateAfterResponse?: boolean;
  },
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new SdkCliError("aborted", "GJC CLI operation was detached."));
      return;
    }
    const child = spawn(executable, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error, value?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      child.stdout.removeAllListeners();
      child.stderr.removeAllListeners();
      if (error) {
        child.kill("SIGTERM");
        reject(error);
        return;
      }
      if (options.terminateAfterResponse) child.kill("SIGTERM");
      resolve(value ?? "");
    };
    const abort = (): void => {
      child.kill("SIGTERM");
      finish(new SdkCliError("aborted", "GJC CLI operation was detached."));
    };
    options.signal?.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      const timeout = `GJC control timed out after ${options.timeoutMs}ms`;
      const isSessionSend = args[0] === "sdk" && args[1] === "session" && args[2] === "send";
      finish(
        isSessionSend
          ? new SdkCliError(
              "uncertain_after_send",
              `${timeout}; request outcome is unknown because the send may have been delivered.`,
            )
          : new Error(timeout),
      );
    }, options.timeoutMs);
    const settleIfComplete = (): void => {
      const text = stdout.trim();
      if (!text) return;
      try {
        JSON.parse(text);
      } catch {
        return;
      }
      finish(undefined, stdout);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      settleIfComplete();
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", (error) => finish(error));
    child.once("close", (code) => {
      if (settled) return;
      const text = stdout.trim();
      if (text) {
        try {
          JSON.parse(text);
          finish(undefined, stdout);
        } catch {
          const reason = stderr.trim();
          if (reason) {
            finish(new Error(reason));
            return;
          }
          finish(undefined, stdout);
        }
        return;
      }
      finish(
        new Error(
          stderr.trim() || `GJC control exited with code ${code ?? "unknown"}`,
        ),
      );
    });
  });
}

export class SdkCliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
    readonly diagnostics: readonly { code: string }[] = [],
    readonly outcomeCertainty?: string,
  ) {
    super(message);
    this.name = "SdkCliError";
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function parseEnvelope(stdout: string, label: string): Record<string, unknown> {
  const text = stdout.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SdkCliError(
      "invalid_response",
      `GJC ${label} response was not valid JSON`,
    );
  }
  const record = asRecord(parsed);
  if (!record)
    throw new SdkCliError(
      "invalid_response",
      `GJC ${label} response was not an object`,
    );
  if (record.ok === false) {
    const error = asRecord(record.error);
    const code =
      typeof error?.code === "string" ? error.code : "operation_failed";
    const message =
      typeof error?.message === "string"
        ? error.message
        : `GJC ${label} failed`;
    const diagnostics = Array.isArray(record.diagnostics)
      ? record.diagnostics.flatMap((value) => {
          const diagnostic = asRecord(value);
          return typeof diagnostic?.code === "string" ? [{ code: diagnostic.code }] : [];
        })
      : [];
    throw new SdkCliError(code, message, asRecord(error?.details), diagnostics,
      typeof error?.outcomeCertainty === "string" ? error.outcomeCertainty : undefined);
  }
  return record;
}

export function envelopeResult(
  envelope: Record<string, unknown>,
): Record<string, unknown> | undefined {
  return asRecord(envelope.result);
}

export interface QueryPage {
  items: unknown[];
  complete: boolean;
  cursor?: string;
}

export function envelopePage(envelope: Record<string, unknown>): QueryPage {
  const page = asRecord(envelope.page) ?? asRecord(envelopeResult(envelope)?.page);
  if (!page) {
    const result = envelopeResult(envelope);
    const items = Array.isArray(result?.items) ? result.items : [];
    return { items, complete: true };
  }
  const cursor =
    typeof page.continuationCursor === "string" && page.continuationCursor
      ? page.continuationCursor
      : undefined;
  return {
    items: Array.isArray(page.items) ? page.items : [],
    complete: page.complete === true || cursor === undefined,
    ...(cursor ? { cursor } : {}),
  };
}

export interface SdkCliOptions {
  executable: string;
  repo: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  requestTimeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 8_000;

export interface SdkSessionRow {
  sessionId: string;
  repo?: string;
  worktreeRoot?: string;
  stateRoot?: string;
  endpointGeneration?: number;
  pid?: number;
  live: boolean;
  deleted: boolean;
  indexSeq?: number;
  endpointMtimeMs?: number;
  activityAt?: number;
  activityState?: "active" | "idle";
  terminalUncertain?: boolean;
  ambiguous?: boolean;
}

function rowFromIndex(value: unknown): SdkSessionRow | undefined {
  const record = asRecord(value);
  if (!record || typeof record.sessionId !== "string") return undefined;
  const locator = asRecord(record.locator);
  const activity = asRecord(record.activity);
  const repo =
    typeof locator?.repo === "string"
      ? locator.repo
      : typeof locator?.cwd === "string"
        ? locator.cwd
        : undefined;
  return {
    sessionId: record.sessionId,
    ...(repo ? { repo } : {}),
    ...(typeof locator?.worktreeRoot === "string"
      ? { worktreeRoot: locator.worktreeRoot }
      : {}),
    ...(typeof locator?.stateRoot === "string"
      ? { stateRoot: locator.stateRoot }
      : {}),
    ...(typeof record.endpointGeneration === "number"
      ? { endpointGeneration: record.endpointGeneration }
      : {}),
    ...(typeof record.pid === "number" ? { pid: record.pid } : {}),
    live: record.live === true,
    deleted: record.deleted === true,
    ...(typeof record.indexSeq === "number"
      ? { indexSeq: record.indexSeq }
      : {}),
    ...(typeof record.endpointMtimeMs === "number"
      ? { endpointMtimeMs: record.endpointMtimeMs }
      : {}),
    ...(typeof activity?.at === "number" ? { activityAt: activity.at } : {}),
    ...(activity?.state === "active" || activity?.state === "idle"
      ? { activityState: activity.state }
      : {}),
    ...(record.terminalUncertain === true ? { terminalUncertain: true } : {}),
    ...(record.ambiguous === true ? { ambiguous: true } : {}),
  };
}

export function isLifecycleUncertain(error: unknown): boolean {
  if (error instanceof SdkCliError) {
    if (error.code === "terminal_uncertain") return true;
    if (error.code !== "operation_failed") return false;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /terminal_uncertain|could not be verified|could not be established|requires reconciliation/iu.test(
    message,
  );
}

export function isSessionUnreachable(error: unknown): boolean {
  if (error instanceof SdkCliError)
    return (
      error.code === "endpoint_stale" ||
      error.code === "session_unavailable" ||
      error.code === "provider_lease_conflict" ||
      error.code === "endpoint_unavailable"
    );
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /endpoint_stale|stale or unavailable|provider_lease_conflict|no attachment|not attached|unavailable through the session Router|session_unavailable/iu.test(
    message,
  );
}

export function isSessionMissing(error: unknown): boolean {
  if (error instanceof SdkCliError)
    return (
      error.code === "session_deleted" || error.code === "session_not_found"
    );
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /session_deleted|was deleted|not indexed by the broker/iu.test(message);
}

export class GjcSdkCli {
  exec = brokerExec;

  constructor(private readonly options: SdkCliOptions) {}

  get executable(): string {
    return this.options.executable;
  }

  get env(): NodeJS.ProcessEnv {
    return this.options.env;
  }

  async observeTools(
    sessionId: string,
    onEvent: (kind: string, payload: Record<string, unknown>) => void,
    signal: AbortSignal,
    repo = this.options.repo,
  ): Promise<void> {
    if (signal.aborted) return;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.options.executable,
        ["sdk", "serve", "--stdio", "--session", sessionId],
        { cwd: repo, env: this.options.env, stdio: ["pipe", "pipe", "pipe"] });
      let buffer = "";
      let settled = false;
      const finish = (error?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(handshake);
        signal.removeEventListener("abort", abort);
        child.kill("SIGTERM");
        if (error) reject(error); else resolve();
      };
      const abort = (): void => finish();
      const handshake = setTimeout(() => finish(new Error("GJC tool observer handshake timed out")), 12_000);
      signal.addEventListener("abort", abort, { once: true });
      child.stdin.on("error", (error) => finish(error));
      child.stderr.resume();
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (settled) return;
        buffer += chunk;
        if (Buffer.byteLength(buffer) > 16 * 1024 * 1024) {
          finish(new Error("GJC tool observer frame exceeded 16 MiB"));
          return;
        }
        let boundary: number;
        while ((boundary = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, boundary).trim();
          buffer = buffer.slice(boundary + 1);
          if (!line) continue;
          try {
            const frame = asRecord(JSON.parse(line));
            if (frame?.type === "hello") {
              child.stdin.write(`${JSON.stringify({ type: "hello", protocolVersion: 3, capabilities: ["turn_stream", "tool_activity_v2", "session_host_observer_v1"] })}\n`);
              child.stdin.write(`${JSON.stringify({ type: "event_replay", id: "gajae-tool-observer", capabilities: ["turn_stream", "session_host_observer_v1"] })}\n`);
            } else if (frame?.type === "event_replay_result" && frame.id === "gajae-tool-observer") {
              if (frame.ok !== true) throw new Error("GJC refused tool observer capabilities");
              clearTimeout(handshake);
            } else if (frame?.type === "turn_stream") {
              onEvent("turn_stream", frame);
            } else if (frame?.type === "event" && typeof frame.kind === "string") {
              const payload = asRecord(frame.payload);
              if (
                payload &&
                (["message_update", "message_end", "turn_stream"].includes(frame.kind) ||
                  frame.kind === "tool_execution_start" ||
                  frame.kind === "tool_execution_update" ||
                  frame.kind === "tool_execution_end" ||
                  frame.kind === "workflow_gate")
              )
                onEvent(frame.kind, payload);
            }
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
            return;
          }
        }
      });
      child.once("error", (error) => finish(error));
      child.once("close", () => finish());
      if (signal.aborted) finish();
    });
  }

  private repoFor(repo?: string): string {
    return repo ?? this.options.repo;
  }

  private get timeoutMs(): number {
    return this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private get requestTimeoutMs(): number {
    return this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private async run(
    args: string[],
    label: string,
    overrides?: {
      repo?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
      terminateAfterResponse?: boolean;
    },
  ): Promise<Record<string, unknown>> {
    const repo = overrides?.repo ?? this.options.repo;
    const stdout = await this.exec(
      this.options.executable,
      [...args, "--json"],
      {
        cwd: repo,
        env: this.options.env,
        timeoutMs: overrides?.timeoutMs ?? this.timeoutMs,
        ...(overrides?.signal ? { signal: overrides.signal } : {}),
        ...(overrides?.terminateAfterResponse
          ? { terminateAfterResponse: true }
          : {}),
      },
    );
    return parseEnvelope(stdout, label);
  }

  async version(): Promise<string> {
    const stdout = await this.exec(this.options.executable, ["--version"], {
      cwd: this.options.repo,
      env: this.options.env,
      timeoutMs: 4_000,
    });
    const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/u.exec(stdout);
    if (!match)
      throw new SdkCliError(
        "invalid_response",
        "GJC did not report a version",
      );
    return match[1];
  }

  async listSessions(options?: {
    repo?: string;
    scope?: "repo" | "cwd" | "worktree" | "all";
  }): Promise<SdkSessionRow[]> {
    const rows: SdkSessionRow[] = [];
    const seen = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 4096; page += 1) {
      const envelope = await this.run(
        [
          "sdk",
          "session",
          "list",
          "--scope",
          options?.scope ?? "cwd",
          "--repo",
          this.repoFor(options?.repo),
          ...(cursor ? ["--cursor", cursor] : []),
        ],
        "session list",
        options?.repo ? { repo: options.repo } : undefined,
      );
      const result = envelopeResult(envelope);
      for (const entry of Array.isArray(result?.sessions) ? result.sessions : []) {
        const row = rowFromIndex(entry);
        if (!row || seen.has(row.sessionId)) continue;
        seen.add(row.sessionId);
        rows.push(row);
      }
      const next =
        typeof result?.continuationCursor === "string" &&
        result.continuationCursor
          ? result.continuationCursor
          : undefined;
      if (!next) break;
      if (seenCursors.has(next))
        throw new SdkCliError(
          "incomplete_scan",
          "GJC session list repeated a continuation cursor.",
        );
      seenCursors.add(next);
      cursor = next;
      if (page === 4095)
        throw new SdkCliError(
          "incomplete_scan",
          "GJC session list exceeded the continuation safety bound.",
        );
    }
    return rows;
  }

  async inspectSession(
    sessionId: string,
    options?: { repo?: string },
  ): Promise<SdkSessionRow | undefined> {
    try {
      const envelope = await this.run(
        ["sdk", "session", "inspect", sessionId],
        "session inspect",
        options?.repo ? { repo: options.repo } : undefined,
      );
      const result = envelopeResult(envelope);
      return rowFromIndex(result?.session ?? result);
    } catch (error) {
      if (isSessionMissing(error)) return undefined;
      throw error;
    }
  }

  async clearWorkflow(
    sessionId: string,
    skill: string,
    options?: { repo?: string },
  ): Promise<void> {
    let reply: Record<string, unknown> | undefined;
    try {
      const stdout = await this.exec(
        this.options.executable,
        ["state", "clear", "--mode", skill, "--session-id", sessionId, "--json"],
        {
          cwd: this.repoFor(options?.repo),
          env: this.options.env,
          timeoutMs: this.timeoutMs,
        },
      );
      reply = asRecord(JSON.parse(stdout));
    } catch {
      reply = undefined;
    }
    if (reply?.ok !== true || reply.active !== false)
      throw new Error("GJC가 워크플로 상태를 지우지 못했습니다.");
  }

  async send(
    sessionId: string,
    text: string,
    options?: { repo?: string; opRef?: string; timeoutMs?: number },
  ): Promise<{ operationRef: string; status: string; turnId?: string }> {
    const opRef = options?.opRef ?? freshOperationRef();
    const envelope = await this.run(
      [
        "sdk",
        "session",
        "send",
        sessionId,
        "--text",
        text,
        "--op-ref",
        opRef,
        "--timeout-ms",
        String(this.requestTimeoutMs),
      ],
      "session send",
      {
        ...(options?.repo ? { repo: options.repo } : {}),
        ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      },
    );
    const result = envelopeResult(envelope);
    const receipt = asRecord(result?.receipt);
    return {
      operationRef:
        typeof result?.operationRef === "string" ? result.operationRef : opRef,
      status: typeof result?.status === "string" ? result.status : "accepted",
      ...(typeof receipt?.turnId === "string" ? { turnId: receipt.turnId } : {}),
    };
  }

  async promptStatus(
    sessionId: string,
    operationRef: string,
    options?: { repo?: string },
  ): Promise<{
    status: string;
    completed: boolean;
    started: boolean;
    error?: { code?: string; message?: string };
  }> {
    const envelope = await this.run(
      ["sdk", "session", "status", sessionId, operationRef],
      "session status",
      options?.repo ? { repo: options.repo } : undefined,
    );
    const result = envelopeResult(envelope);
    const status = asRecord(result?.status);
    const summary = asRecord(result?.summary);
    const error = asRecord(status?.error);
    return {
      status: typeof status?.status === "string" ? status.status : "unknown",
      completed: summary?.completed === true,
      started: typeof status?.startedAt === "number",
      ...(error
        ? {
            error: {
              ...(typeof error.code === "string" ? { code: error.code } : {}),
              ...(typeof error.message === "string"
                ? { message: error.message }
                : {}),
            },
          }
        : {}),
    };
  }

  async tail(
    sessionId: string,
    options?: {
      repo?: string;
      cursor?: string;
      afterTranscriptId?: string;
      untilIdle?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<{
    source: string;
    terminal: boolean;
    items: Array<{ kind: string; payload: unknown; generation?: number; seq?: number }>;
    checkpointToken?: string;
    gap?: Record<string, unknown>;
  }> {
    const windowMs = options?.timeoutMs ?? 8_000;
    const envelope = await this.run(
      [
        "sdk",
        "session",
        "tail",
        sessionId,
        "--all-events",
        ...(options?.untilIdle === false ? [] : ["--until-idle"]),
        ...(options?.cursor ? ["--cursor", options.cursor] : []),
        ...(options?.cursor && options.afterTranscriptId
          ? ["--after-transcript-id", options.afterTranscriptId]
          : []),
        "--timeout-ms",
        String(windowMs),
      ],
      "session tail",
      {
        ...(options?.repo ? { repo: options.repo } : {}),
        timeoutMs: windowMs + 6_000,
        ...(options?.signal ? { signal: options.signal } : {}),
        terminateAfterResponse: true,
      },
    );
    const result = envelopeResult(envelope) ?? {};
    const checkpoint = asRecord(result.checkpoint);
    const checkpointToken =
      typeof result.cursor === "string" && result.cursor
        ? result.cursor
        : typeof checkpoint?.checkpointToken === "string"
          ? checkpoint.checkpointToken
          : undefined;
    const items: Array<{
      kind: string;
      payload: unknown;
      generation?: number;
      seq?: number;
    }> = [];
    for (const entry of Array.isArray(result.items) ? result.items : []) {
      const record = asRecord(entry);
      if (!record || typeof record.kind !== "string") continue;
      items.push({
        kind: record.kind,
        payload: record.payload,
        ...(typeof record.generation === "number"
          ? { generation: record.generation }
          : {}),
        ...(typeof record.seq === "number" ? { seq: record.seq } : {}),
      });
    }
    return {
      source: typeof result.source === "string" ? result.source : "session",
      terminal: result.terminal === true,
      items,
      ...(typeof checkpointToken === "string"
        ? { checkpointToken }
        : {}),
      ...(asRecord(result.gap) ? { gap: asRecord(result.gap) } : {}),
    };
  }

  async rawControl(
    sessionId: string,
    operation: string,
    input: Record<string, unknown> = {},
    options?: {
      repo?: string;
      idempotencyKey?: string;
      confirm?: boolean;
      timeoutMs?: number;
    },
  ): Promise<Record<string, unknown> | undefined> {
    const envelope = await this.run(
      [
        "sdk",
        "session",
        "raw",
        "control",
        sessionId,
        "--op",
        operation,
        "--json-input",
        JSON.stringify(input),
        ...(options?.idempotencyKey
          ? ["--idempotency-key", options.idempotencyKey]
          : []),
        ...(options?.confirm ? ["--confirm"] : []),
        "--timeout-ms",
        String(options?.timeoutMs ?? this.requestTimeoutMs),
      ],
      operation,
      {
        repo: this.repoFor(options?.repo),
        ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      },
    );
    return envelopeResult(envelope);
  }

  async rawQuery(
    sessionId: string,
    query: string,
    input: Record<string, unknown> = {},
    options?: { repo?: string; cursor?: string; timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    return await this.run(
      [
        "sdk",
        "session",
        "raw",
        "query",
        sessionId,
        "--query",
        query,
        "--json-input",
        JSON.stringify(input),
        ...(options?.cursor ? ["--cursor", options.cursor] : []),
        "--timeout-ms",
        String(this.requestTimeoutMs),
      ],
      query,
      {
        ...(options?.repo ? { repo: options.repo } : {}),
        ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      },
    );
  }

  async queryItems(
    sessionId: string,
    query: string,
    input: Record<string, unknown> = {},
    options?: { repo?: string },
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 4096; page += 1) {
      const envelope = await this.rawQuery(sessionId, query, input, {
        ...(options?.repo ? { repo: options.repo } : {}),
        ...(cursor ? { cursor } : {}),
      });
      const { items: pageItems, complete, cursor: next } = envelopePage(envelope);
      items.push(...pageItems);
      if (complete || !next) break;
      if (seenCursors.has(next))
        throw new SdkCliError(
          "incomplete_query",
          `GJC ${query} repeated a continuation cursor.`,
        );
      seenCursors.add(next);
      cursor = next;
      if (page === 4095)
        throw new SdkCliError(
          "incomplete_query",
          `GJC ${query} exceeded the continuation safety bound.`,
        );
    }
    return items;
  }

  async rawGlobal(
    operation: string,
    input: Record<string, unknown> = {},
    options?: {
      repo?: string;
      idempotencyKey?: string;
      timeoutMs?: number;
    },
  ): Promise<Record<string, unknown> | undefined> {
    const idempotencyKey =
      options?.idempotencyKey ??
      (LIFECYCLE_GLOBALS.has(operation)
        ? `gajae-${operation.replace(/[^a-z0-9]+/giu, "-")}-${randomUUID()}`
        : undefined);
    const envelope = await this.run(
      [
        "sdk",
        "session",
        "raw",
        "global",
        "--op",
        operation,
        "--json-input",
        JSON.stringify(input),
        ...(idempotencyKey ? ["--idempotency-key", idempotencyKey] : []),
      ],
      operation,
      {
        repo: this.repoFor(options?.repo),
        ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      },
    );
    return envelopeResult(envelope);
  }
}

export function freshOperationRef(): string {
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  const encode = (value: bigint, length: number): string => {
    let encoded = "";
    for (let index = 0; index < length; index += 1) {
      encoded = alphabet[Number(value & 31n)] + encoded;
      value >>= 5n;
    }
    return encoded;
  };
  let entropy = 0n;
  for (const byte of randomBytes(10)) entropy = (entropy << 8n) | BigInt(byte);
  return `${encode(BigInt(Date.now()), 10)}${encode(entropy, 16)}`;
}
