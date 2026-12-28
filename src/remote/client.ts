import type {
  AgentConfigOption,
  AgentEvent,
  AgentSession,
  MessageDelivery,
  TranscriptChange,
  TranscriptPage,
  TranscriptPageRequest,
  ToolDecision,
  TrustAnswer,
  TrustDecision,
  WorkspaceFileIndex,
} from "../../shared/agent-contract.js";
import type { ModelUsageReport } from "../../shared/model-usage.js";
import {
  REMOTE_API,
  createRemoteOperationId,
  isRemotePermission,
  type RemoteClientStatus,
  type RemoteDeviceIdentity,
  type RemoteEventFrame,
  type RemoteOperationOutcome,
  type RemotePairingBody,
  type RemotePermission,
  type RemoteSnapshot,
  type RemoteStreamFrame,
  type RemoteTerminalScreen,
} from "../../shared/remote-protocol.js";
import { parseRemoteDelegations, type RemoteDelegationSnapshot } from "../../shared/remote-delegation.js";
import { parseRemoteStartableAgents, type RemoteStartableAgent } from "../../shared/remote-agents.js";
import type {
  RemoteSessionRoot,
  SessionDirectoryListing,
  SessionFileContent,
} from "../../shared/remote-mobile.js";
import type { GlobalSearchResult } from "../../shared/productivity-ipc.js";
import type { SessionSearchHit } from "../../shared/session-search.js";
import { t } from "../i18n";



export const TOKEN_STORAGE_KEY = "gajae.remote.token";

export interface TokenStorage {
  read(): string | null;
  write(token: string): void;
  clear(): void;
}

export function browserTokenStorage(): TokenStorage {
  return {
    read: () => {
      try {
        return window.localStorage.getItem(TOKEN_STORAGE_KEY);
      } catch {
        return null;
      }
    },
    write: (token: string) => {
      try {
        window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
      } catch {
      }
    },
    clear: () => {
      try {
        window.localStorage.removeItem(TOKEN_STORAGE_KEY);
      } catch {
      }
    },
  };
}

export interface RemoteRequestErrorDetails {
  status?: number;
  code?: string;
  uncertain?: boolean;
  operationId?: string;
}

export class RemoteRequestError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly uncertain: boolean;
  readonly operationId?: string;

  constructor(message: string, details: RemoteRequestErrorDetails = {}) {
    super(message);
    this.name = "RemoteRequestError";
    if (details.status !== undefined) this.status = details.status;
    if (details.code !== undefined) this.code = details.code;
    this.uncertain = details.uncertain === true;
    if (details.operationId !== undefined) this.operationId = details.operationId;
  }
}

export { readPairingCodeFromHash } from "../../shared/remote-protocol";

export interface ReconnectOptions {
  minDelayMs?: number;
  maxDelayMs?: number;
  jitter?: () => number;
}

export function nextReconnectDelay(attempt: number, options: ReconnectOptions = {}): number {
  const min = options.minDelayMs ?? 1000;
  const max = options.maxDelayMs ?? 15_000;
  const base = Math.min(max, min * 2 ** Math.max(0, attempt - 1));
  const jitter = options.jitter ?? Math.random;
  return Math.round(base * (0.75 + jitter() * 0.5));
}

export interface SseFrame {
  event: string;
  data: unknown;
  id?: string;
}

export class SseParser {
  private buffer = "";

  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    for (;;) {
      const separator = this.buffer.indexOf("\n\n");
      if (separator === -1) break;
      const block = this.buffer.slice(0, separator);
      this.buffer = this.buffer.slice(separator + 2);
      const frame = parseBlock(block);
      if (frame) frames.push(frame);
    }
    return frames;
  }
}

function parseBlock(block: string): SseFrame | undefined {
  if (!block || block.startsWith(":")) return undefined;
  let event = "message";
  let data = "";
  let id: string | undefined;
  for (const line of block.split("\n")) {
    if (line.startsWith("event:")) event = line.slice("event:".length).trim();
    else if (line.startsWith("data:")) data += line.slice("data:".length).trim();
    else if (line.startsWith("id:")) id = line.slice("id:".length).trim();
  }
  if (!data) return undefined;
  try {
    return { event, data: JSON.parse(data) as unknown, ...(id ? { id } : {}) };
  } catch {
    return undefined;
  }
}

export interface RemoteClientOptions {
  baseUrl?: string;
  storage?: TokenStorage;
  fetchImpl?: typeof fetch;
  deviceName?: () => string;
  onResync?: () => void;
  onEvent?: (event: AgentEvent) => void;
  onTerminalsChanged?: () => void;
  onDelegations?: (snapshot: RemoteDelegationSnapshot) => void;
  now?: () => number;
  reconnect?: ReconnectOptions;
  requestTimeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

const CREATE_SESSION_TIMEOUT_MS = 60_000;
const FILE_READ_TIMEOUT_MS = 60_000;

export interface RemoteCreateSessionRequest {
  title?: string;
  workspace: string;
  runtime: AgentSession["runtime"];
  agentKind?: AgentSession["agentKind"];
  modelPreset?: string;
  orchestrator?: boolean;
}

const STABLE_STREAM_MS = 30_000;

const FRESH_STREAM_MS = 35_000;

const TERMINAL_STREAM_SILENCE_MS = 45_000;

class RemoteRequestTimeout extends Error {}

const DEVICE_NAME_KEY = "gajae.remote.deviceName";

export class RemoteClient {
  private readonly baseUrl: string;
  private readonly storage: TokenStorage;
  private readonly fetchImpl: typeof fetch;
  private readonly listeners = new Set<(status: RemoteClientStatus) => void>();
  private readonly deviceName: () => string;
  private readonly requestTimeoutMs: number;
  private readonly now: () => number;
  private token: string | null;
  private via?: RemoteDeviceIdentity["via"];
  private status: RemoteClientStatus;
  private lastSeq: number | undefined = undefined;
  private serverInstance: string | undefined = undefined;
  private attempt = 0;
  private stream?: AbortController;
  private streamGeneration = 0;
  private streamActivityAt?: number;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private authGeneration = 0;
  private readonly requestControllers = new Set<AbortController>();
  private pairingController?: AbortController;

  private readonly options: RemoteClientOptions;

  constructor(options: RemoteClientOptions = {}) {
    this.options = options;
    this.baseUrl = (options.baseUrl ?? defaultBaseUrl()).replace(/\/$/u, "");
    this.storage = options.storage ?? browserTokenStorage();
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.deviceName = options.deviceName ?? defaultDeviceName;
    this.requestTimeoutMs =
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.token = this.storage.read();
    this.status = this.token
      ? { state: "connecting", detail: t("호스트에 연결하는 중입니다.") }
      : { state: "pairing" };
  }

  get permission(): RemotePermission | undefined {
    return this.status.permission;
  }

  getStatus(): RemoteClientStatus {
    return this.status;
  }

  subscribe(listener: (status: RemoteClientStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setStatus(status: RemoteClientStatus): void {
    this.status = status;
    for (const listener of this.listeners) listener(status);
  }

  private authorized(): Record<string, string> {
    return this.token ? { Authorization: `Bearer ${this.token}` } : {};
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  async pair(rawCode: string): Promise<void> {
    const code = rawCode.replace(/[\s-]/gu, "").toUpperCase();
    const authGeneration = this.authGeneration;
    this.pairingController?.abort();
    const controller = new AbortController();
    this.pairingController = controller;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new RemoteRequestTimeout());
      }, this.requestTimeoutMs);
    });
    const withinDeadline = <U>(work: Promise<U>): Promise<U> =>
      Promise.race([work, deadline]);
    const timeoutError = (): RemoteRequestError =>
      new RemoteRequestError(t("호스트 응답 시간이 초과되었습니다."), {
        uncertain: true,
      });
    const superseded = (): boolean =>
      authGeneration !== this.authGeneration ||
      this.pairingController !== controller;
    const stalePairing = (): RemoteRequestError =>
      new RemoteRequestError(t("이전 페어링 요청은 적용하지 않았습니다."), {
        code: "stale-auth",
      });
    const readBody = async <U>(read: () => Promise<U>): Promise<U> => {
      try {
        return await withinDeadline(read());
      } catch (error) {
        if (superseded()) throw stalePairing();
        if (timedOut || error instanceof RemoteRequestTimeout)
          throw timeoutError();
        throw new RemoteRequestError(t("호스트의 응답을 읽을 수 없습니다."), {
          uncertain: true,
        });
      }
    };
    try {
      let response: Response;
      try {
        response = await withinDeadline(
          this.fetchImpl(this.url(REMOTE_API.pair), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code, deviceName: this.deviceName() }),
            signal: controller.signal,
          }),
        );
      } catch (error) {
        if (superseded()) throw stalePairing();
        if (timedOut || error instanceof RemoteRequestTimeout)
          throw timeoutError();
        throw new RemoteRequestError(t("호스트에 연결할 수 없습니다."), {
          uncertain: true,
        });
      }
      if (response.status !== 200) {
        const body = await readBody(() => readErrorBody(response));
        throw new RemoteRequestError(body.message, {
          status: response.status,
          code: body.code,
        });
      }
      const body = await readBody(
        () => response.json() as Promise<RemotePairingBody>,
      );
      if (superseded()) throw stalePairing();
      if (
        typeof body.token !== "string" ||
        !isRemotePermission(body.device?.permission)
      ) {
        throw new RemoteRequestError(
          t("호스트가 올바른 기기 정보를 보내지 않았습니다."),
        );
      }
      this.closeRealtime();
      this.authGeneration += 1;
      this.abortRequests();
      this.lastSeq = undefined;
      this.serverInstance = undefined;
      this.attempt = 0;
      this.token = body.token;
      this.via = body.device.via ?? "device";
      this.storage.write(body.token);
      this.setStatus({
        state: "connected",
        permission: body.device.permission,
        deviceName: body.device.name,
      });
    } finally {
      if (timer) clearTimeout(timer);
      if (this.pairingController === controller)
        this.pairingController = undefined;
    }
  }

  forget(): void {
    this.pairingController?.abort();
    this.pairingController = undefined;
    this.token = null;
    this.via = undefined;
    this.storage.clear();
    this.authGeneration += 1;
    this.abortRequests();
    this.closeRealtime();
    this.lastSeq = undefined;
    this.serverInstance = undefined;
    this.attempt = 0;
    this.setStatus({ state: "pairing" });
  }

  private abortRequests(): void {
    for (const controller of [...this.requestControllers]) controller.abort();
    this.requestControllers.clear();
  }

  async snapshot(): Promise<RemoteSnapshot> {
    const generation = this.authGeneration;
    const body = await this.request<RemoteSnapshot>(REMOTE_API.state);
    if (generation !== this.authGeneration) {
      throw new RemoteRequestError(
        t("인증 정보가 변경되어 이전 상태를 적용하지 않았습니다."),
        { code: "stale-auth" },
      );
    }
    this.via = body.device?.via;
    if (isRemotePermission(body.device?.permission))
      this.setStatus({
        state: "connected",
        permission: body.device.permission,
        deviceName: body.device.name,
      });
    return body;
  }

  async request<T>(
    path: string,
    init: RequestInit = {},
    timeoutMs: number = this.requestTimeoutMs,
  ): Promise<T> {
    const presented = this.token;
    const authGeneration = this.authGeneration;
    const controller = new AbortController();
    this.requestControllers.add(controller);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new RemoteRequestTimeout());
      }, timeoutMs);
    });
    const withinDeadline = <U>(work: Promise<U>): Promise<U> =>
      Promise.race([work, deadline]);
    const external = init.signal;
    const abortFromExternal = () => controller.abort();
    if (external) {
      if (external.aborted) controller.abort();
      else
        external.addEventListener("abort", abortFromExternal, { once: true });
    }
    const timeoutError = (): RemoteRequestError => {
      if (
        authGeneration === this.authGeneration &&
        this.status.state === "connected"
      )
        this.setStatus({
          ...this.status,
          state: "offline",
          detail: t("호스트가 제한 시간 안에 응답하지 않았습니다."),
        });
      return new RemoteRequestError(t("호스트 응답 시간이 초과되었습니다."), {
        uncertain: true,
      });
    };
    const readBody = async <U>(read: () => Promise<U>): Promise<U> => {
      try {
        return await withinDeadline(read());
      } catch (error) {
        if (timedOut || error instanceof RemoteRequestTimeout)
          throw timeoutError();
        throw new RemoteRequestError(t("호스트의 응답을 읽을 수 없습니다."), {
          uncertain: true,
        });
      }
    };
    try {
      let response: Response;
      try {
        response = await withinDeadline(
          this.fetchImpl(this.url(path), {
            ...init,
            signal: controller.signal,
            headers: { ...(init.headers ?? {}), ...this.authorized() },
          }),
        );
      } catch (error) {
        if (timedOut || error instanceof RemoteRequestTimeout)
          throw timeoutError();
        if (
          authGeneration === this.authGeneration &&
          this.status.state === "connected"
        )
          this.setStatus({ ...this.status, state: "offline", detail: t("호스트에 연결할 수 없습니다.") });
        throw new RemoteRequestError(t("호스트에 연결할 수 없습니다."), { uncertain: true });
      }
      if (response.status === 401) {
        if (this.token !== presented) {
          throw new RemoteRequestError(t("이 기기는 아직 호스트에 연결되어 있지 않습니다."), {
            status: 401,
            code: "unauthorized",
          });
        }
        const held = presented !== null;
        this.forget();
        if (held) {
          this.setStatus({
            state: "revoked",
            detail: t("이 기기의 접근이 해제되었습니다. 데스크톱에서 다시 연결해 주세요."),
          });
          throw new RemoteRequestError(t("이 기기의 접근이 해제되었습니다."), { status: 401, code: "revoked" });
        }
        this.setStatus({
          state: "pairing",
          detail: t("데스크톱에서 페어링 코드를 발급해 연결해 주세요."),
        });
        throw new RemoteRequestError(t("이 기기는 아직 호스트에 연결되어 있지 않습니다."), {
          status: 401,
          code: "unauthorized",
        });
      }
      if (!response.ok) {
        const body = await readBody(() => readErrorBody(response));
        throw new RemoteRequestError(body.message, { status: response.status, code: body.code });
      }
      if (response.status === 204) return undefined as T;
        return await readBody(() => response.json() as Promise<T>);
    } finally {
      if (timer) clearTimeout(timer);
      this.requestControllers.delete(controller);
      external?.removeEventListener("abort", abortFromExternal);
    }
  }

  private async readResult<T>(path: string, timeoutMs?: number): Promise<T> {
    const body = await this.request<{ result: T }>(path, {}, timeoutMs);
    return body.result;
  }

  private unwrapOutcome(outcome: RemoteOperationOutcome): unknown {
    if (outcome.state === "failed")
      throw new RemoteRequestError(outcome.message ?? t("요청이 실패했습니다."), {
        code: "failed",
        operationId: outcome.operationId,
      });
    return outcome.result ?? null;
  }

  async control<T>(
    path: string,
    payload: Record<string, unknown> = {},
    options: { timeoutMs?: number } = {},
  ): Promise<T> {
    const operationId = createRemoteOperationId();
    try {
      const outcome = await this.request<RemoteOperationOutcome>(
        path,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...payload, operationId }),
        },
        options.timeoutMs,
      );
      return this.unwrapOutcome(outcome) as T;
    } catch (error) {
      if (!(error instanceof RemoteRequestError) || !error.uncertain) throw error;
      const outcome = await this.lookupOperation(operationId);
      if (outcome) return this.unwrapOutcome(outcome) as T;
      throw new RemoteRequestError(
        t("전송 결과를 확인할 수 없습니다. 중복 실행을 막기 위해 다시 보내지 않았습니다. 데스크톱에서 상태를 확인해 주세요."),
        { uncertain: true, operationId, code: "unknown-outcome" },
      );
    }
  }

  async lookupOperation(operationId: string): Promise<RemoteOperationOutcome | undefined> {
    try {
      return await this.request<RemoteOperationOutcome>(REMOTE_API.operation(operationId));
    } catch (error) {
      if (error instanceof RemoteRequestError && error.status === 404) return undefined;
      return undefined;
    }
  }

  listSessions() {
    return this.snapshot().then((value) => value.sessions);
  }

  async connection() {
    const snapshot = await this.snapshot();
    return snapshot.connection;
  }

  transcript(sessionId: string) {
    return this.readResult<unknown[]>(REMOTE_API.transcript(sessionId));
  }

  transcriptPage(
    sessionId: string,
    request?: TranscriptPageRequest,
  ): Promise<TranscriptPage> {
    const query = new URLSearchParams();
    if (request?.beforeId !== undefined) query.set("beforeId", request.beforeId);
    if (request?.aroundId !== undefined) query.set("aroundId", request.aroundId);
    const queryString = query.toString();
    const suffix = queryString ? `?${queryString}` : "";
    return this.readResult<TranscriptPage>(`${REMOTE_API.transcriptPage(sessionId)}${suffix}`);
  }

  transcriptChanges(sessionId: string) {
    return this.readResult<TranscriptChange>(
      REMOTE_API.transcriptChanges(sessionId),
    );
  }

  async transcriptRevision(sessionId: string): Promise<string | undefined> {
    const revision = await this.readResult<string | null>(
      REMOTE_API.transcriptRevision(sessionId),
    );
    return revision ?? undefined;
  }

  context(sessionId: string) {
    return this.readResult<unknown>(REMOTE_API.context(sessionId));
  }

  queued(sessionId: string) {
    return this.readResult<unknown[]>(REMOTE_API.queued(sessionId));
  }

  goal(sessionId: string) {
    return this.readResult<unknown>(REMOTE_API.goal(sessionId));
  }

  subagents(sessionId: string) {
    return this.readResult<unknown[]>(REMOTE_API.subagents(sessionId));
  }

  gitStatus(sessionId: string) {
    return this.readResult<unknown>(REMOTE_API.gitStatus(sessionId));
  }

  diff(sessionId: string) {
    return this.readResult<unknown>(REMOTE_API.diff(sessionId));
  }

  artifact(sessionId: string, artifactId: string) {
    return this.readResult<unknown>(REMOTE_API.artifact(sessionId, artifactId));
  }

  historySessions() {
    return this.readResult<unknown[]>(REMOTE_API.historySessions);
  }

  usage() {
    return this.readResult<ModelUsageReport>(REMOTE_API.usage);
  }

  sendMessage(sessionId: string, input: unknown) {
    return this.control<MessageDelivery>(REMOTE_API.messages(sessionId), { input });
  }

  steer(sessionId: string, input: unknown) {
    return this.control<MessageDelivery>(REMOTE_API.steer(sessionId), { input });
  }

  queueFollowUp(sessionId: string, input: unknown) {
    return this.control<MessageDelivery>(REMOTE_API.followUps(sessionId), { input });
  }

  flushFollowUps(sessionId: string) {
    return this.control<boolean>(REMOTE_API.flushFollowUps(sessionId));
  }

  suggestNextInput(sessionId: string) {
    return this.control<string | null>(REMOTE_API.suggestNextInput(sessionId));
  }

  cancelRun(sessionId: string) {
    return this.control<void>(REMOTE_API.cancel(sessionId));
  }

  markRead(sessionId: string) {
    return this.control<void>(REMOTE_API.read(sessionId));
  }

  resolveToolCall(toolId: string, decision: ToolDecision) {
    return this.control<void>(REMOTE_API.toolCallDecision(toolId), { decision });
  }

  pendingQuestions(sessionId: string) {
    return this.readResult<unknown[]>(REMOTE_API.pendingQuestions(sessionId));
  }

  answerQuestion(
    sessionId: string,
    gateId: string,
    submission: unknown,
    idempotencyKey: string,
  ) {
    return this.control<void>(REMOTE_API.answerQuestion(sessionId, gateId), {
      submission,
      idempotencyKey,
    });
  }


  async delegations(): Promise<RemoteDelegationSnapshot | null | undefined> {
    try {
      const result = await this.readResult<unknown>(REMOTE_API.delegations);
      return result === null ? null : parseRemoteDelegations(result);
    } catch (error) {
      return error instanceof RemoteRequestError && error.status === 404 ? null : undefined;
    }
  }

  setAutoWake(sessionId: string, enabled: boolean) {
    return this.control<void>(REMOTE_API.autoWake(sessionId), { enabled });
  }

  answerTrust(sessionId: string, promptId: string, decision: TrustDecision) {
    return this.control<TrustAnswer>(REMOTE_API.trust(sessionId), { promptId, decision });
  }

  sessionRoots() {
    return this.readResult<RemoteSessionRoot[]>(REMOTE_API.sessionRoots);
  }

  async agents(): Promise<RemoteStartableAgent[] | null> {
    try {
      return parseRemoteStartableAgents(await this.readResult<unknown>(REMOTE_API.agents));
    } catch (error) {
      if (error instanceof RemoteRequestError && error.status === 404) return null;
      throw error;
    }
  }

  createSession(input: RemoteCreateSessionRequest) {
    return this.control<AgentSession>(REMOTE_API.sessions, { input }, { timeoutMs: CREATE_SESSION_TIMEOUT_MS });
  }

  renameSession(sessionId: string, title: string) {
    return this.control<void>(REMOTE_API.rename(sessionId), { title });
  }

  sessionConfigOptions(sessionId: string) {
    return this.readResult<AgentConfigOption[]>(REMOTE_API.sessionConfigOptions(sessionId));
  }

  setSessionConfig(sessionId: string, configId: string, value: string) {
    return this.control<void>(REMOTE_API.sessionConfig(sessionId), { configId, value });
  }


  workspaceFiles(sessionId: string) {
    return this.readResult<WorkspaceFileIndex>(REMOTE_API.workspaceFiles(sessionId));
  }

  sessionFiles(sessionId: string, directory = "") {
    return this.readResult<SessionDirectoryListing>(withQuery(REMOTE_API.sessionFiles(sessionId), { path: directory }));
  }

  sessionFile(sessionId: string, path: string) {
    return this.readResult<SessionFileContent>(
      withQuery(REMOTE_API.sessionFile(sessionId), { path }),
      FILE_READ_TIMEOUT_MS,
    );
  }

  searchTranscripts(query: string, limit?: number) {
    return this.readResult<GlobalSearchResult[]>(withQuery(REMOTE_API.search, { q: query, scope: "transcripts", limit }));
  }

  searchSessions(query: string, limit?: number) {
    return this.readResult<SessionSearchHit[]>(withQuery(REMOTE_API.search, { q: query, scope: "sessions", limit }));
  }

  async terminals(): Promise<AgentSession[] | undefined> {
    try {
      const body = await this.request<{ sessions?: unknown }>(REMOTE_API.terminals);
      return Array.isArray(body.sessions) ? (body.sessions as AgentSession[]) : [];
    } catch (error) {
      if (error instanceof RemoteRequestError && (error.status === 403 || error.status === 404)) return [];
      return undefined;
    }
  }

  openTerminalStream(
    sessionId: string,
    onFrame: (frame: SseFrame) => void,
    onEnd: (refusal?: RemoteRequestError) => void,
  ): () => void {
    const controller = new AbortController();
    let closed = false;
    let silence: ReturnType<typeof setTimeout> | undefined;
    const heard = (): void => {
      if (silence !== undefined) clearTimeout(silence);
      silence = setTimeout(() => {
        finish();
        controller.abort();
      }, TERMINAL_STREAM_SILENCE_MS);
    };
    const finish = (refusal?: RemoteRequestError): void => {
      if (silence !== undefined) clearTimeout(silence);
      if (closed) return;
      closed = true;
      onEnd(refusal);
    };
    heard();
    void (async () => {
      try {
        const response = await this.fetchImpl(this.url(REMOTE_API.terminalStream(sessionId)), {
          headers: { ...this.authorized(), Accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          const body = await readErrorBody(response);
          finish(new RemoteRequestError(body.message, { status: response.status, ...(body.code ? { code: body.code } : {}) }));
          return;
        }
        const parser = new SseParser();
        const reader = response.body.getReader();
        controller.signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), { once: true });
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done || closed) break;
          heard();
          for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
            if (closed) return;
            onFrame(frame);
          }
        }
      } catch {
      }
      finish();
    })();
    return () => {
      if (silence !== undefined) clearTimeout(silence);
      closed = true;
      controller.abort();
    };
  }

  terminalInput(sessionId: string, input: { attachId: string; seq: number; data: string }) {
    return this.request<{ applied: boolean; seq: number }>(REMOTE_API.terminalInput(sessionId), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  }

  async terminalScreen(sessionId: string, lines?: number): Promise<RemoteTerminalScreen> {
    const query = lines === undefined ? "" : `?lines=${Math.max(0, Math.floor(lines))}`;
    const body = await this.request<{ screen: RemoteTerminalScreen }>(`${REMOTE_API.terminalScreen(sessionId)}${query}`);
    return body.screen;
  }

  private hasAccess(): boolean {
    return this.token !== null || this.via === "tailscale";
  }

  startRealtime(): void {
    if (!this.hasAccess() || this.closed || this.stream) return;
    void this.openStream();
  }

  private async openStream(): Promise<void> {
    if (this.closed || !this.hasAccess() || this.stream) return;
    const controller = new AbortController();
    const generation = ++this.streamGeneration;
    this.stream = controller;
    const openedAt = this.now();
    this.streamActivityAt = undefined;
    const presented = this.token;
    const since = this.lastSeq;
    try {
      const response = await this.fetchImpl(
        this.url(`${REMOTE_API.events}${since === undefined ? "" : `?since=${since}`}`),
        { headers: { ...this.authorized(), Accept: "text/event-stream" }, signal: controller.signal },
      );
      if (response.status === 401) {
        if (generation === this.streamGeneration && this.token === presented) {
          this.forget();
          this.setStatus({
            state: "revoked",
            detail: t("이 기기의 접근이 해제되었습니다. 데스크톱에서 다시 연결해 주세요."),
          });
        }
        return;
      }
      if (generation !== this.streamGeneration || controller.signal.aborted) return;
      if (!response.ok || !response.body) throw new Error(`stream refused: ${response.status}`);
      if (this.status.state !== "connected" || this.status.permission === undefined) {
        const snapshot = await this.snapshot().catch(() => undefined);
        if (!snapshot) throw new Error("snapshot unavailable");
      }
      if (generation !== this.streamGeneration || controller.signal.aborted) return;
      const parser = new SseParser();
      const reader = response.body.getReader();
      const cancelReader = () => {
        void reader.cancel().catch(() => undefined);
      };
      controller.signal.addEventListener("abort", cancelReader, { once: true });
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (generation !== this.streamGeneration || controller.signal.aborted) return;
          if (done) break;
          this.streamActivityAt = this.now();
          for (const frame of parser.push(decoder.decode(value, { stream: true }))) {
            if (generation !== this.streamGeneration || this.token !== presented) return;
            this.handleFrame(frame);
          }
        }
      } finally {
        controller.signal.removeEventListener("abort", cancelReader);
      }
      throw new Error("stream ended");
    } catch {
    } finally {
      if (generation === this.streamGeneration && this.stream === controller) {
        this.stream = undefined;
        if (this.now() - openedAt >= STABLE_STREAM_MS) this.attempt = 0;
        this.scheduleReconnect(generation);
      }
    }
  }

  private handleFrame(frame: SseFrame): void {
    if (frame.event === "hello") {
      const hello = frame.data as {
        seq?: number;
        instance?: string;
        device?: { permission?: unknown; name?: string };
      };
      const sequence = typeof hello.seq === "number" ? hello.seq : undefined;
      const restarted =
        (typeof hello.instance === "string" &&
          this.serverInstance !== undefined &&
          hello.instance !== this.serverInstance) ||
        (sequence !== undefined &&
          this.lastSeq !== undefined &&
          sequence < this.lastSeq);
      if (typeof hello.instance === "string") this.serverInstance = hello.instance;
      if (restarted) {
        if (sequence !== undefined) this.lastSeq = sequence;
        this.requestResync();
      } else if (
        sequence !== undefined &&
        (this.lastSeq === undefined || sequence > this.lastSeq)
      ) {
        this.lastSeq = sequence;
      }
      if (isRemotePermission(hello.device?.permission))
        this.setStatus({
          state: "connected",
          permission: hello.device.permission,
          deviceName: hello.device.name,
        });
      return;
    }
    if (frame.event === "revoked") {
      this.forget();
      this.setStatus({
        state: "revoked",
        detail: t("이 기기의 접근이 해제되었습니다. 데스크톱에서 다시 연결해 주세요."),
      });
      this.closeRealtime();
      return;
    }
    if (frame.event === "terminals") {
      this.options.onTerminalsChanged?.();
      return;
    }
    if (frame.event === "resync") {
      const notice = frame.data as RemoteStreamFrame;
      if (typeof notice.seq === "number") this.lastSeq = notice.seq;
      this.requestResync();
      return;
    }
    if (frame.event === "agent") {
      const payload = frame.data as RemoteEventFrame;
      if (typeof payload?.seq === "number")
        this.lastSeq =
          this.lastSeq === undefined
            ? payload.seq
            : Math.max(this.lastSeq, payload.seq);
      const event = payload?.event;
      if (!event) return;
      if (event.type === "delegations.updated") {
        const snapshot = parseRemoteDelegations(event.delegations);
        if (snapshot) this.options.onDelegations?.(snapshot);
        return;
      }
      this.options.onEvent?.(event);
    }
  }

  private requestResync(): void {
    this.options.onResync?.();
  }

  private scheduleReconnect(generation: number): void {
    if (this.closed || !this.hasAccess() || this.reconnectTimer) return;
    if (this.status.state === "revoked") return;
    this.attempt += 1;
    const delay = nextReconnectDelay(this.attempt, this.options.reconnect);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (generation === this.streamGeneration && !this.stream && !this.closed && this.hasAccess())
        void this.openStream();
    }, delay);
    if (typeof this.reconnectTimer.unref === "function") this.reconnectTimer.unref();
  }

  closeRealtime(): void {
    this.streamGeneration += 1;
    this.stream?.abort();
    this.stream = undefined;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }

  dispose(): void {
    this.closed = true;
    this.pairingController?.abort();
    this.pairingController = undefined;
    this.closeRealtime();
    this.listeners.clear();
  }

  async resume(): Promise<void> {
    if (!this.hasAccess() || this.closed) return;
    if (this.freshStream()) {
      await this.snapshot().catch(() => undefined);
      return;
    }
    this.closeRealtime();
    await this.snapshot().catch(() => undefined);
    this.startRealtime();
  }

  private freshStream(): boolean {
    if (!this.stream || this.stream.signal.aborted) return false;
    const at = this.streamActivityAt;
    return at !== undefined && this.now() - at < FRESH_STREAM_MS;
  }
}

async function readErrorBody(response: Response): Promise<{ code?: string; message: string }> {
  try {
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    return {
      ...(body.error?.code ? { code: body.error.code } : {}),
      message: body.error?.message ?? t`요청이 실패했습니다 (${response.status})`,
    };
  } catch {
    return { message: t`요청이 실패했습니다 (${response.status})` };
  }
}

function withQuery(path: string, values: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values))
    if (value !== undefined && value !== "") query.set(key, String(value));
  const text = query.toString();
  return text ? `${path}?${text}` : path;
}

function defaultBaseUrl(): string {
  if (typeof window !== "undefined" && window.location?.origin) return window.location.origin;
  return "http://127.0.0.1";
}

function defaultDeviceName(): string {
  const fallback = t("원격 기기");
  if (typeof navigator === "undefined") return fallback;
  const stored = (() => {
    try {
      return window.localStorage.getItem(DEVICE_NAME_KEY);
    } catch {
      return null;
    }
  })();
  if (stored) return stored;
  const guess = [navigator.userAgent.match(/iPhone|iPad|Android|Macintosh|Windows/u)?.[0]]
    .filter((value): value is string => Boolean(value))
    .join(" ");
  const name = guess ? `${guess} (${fallback})` : fallback;
  try {
    window.localStorage.setItem(DEVICE_NAME_KEY, name);
  } catch {
  }
  return name;
}

