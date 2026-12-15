import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { AGENT_CATALOG, agentCatalogEntry } from "../../shared/agent-catalog";
import type {
  AgentControlPreferences,
  AgentKindId,
  AgentSession,
  MessageDelivery,
  MessageInput,
  SessionRemovalResult,
} from "../../shared/agent-contract";
import { isAgentKindId, parseManagedWorktree } from "../../shared/agent-contract";
import { launchArgs, launchOptions, type AgentLaunchOptions } from "../../shared/agent-launch";
import {
  TERMINAL_SESSION_PREFIX,
  isTerminalSessionId,
  type AgentAvailability,
  type TerminalAttentionEvent,
  type TerminalDesktopBridge,
  type TerminalExitEvent,
  type TerminalOutputEvent,
  type TerminalSessionCreateInput,
  type TerminalSessionInfo,
  type TerminalSessionRecord,
  type TerminalStartRequest,
} from "../../shared/terminal-ipc";
import {
  nativeFindExecutable,
  nativeProgramVersion,
  nativeSaveAttachment,
  nativeStoreRead,
  nativeStoreWrite,
  parseNativeError,
} from "./native-bridge";
import { checkedAbsoluteWorkspace } from "./native-worktree";
import type { Channel, HcConnection } from "../../electron/herdr-core/connection";
import type { RemoteTerminalCreationContext } from "./tauri-mesh-bridge";

export interface RemoteTerminalConnection {
  hc: HcConnection;
  coreId: string;
  machineId: string;
  machineName: string;
}

export interface TauriTerminalOptions {
  connectRemoteMachine?: (machineId: string) => Promise<RemoteTerminalConnection>;
  findExecutable?: (name: string) => Promise<string | null>;
  programVersion?: (program: string, args: string[]) => Promise<string | null>;
  saveAttachment?: (name: string, extension: string | null, data: string) => Promise<string>;
  invokeNative?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  listenEvents?: (handler: (payload: unknown) => void) => Promise<() => void>;
  readStore?: (name: string) => Promise<string | null>;
  writeStore?: (name: string, content: string) => Promise<void>;
  confirm?: (message: string, detail?: string) => boolean;
  now?: () => Date;
  newId?: () => string;
  cacheMs?: number;
}

export interface TauriTerminalBridge extends TerminalDesktopBridge {
  sendFirstMessage(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  openRemoteTerminal(context: RemoteTerminalCreationContext): Promise<{ sessionId: string; machineId: string }>;
}

const STORE_FILE = "terminal-sessions.json";
const EVENT_NAME = "terminal:event";
const REPLAY_LIMIT = 512 * 1024;
const TITLE_LIMIT = 200;
const MAX_DIMENSION = 1000;
const TERMINAL_ADDRESS = /^[A-Za-z0-9_./-]{1,128}$/u;
const AGENT_SESSION_REF = /^[A-Za-z0-9_-]{1,128}$/u;

export function parseAgentVersion(output: string): string | undefined {
  return /\d+\.\d+(?:\.\d+)?/u.exec(output)?.[0];
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  }
  return btoa(binary);
}

function pastedImageExtension(mimeType: string): string {
  if (mimeType === "image/jpeg") return "jpg";
  if (mimeType === "image/gif") return "gif";
  if (mimeType === "image/webp") return "webp";
  return "png";
}

function clampDimension(value: unknown, fallback: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(MAX_DIMENSION, Math.max(1, Math.round(value))) || fallback;
}

function sessionTitle(value: unknown): string {
  if (typeof value !== "string") throw new Error("Session title is required");
  const title = value.trim().slice(0, TITLE_LIMIT);
  if (!title) throw new Error("Session title cannot be empty");
  return title;
}

function timestampMs(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function recentLabel(timestamp: string, nowMs: number): string {
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) return "now";
  const elapsed = Math.max(0, nowMs - parsed);
  if (elapsed < 60_000) return "now";
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)}h`;
  return `${Math.floor(elapsed / 86_400_000)}d`;
}

function baseName(value: string): string {
  const trimmed = value.replace(/\/+$/u, "");
  const index = trimmed.lastIndexOf("/");
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function parseRecord(raw: unknown): TerminalSessionRecord[] {
  if (!raw || typeof raw !== "object") return [];
  const value = raw as Record<string, unknown>;
  const machineId =
    typeof value.machineId === "string" && /^[A-Za-z0-9_-]{1,128}$/u.test(value.machineId)
      ? value.machineId
      : undefined;
  const machineName =
    typeof value.machineName === "string" && value.machineName.trim()
      ? value.machineName.trim().slice(0, 128)
      : undefined;
  const validWorkspace =
    typeof value.workspace === "string" &&
    (machineId ? value.workspace.trim().length > 0 : value.workspace.startsWith("/"));
  if (
    typeof value.id !== "string" ||
    !value.id.startsWith(TERMINAL_SESSION_PREFIX) ||
    typeof value.title !== "string" ||
    !value.title.trim() ||
    !validWorkspace ||
    typeof value.createdAt !== "string"
  )
    return [];
  const agentKind = isAgentKindId(value.agentKind) ? value.agentKind : "shell";
  let launch: AgentLaunchOptions | undefined;
  try {
    launch = launchOptions(agentKind, value.launch);
  } catch {
    launch = undefined;
  }
  const bound =
    typeof value.coreId === "string" &&
    /^[A-Za-z0-9_-]{1,128}$/u.test(value.coreId) &&
    typeof value.terminalAddress === "string" &&
    TERMINAL_ADDRESS.test(value.terminalAddress);
  const worktree = parseManagedWorktree(value.worktree);
  const remoteArgv =
    Array.isArray(value.remoteArgv) && value.remoteArgv.every((item) => typeof item === "string")
      ? (value.remoteArgv as string[])
      : undefined;
  return [
    {
      id: value.id,
      title: value.title,
      workspace: value.workspace as string,
      createdAt: value.createdAt,
      agentKind,
      ...(bound
        ? { coreId: value.coreId as string, terminalAddress: value.terminalAddress as string }
        : {}),
      ...(launch ? { launch } : {}),
      ...(typeof value.agentSessionRef === "string" && AGENT_SESSION_REF.test(value.agentSessionRef)
        ? { agentSessionRef: value.agentSessionRef }
        : {}),
      ...(typeof value.transcriptPath === "string" &&
      value.transcriptPath.startsWith("/") &&
      value.transcriptPath.length <= 4096
        ? { transcriptPath: value.transcriptPath }
        : {}),
      ...(worktree ? { worktree } : {}),
      ...(machineId ? { machineId } : {}),
      ...(machineName ? { machineName } : {}),
      ...(remoteArgv && remoteArgv.length > 0 ? { remoteArgv } : {}),
    },
  ];
}

type AttentionState = TerminalAttentionEvent["state"];

function normalizeAttentionState(raw: string | undefined): AttentionState | undefined {
  if (!raw) return undefined;
  const value = raw.trim().toLowerCase().replaceAll(/[\s-]+/gu, "_");
  if (["needs_you", "need_you", "waiting", "attention", "prompt"].includes(value)) return "needs_you";
  if (["working", "running", "busy", "thinking"].includes(value)) return "working";
  if (["done", "completed", "finished", "success"].includes(value)) return "done";
  if (["idle", "clear", "ready"].includes(value)) return "idle";
  return undefined;
}

function parseAttentionPayload(
  raw: string,
): Omit<TerminalAttentionEvent, "id" | "sessionId"> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("{")) {
    try {
      const object = JSON.parse(trimmed) as Record<string, unknown>;
      const state = normalizeAttentionState(
        typeof object.state === "string" ? object.state : undefined,
      );
      if (!state) return undefined;
      return {
        state,
        ...(typeof object.msg === "string" && object.msg.trim()
          ? { msg: object.msg.trim().slice(0, 200) }
          : {}),
        ...(typeof object.title === "string" && object.title.trim()
          ? { title: object.title.trim().slice(0, 120) }
          : {}),
        ...(typeof object.app === "string" && object.app.trim()
          ? { app: object.app.trim().slice(0, 64) }
          : {}),
      };
    } catch {
      return undefined;
    }
  }
  const bare = normalizeAttentionState(trimmed);
  if (bare) return { state: bare };
  const map: Record<string, string> = {};
  for (const part of trimmed.split(/[;,]/u)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    map[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
  }
  const state = normalizeAttentionState(map.state);
  if (!state) return undefined;
  return {
    state,
    ...(map.msg ? { msg: map.msg.slice(0, 200) } : {}),
    ...(map.title ? { title: map.title.slice(0, 120) } : {}),
    ...(map.app ? { app: map.app.slice(0, 64) } : {}),
  };
}

class AttentionScanner {
  private tail = "";

  feed(chunk: string): Array<Omit<TerminalAttentionEvent, "id" | "sessionId">> {
    const combined = this.tail + chunk;
    const reports: Array<Omit<TerminalAttentionEvent, "id" | "sessionId">> = [];
    const pattern = /\x1b\]7501;([^\x07\x1b]*)(?:\x07|\x1b\\)/gu;
    let lastMatchEnd = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(combined)) !== null) {
      const parsed = parseAttentionPayload(match[1] ?? "");
      if (parsed) reports.push(parsed);
      lastMatchEnd = match.index + match[0].length;
    }
    const remainder = combined.slice(lastMatchEnd);
    const escapeIndex = remainder.lastIndexOf("\x1b");
    if (escapeIndex >= 0 && remainder.length - escapeIndex < 512) {
      this.tail = remainder.slice(escapeIndex);
    } else {
      this.tail = "";
    }
    return reports;
  }
}

interface PendingStartEvent {
  kind: "output" | "exit";
  gen?: number;
  data?: string;
  seq?: number;
  event?: TerminalExitEvent;
}

interface RemoteAttachHandle {
  hc: HcConnection;
  address: string;
  coreId: string;
  cols: number;
  rows: number;
  paused: boolean;
  owed: number;
  pausedData: string[];
  decoder: TextDecoder;
  channel?: Channel;
}

interface LiveTerminal {
  id: string;
  key: string;
  token: number;
  cwd: string;
  generation?: number;
  views: Set<number>;
  replay: string;
  lastSeq: number;
  exitCode?: number;
  exitSignal?: number;
  lastOutputAt?: number;
  starting: boolean;
  startEvents: PendingStartEvent[];
  pendingOutput: string[];
  pendingExit?: TerminalExitEvent;
  scanner: AttentionScanner;
}

export function createTauriTerminalBridge(
  getPreferences: () => Promise<AgentControlPreferences>,
  options: TauriTerminalOptions = {},
): TauriTerminalBridge {
  const findExecutable = options.findExecutable ?? nativeFindExecutable;
  const programVersion = options.programVersion ?? nativeProgramVersion;
  const saveAttachment = options.saveAttachment ?? nativeSaveAttachment;
  const invokeNative =
    options.invokeNative ??
    ((command: string, args?: Record<string, unknown>) => tauriInvoke<unknown>(command, args));
  const listenEvents =
    options.listenEvents ??
    ((handler: (payload: unknown) => void) =>
      tauriListen<unknown>(EVENT_NAME, (event) => handler(event.payload)));
  const readStore = options.readStore ?? nativeStoreRead;
  const writeStore = options.writeStore ?? nativeStoreWrite;
  const confirm =
    options.confirm ??
    ((message: string, detail?: string) =>
      window.confirm(detail ? `${message}\n\n${detail}` : message));
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => crypto.randomUUID());
  const cacheMs = options.cacheMs ?? 5_000;

  let cached: { at: number; agents: AgentAvailability[] } | undefined;

  async function detect(): Promise<AgentAvailability[]> {
    const preferences = await getPreferences().catch(() => undefined);
    return Promise.all(
      AGENT_CATALOG.map(async (entry): Promise<AgentAvailability> => {
        if (entry.binaries.length === 0) return { id: entry.id, name: entry.name, installed: true };
        const configured = preferences?.agents?.[entry.id]?.executable?.trim();
        if (configured) {
          const output = await programVersion(configured, [...entry.versionArgs]);
          if (output === null) {
            return {
              id: entry.id,
              name: entry.name,
              installed: false,
              binary: configured,
              configured: true,
              reason: "설정한 실행 파일을 쓸 수 없습니다",
            };
          }
          const version = parseAgentVersion(output);
          return {
            id: entry.id,
            name: entry.name,
            installed: true,
            binary: configured,
            configured: true,
            ...(version ? { version } : {}),
          };
        }
        for (const binaryName of entry.binaries) {
          const binary = await findExecutable(binaryName);
          if (!binary) continue;
          const output = await programVersion(binary, [...entry.versionArgs]);
          if (output === null) {
            return {
              id: entry.id,
              name: entry.name,
              installed: false,
              binary,
              reason: "실행 파일은 있지만 버전 확인에 실패했습니다",
            };
          }
          const version = parseAgentVersion(output);
          return {
            id: entry.id,
            name: entry.name,
            installed: true,
            binary,
            ...(version ? { version } : {}),
          };
        }
        return { id: entry.id, name: entry.name, installed: false, reason: "설치되어 있지 않습니다" };
      }),
    );
  }

  async function listAgentsCached(): Promise<AgentAvailability[]> {
    if (cached && now().getTime() - cached.at < cacheMs) return cached.agents;
    const agents = await detect();
    cached = { at: now().getTime(), agents };
    return agents;
  }

  let records: TerminalSessionRecord[] = [];
  let loaded = false;
  let loadError: Error | undefined;
  let loading: Promise<void> | undefined;
  let mutationChain: Promise<void> = Promise.resolve();

  function ensureLoaded(): Promise<void> {
    if (loaded) return Promise.resolve();
    if (loadError) return Promise.reject(loadError);
    loading ??= (async () => {
      try {
        const raw = await readStore(STORE_FILE);
        if (raw === null) {
          records = [];
        } else {
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = undefined;
          }
          const container =
            parsed && typeof parsed === "object" ? (parsed as { sessions?: unknown }) : undefined;
          records = Array.isArray(container?.sessions)
            ? container.sessions.flatMap(parseRecord)
            : [];
        }
        loaded = true;
      } catch (error) {
        loadError = parseNativeError(error);
        loading = undefined;
        throw loadError;
      }
    })();
    return loading;
  }

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = mutationChain.then(task, task);
    mutationChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function persist(next: TerminalSessionRecord[]): Promise<void> {
    await ensureLoaded();
    const content = `${JSON.stringify({ sessions: next }, null, 2)}\n`;
    try {
      await writeStore(STORE_FILE, content);
    } catch (error) {
      throw parseNativeError(error);
    }
    records = next;
  }

  async function updateRecord(
    sessionId: string,
    update: (record: TerminalSessionRecord) => TerminalSessionRecord,
  ): Promise<void> {
    await enqueue(async () => {
      await ensureLoaded();
      const index = records.findIndex((record) => record.id === sessionId);
      if (index < 0) return;
      const next = records.map((record, position) =>
        position === index ? update(record) : record,
      );
      await persist(next);
    });
  }

  function toAgentSession(record: TerminalSessionRecord): AgentSession {
    const agentKind = record.agentKind ?? "shell";
    const agent = agentCatalogEntry(agentKind);
    const folder = baseName(record.workspace) || record.workspace;
    const nowMs = now().getTime();
    return {
      id: record.id,
      title: record.title,
      subtitle: agentKind === "shell" ? folder : `${agent.name} · ${folder}`,
      workspace: record.workspace,
      runtime: "herdr",
      status: "idle",
      updatedAt: recentLabel(record.createdAt, nowMs),
      updatedAtMs: timestampMs(record.createdAt),
      pinned: false,
      unread: false,
      accent: "#56d4dd",
      ownership: "gajae",
      attachment: "attached",
      agentKind,
      surfaces: agent.chatRuntime ? ["terminal"] : [...agent.surfaces],
      ...(record.worktree ? { worktree: { ...record.worktree } } : {}),
      ...(record.machineId ? { machineId: record.machineId } : {}),
      ...(record.machineName ? { machineName: record.machineName } : {}),
      ...(record.terminalAddress ? { terminalAddress: record.terminalAddress } : {}),
    } as AgentSession;
  }

  const liveById = new Map<string, LiveTerminal>();
  const liveByKey = new Map<string, LiveTerminal>();
  const remoteHandles = new Map<string, RemoteAttachHandle>();
  const remoteContexts = new Map<string, RemoteTerminalConnection>();
  const cancelledTokens = new Set<number>();
  const outputListeners = new Set<(event: TerminalOutputEvent) => void>();
  const exitListeners = new Set<(event: TerminalExitEvent) => void>();
  const attentionListeners = new Set<(event: TerminalAttentionEvent) => void>();
  let listening: Promise<void> | undefined;

  function ensureListening(): Promise<void> {
    if (listening) return listening;
    listening = listenEvents(handleNativeEvent).then(
      () => undefined,
      (error) => {
        listening = undefined;
        throw parseNativeError(error);
      },
    );
    return listening;
  }

  function appendReplay(live: LiveTerminal, data: string): void {
    live.replay += data;
    if (live.replay.length <= REPLAY_LIMIT) return;
    const cut = live.replay.length - REPLAY_LIMIT;
    const newline = live.replay.indexOf("\n", cut);
    live.replay = live.replay.slice(newline >= 0 && newline - cut < 4096 ? newline + 1 : cut);
  }

  function recordAttention(live: LiveTerminal, data: string): void {
    if (!live.key) return;
    for (const report of live.scanner.feed(data)) {
      const event: TerminalAttentionEvent = {
        id: live.id,
        sessionId: live.key,
        ...report,
      };
      for (const listener of [...attentionListeners]) listener(event);
    }
  }

  function flushLivePending(live: LiveTerminal): void {
    if (live.pendingOutput.length > 0 && outputListeners.size > 0) {
      const chunks = live.pendingOutput.splice(0);
      for (const chunk of chunks) {
        for (const listener of [...outputListeners]) listener({ id: live.id, data: chunk });
      }
    }
    if (live.pendingExit && exitListeners.size > 0) {
      const event = live.pendingExit;
      live.pendingExit = undefined;
      for (const listener of [...exitListeners]) listener(event);
    }
  }

  function deliverOutput(live: LiveTerminal, data: string): void {
    if (outputListeners.size === 0) {
      live.pendingOutput.push(data);
      return;
    }
    flushLivePending(live);
    for (const listener of [...outputListeners]) listener({ id: live.id, data });
  }

  const feedRemoteOutput = (live: LiveTerminal, data: string): void => {
    if (!data) return;
    if (live.starting) {
      live.startEvents.push({ kind: "output", data });
      return;
    }
    appendReplay(live, data);
    live.lastOutputAt = Date.now();
    recordAttention(live, data);
    deliverOutput(live, data);
  };

  const feedRemoteExit = (live: LiveTerminal, event: TerminalExitEvent): void => {
    if (live.starting) {
      live.startEvents.push({ kind: "exit", event });
      return;
    }
    if (live.exitCode !== undefined) return;
    live.exitCode = event.exitCode;
    if (event.signal !== undefined) live.exitSignal = event.signal;
    if (exitListeners.size === 0) {
      live.pendingExit = event;
      return;
    }
    flushLivePending(live);
    for (const listener of [...exitListeners]) listener(event);
  };

  const closeRemoteHandle = (sessionId: string, kill: boolean): void => {
    const handle = remoteHandles.get(sessionId);
    if (!handle) return;
    remoteHandles.delete(sessionId);
    if (kill) {
      void handle.hc.call("terminal.kill", { terminal: handle.address }).catch(() => undefined);
    }
    if (handle.channel) {
      void handle.channel.close().catch(() => undefined);
    }
  };

  function handleNativeEvent(payload: unknown): void {
    if (!payload || typeof payload !== "object") return;
    const value = payload as Record<string, unknown>;
    if (typeof value.id !== "string") return;
    const live = liveById.get(value.id);
    if (!live) return;
    const generation =
      typeof value.generation === "number" && Number.isFinite(value.generation)
        ? value.generation
        : undefined;
    if (value.kind === "output" && typeof value.data === "string" && value.data.length > 0) {
      const seq =
        typeof value.seq === "number" && Number.isFinite(value.seq) ? value.seq : undefined;
      if (live.starting) {
        live.startEvents.push({
          kind: "output",
          ...(generation !== undefined ? { gen: generation } : {}),
          data: value.data,
          ...(seq !== undefined ? { seq } : {}),
        });
        return;
      }
      if (generation !== undefined && live.generation !== undefined && generation !== live.generation)
        return;
      if (seq !== undefined && seq <= live.lastSeq) return;
      if (seq !== undefined) live.lastSeq = seq;
      appendReplay(live, value.data);
      live.lastOutputAt = Date.now();
      recordAttention(live, value.data);
      deliverOutput(live, value.data);
      return;
    }
    if (value.kind === "exit") {
      const exitCode =
        typeof value.exitCode === "number" && Number.isFinite(value.exitCode)
          ? value.exitCode
          : 0;
      const signal =
        typeof value.signal === "number" && Number.isFinite(value.signal)
          ? value.signal
          : undefined;
      const event: TerminalExitEvent = {
        id: live.id,
        exitCode,
        ...(signal !== undefined ? { signal } : {}),
      };
      if (live.starting) {
        live.startEvents.push({
          kind: "exit",
          ...(generation !== undefined ? { gen: generation } : {}),
          event,
        });
        return;
      }
      if (generation !== undefined && live.generation !== undefined && generation !== live.generation)
        return;
      live.exitCode = exitCode;
      live.exitSignal = signal;
      flushLivePending(live);
      if (exitListeners.size === 0) live.pendingExit = event;
      else for (const listener of [...exitListeners]) listener(event);
    }
  }

  function takeCancel(token: number): boolean {
    if (!cancelledTokens.has(token)) return false;
    cancelledTokens.delete(token);
    return true;
  }

  function cancel(token: number): void {
    cancelledTokens.add(token);
    if (cancelledTokens.size > 32) {
      const oldest = cancelledTokens.values().next().value;
      if (oldest !== undefined) cancelledTokens.delete(oldest);
    }
  }

  function forgetLive(live: LiveTerminal): void {
    if (liveById.get(live.id) === live) liveById.delete(live.id);
    if (liveByKey.get(live.key) === live) liveByKey.delete(live.key);
  }

  async function killLive(live: LiveTerminal): Promise<void> {
    forgetLive(live);
    if (remoteHandles.has(live.id)) {
      closeRemoteHandle(live.id, false);
      return;
    }
    try {
      await invokeNative("terminal_kill", { id: live.id });
    } catch {
    }
  }

  async function planRecordLaunch(
    record: TerminalSessionRecord,
  ): Promise<{ argv?: string[]; env?: Record<string, string> }> {
    const agentKind = record.agentKind ?? "shell";
    if (agentKind === "shell") return {};
    if (agentKind === "gjc") throw new Error("GJC runs in the chat, not in a terminal session");
    const agents = await listAgentsCached();
    const agent = agents.find((candidate) => candidate.id === agentKind);
    if (!agent || !agent.installed || !agent.binary) {
      throw new Error(`${agent?.name ?? agentKind}: ${agent?.reason ?? "not installed"}`);
    }
    const env = { GAJAE_SESSION_ID: record.id };
    const launch = launchArgs(agentKind as AgentKindId, record.launch);
    if (agentKind === "omp") {
      return {
        argv: [
          agent.binary,
          ...(record.transcriptPath ? ["--resume", record.transcriptPath] : []),
          ...launch,
        ],
        env,
      };
    }
    if (agentKind === "claude") {
      const ref = record.agentSessionRef;
      const resume = ref !== undefined && record.transcriptPath !== undefined;
      return {
        argv: [
          agent.binary,
          ...(ref ? (resume ? ["--resume", ref] : ["--session-id", ref]) : []),
          ...launch,
        ],
        env,
      };
    }
    return { argv: [agent.binary, ...launch], env };
  }

  function newLive(
    id: string,
    key: string,
    token: number,
    cwd: string,
  ): LiveTerminal {
    return {
      id,
      key,
      token,
      cwd,
      views: new Set([token]),
      replay: "",
      lastSeq: 0,
      starting: true,
      startEvents: [],
      pendingOutput: [],
      scanner: new AttentionScanner(),
    };
  }

  function finalizeLive(live: LiveTerminal, response: Record<string, unknown>): void {
    if (typeof response.cwd === "string" && response.cwd) live.cwd = response.cwd;
    if (typeof response.generation === "number" && Number.isFinite(response.generation))
      live.generation = response.generation;
    live.replay = typeof response.replay === "string" ? response.replay : "";
    live.lastSeq =
      typeof response.replaySeq === "number" && Number.isFinite(response.replaySeq)
        ? response.replaySeq
        : new TextEncoder().encode(live.replay).length;
    if (live.replay.length > 0) live.lastOutputAt = Date.now();
    if (typeof response.exitCode === "number" && Number.isFinite(response.exitCode)) {
      live.exitCode = response.exitCode;
      if (typeof response.signal === "number" && Number.isFinite(response.signal))
        live.exitSignal = response.signal;
    }
    for (const pending of live.startEvents) {
      if (
        pending.gen !== undefined &&
        live.generation !== undefined &&
        pending.gen !== live.generation
      )
        continue;
      if (pending.kind === "output" && pending.data !== undefined) {
        if (pending.seq !== undefined && pending.seq <= live.lastSeq) continue;
        if (pending.seq !== undefined) live.lastSeq = pending.seq;
        appendReplay(live, pending.data);
        live.lastOutputAt = Date.now();
        recordAttention(live, pending.data);
        live.pendingOutput.push(pending.data);
      } else if (pending.kind === "exit" && pending.event && live.exitCode === undefined) {
        live.exitCode = pending.event.exitCode;
        live.exitSignal = pending.event.signal;
        live.pendingExit = pending.event;
      }
    }
    live.startEvents = [];
    live.starting = false;
    if (live.pendingOutput.length > 0 || live.pendingExit) {
      setTimeout(() => flushLivePending(live), 0);
    }
  }

  async function rejoinLive(
    live: LiveTerminal,
    request: TerminalStartRequest,
    cols: number | undefined,
    rows: number | undefined,
  ): Promise<TerminalSessionInfo> {
    live.views.add(request.token);
    const remote = remoteHandles.get(live.id);
    if (remote) {
      const nextCols = cols ?? remote.cols;
      const nextRows = rows ?? remote.rows;
      remote.cols = nextCols;
      remote.rows = nextRows;
      remote.channel?.resize(nextCols, nextRows);
      if (remote.paused) {
        remote.paused = false;
        const chunks = remote.pausedData.splice(0);
        for (const chunk of chunks) feedRemoteOutput(live, chunk);
        if (remote.channel && remote.owed > 0) {
          remote.channel.credit(remote.owed);
          remote.owed = 0;
        }
      }
      return {
        id: live.id,
        cwd: live.cwd,
        ...(live.replay ? { replay: live.replay } : {}),
        ...(live.exitCode !== undefined ? { exitCode: live.exitCode } : {}),
        backend: "hc",
        remote: true,
      };
    }
    void invokeNative("terminal_pause", { id: live.id, paused: false }).catch(() => undefined);
    if (cols !== undefined && rows !== undefined) {
      void invokeNative("terminal_resize", { id: live.id, cols, rows }).catch(() => undefined);
    }
    return {
      id: live.id,
      cwd: live.cwd,
      ...(live.replay ? { replay: live.replay } : {}),
      ...(live.exitCode !== undefined ? { exitCode: live.exitCode } : {}),
      backend: "pty",
    };
  }

  async function resolveRemoteConnection(
    record: TerminalSessionRecord,
  ): Promise<RemoteTerminalConnection> {
    const known = remoteContexts.get(record.id);
    if (known && (!record.machineId || known.machineId === record.machineId)) return known;
    if (!options.connectRemoteMachine || !record.machineId) {
      throw new Error("Remote machine connection is not available");
    }
    const connection = await options.connectRemoteMachine(record.machineId);
    remoteContexts.set(record.id, connection);
    return connection;
  }

  async function startRemoteSession(
    stored: TerminalSessionRecord,
    request: TerminalStartRequest,
    token: number,
    cols: number | undefined,
    rows: number | undefined,
    key: string,
  ): Promise<TerminalSessionInfo> {
    closeRemoteHandle(stored.id, false);
    const live = newLive(stored.id, key, token, stored.workspace);
    liveById.set(stored.id, live);
    liveByKey.set(key, live);
    try {
      const connection = await resolveRemoteConnection(stored);
      let address = stored.terminalAddress;
      let listed = await connection.hc.call("terminal.list", {});
      let existing = address
        ? listed.terminals.find((item) => item.address === address)
        : undefined;
      if (existing && address && request.restart) {
        await connection.hc.call("terminal.kill", { terminal: address }).catch(() => undefined);
        existing = undefined;
      }
      if (!existing) {
        const argv = stored.remoteArgv && stored.remoteArgv.length > 0 ? stored.remoteArgv : undefined;
        const started = await connection.hc.call("terminal.run", {
          ...(argv ? { argv } : {}),
          ...(stored.workspace && stored.workspace !== "~" ? { cwd: stored.workspace } : {}),
          labels: { "peacock.session": stored.id },
          no_parent: true,
          no_notify: true,
          name: stored.title,
          size: { cols: cols ?? 80, rows: rows ?? 24 },
        });
        address = started.address;
        stored.terminalAddress = address;
        stored.coreId = connection.coreId;
        await updateRecord(stored.id, (record) => ({
          ...record,
          terminalAddress: address,
          coreId: connection.coreId,
        }));
      } else if (stored.coreId !== connection.coreId) {
        stored.coreId = connection.coreId;
        await updateRecord(stored.id, (record) => ({ ...record, coreId: connection.coreId }));
      }
      if (!address) throw new Error("Remote terminal address is missing");
      const attachCols = cols ?? (existing?.cols ? clampDimension(existing.cols, 80) : undefined) ?? 80;
      const attachRows = rows ?? (existing?.rows ? clampDimension(existing.rows, 24) : undefined) ?? 24;
      const handle: RemoteAttachHandle = {
        hc: connection.hc,
        address,
        coreId: connection.coreId,
        cols: attachCols,
        rows: attachRows,
        paused: false,
        owed: 0,
        pausedData: [],
        decoder: new TextDecoder(),
      };
      remoteHandles.set(stored.id, handle);
      const opened = await connection.hc.open(
        "terminal.attach",
        { terminal: address, cols: attachCols, rows: attachRows, history: 2000 },
        {
          credit: "manual",
          onData: (payload) => {
            handle.owed += payload.length;
            const text = handle.decoder.decode(payload, { stream: true });
            if (handle.paused) {
              if (text) handle.pausedData.push(text);
            } else {
              if (text) feedRemoteOutput(live, text);
              if (handle.channel && handle.owed > 0) {
                handle.channel.credit(handle.owed);
                handle.owed = 0;
              }
            }
          },
          onClose: (reason) => {
            const tail = handle.decoder.decode();
            if (tail) feedRemoteOutput(live, tail);
            if (remoteHandles.get(stored.id) === handle) remoteHandles.delete(stored.id);
            const code = typeof reason?.exit_code === "number" ? reason.exit_code : null;
            const signal = typeof reason?.signal === "number" ? reason.signal : undefined;
            const why = typeof reason?.reason === "string" ? reason.reason : undefined;
            const normal = why === "exited" || why === "killed" || why === "server_stop" || code !== null;
            const event: TerminalExitEvent = {
              id: live.id,
              exitCode: code ?? (signal !== undefined ? 128 + signal : 0),
              ...(signal !== undefined ? { signal } : {}),
              ...(!normal ? { disconnected: true } : {}),
            };
            feedRemoteExit(live, event);
          },
        },
      );
      handle.channel = opened.channel;
      if (handle.owed > 0 && !handle.paused) {
        handle.channel.credit(handle.owed);
        handle.owed = 0;
      }
      if (takeCancel(token)) {
        closeRemoteHandle(stored.id, false);
        forgetLive(live);
        throw new Error("Terminal start was cancelled");
      }
      finalizeLive(live, { cwd: stored.workspace });
      return {
        id: live.id,
        cwd: live.cwd,
        ...(live.replay ? { replay: live.replay } : {}),
        backend: "hc",
        remote: true,
      };
    } catch (error) {
      if (remoteHandles.get(stored.id) && !liveById.get(stored.id)?.exitCode) {
        closeRemoteHandle(stored.id, false);
      }
      forgetLive(live);
      throw parseNativeError(error);
    }
  }

  async function openRemoteTerminal(
    context: RemoteTerminalCreationContext,
  ): Promise<{ sessionId: string; machineId: string }> {
    const machineId = context.machine.id;
    const coreId = context.coreId;
    const connection: RemoteTerminalConnection = {
      hc: context.hc,
      coreId,
      machineId,
      machineName: context.machine.name,
    };
    await ensureLoaded();
    const existing = context.terminalAddress
      ? records.find(
          (record) =>
            record.machineId === machineId && record.terminalAddress === context.terminalAddress,
        )
      : undefined;
    if (existing) {
      remoteContexts.set(existing.id, connection);
      if (existing.coreId !== coreId) {
        existing.coreId = coreId;
        await updateRecord(existing.id, (record) => ({ ...record, coreId }));
      }
      return { sessionId: existing.id, machineId };
    }
    const id = `${TERMINAL_SESSION_PREFIX}${newId()}`;
    const record: TerminalSessionRecord = {
      id,
      title: sessionTitle(context.title),
      workspace: context.workspace || "~",
      createdAt: now().toISOString(),
      agentKind: "shell",
      machineId,
      machineName: context.machine.name,
      ...(context.terminalAddress
        ? { terminalAddress: context.terminalAddress, coreId }
        : {}),
      ...(context.remoteArgv && context.remoteArgv.length > 0
        ? { remoteArgv: [...context.remoteArgv] }
        : {}),
    };
    remoteContexts.set(id, connection);
    await enqueue(async () => {
      await ensureLoaded();
      await persist([record, ...records]);
    });
    return { sessionId: id, machineId };
  }

  async function start(request: TerminalStartRequest): Promise<TerminalSessionInfo> {
    if (
      !request ||
      typeof request.token !== "number" ||
      !Number.isSafeInteger(request.token) ||
      request.token <= 0
    )
      throw new Error("Terminal token is required");
    if (
      request.session !== undefined &&
      (typeof request.session !== "string" || !isTerminalSessionId(request.session))
    )
      throw new Error("Terminal session ID is invalid");
    if (
      request.colorScheme !== undefined &&
      request.colorScheme !== "dark" &&
      request.colorScheme !== "light"
    )
      throw new Error("Terminal color scheme is invalid");
    const token = request.token;
    if (takeCancel(token)) throw new Error("Terminal start was cancelled");
    const cols = clampDimension(request.cols, 80);
    const rows = clampDimension(request.rows, 24);
    const key = request.session ?? "";
    await ensureLoaded();
    const stored = key ? records.find((record) => record.id === key) : undefined;
    if (key && !stored) throw new Error("Terminal session not found");
    const current = liveByKey.get(key);
    if (current && key && !request.restart) return rejoinLive(current, request, cols, rows);
    if (current) {
      if (!key) await killLive(current);
      else forgetLive(current);
    }
    if (stored?.machineId) return startRemoteSession(stored, request, token, cols, rows, key);
    const id = stored ? stored.id : newId();
    const cwd = stored ? stored.workspace : (request.cwd ?? "");
    const plan = stored ? await planRecordLaunch(stored) : {};
    const live = newLive(id, key, token, cwd);
    liveById.set(id, live);
    liveByKey.set(key, live);
    try {
      await ensureListening();
      const payload: Record<string, unknown> = {
        id,
        cwd,
        ...(cols !== undefined ? { cols } : {}),
        ...(rows !== undefined ? { rows } : {}),
        ...(request.colorScheme ? { colorScheme: request.colorScheme } : {}),
        ...(stored && request.restart ? { restart: true } : {}),
        persistent: Boolean(stored),
        ...(plan.argv ? { argv: plan.argv } : {}),
        ...(plan.env ? { env: plan.env } : {}),
      };
      let raw: unknown;
      try {
        raw = await invokeNative("terminal_start", { request: payload });
      } catch (error) {
        throw parseNativeError(error);
      }
      if (takeCancel(token)) {
        forgetLive(live);
        if (!stored) await killLive(live);
        throw new Error("Terminal start was cancelled");
      }
      if (!raw || typeof raw !== "object") throw new Error("terminal_start returned an invalid response");
      const response = raw as Record<string, unknown>;
      finalizeLive(live, response);
      return {
        id: live.id,
        cwd: live.cwd,
        ...(live.replay ? { replay: live.replay } : {}),
        ...(live.exitCode !== undefined ? { exitCode: live.exitCode } : {}),
        backend: "pty",
      };
    } catch (error) {
      if (liveById.get(id) === live) forgetLive(live);
      throw error instanceof Error ? error : parseNativeError(error);
    }
  }

  function write(id: string, data: string): void {
    if (typeof id !== "string" || typeof data !== "string" || data.length === 0) return;
    const remote = remoteHandles.get(id);
    if (remote) {
      remote.channel?.write(data);
      return;
    }
    void invokeNative("terminal_write", { id, data }).catch(() => undefined);
  }

  function resize(id: string, cols: number, rows: number): void {
    if (typeof id !== "string") return;
    const nextCols = clampDimension(cols, 80);
    const nextRows = clampDimension(rows, 24);
    if (nextCols === undefined || nextRows === undefined) return;
    const remote = remoteHandles.get(id);
    if (remote) {
      remote.cols = nextCols;
      remote.rows = nextRows;
      remote.channel?.resize(nextCols, nextRows);
      return;
    }
    void invokeNative("terminal_resize", { id, cols: nextCols, rows: nextRows }).catch(
      () => undefined,
    );
  }

  function setPaused(id: string, paused: boolean): void {
    if (typeof id !== "string" || typeof paused !== "boolean") return;
    const remote = remoteHandles.get(id);
    if (remote) {
      if (paused) {
        remote.paused = true;
        return;
      }
      remote.paused = false;
      const chunks = remote.pausedData.splice(0);
      const live = liveById.get(id);
      if (live) for (const chunk of chunks) feedRemoteOutput(live, chunk);
      if (remote.channel && remote.owed > 0) {
        remote.channel.credit(remote.owed);
        remote.owed = 0;
      }
      return;
    }
    void invokeNative("terminal_pause", { id, paused }).catch(() => undefined);
  }

  async function dispose(token: number): Promise<void> {
    if (typeof token === "number") {
      for (const live of liveByKey.values()) {
        if (live.key !== "" && live.views.delete(token)) return;
      }
      cancel(token);
    }
    const surface = liveByKey.get("");
    if (!surface) return;
    if (token !== undefined && surface.token !== token) return;
    await killLive(surface);
  }

  async function listSessions(): Promise<AgentSession[]> {
    await ensureLoaded();
    return [...records]
      .sort(
        (left, right) =>
          (timestampMs(right.createdAt) ?? 0) - (timestampMs(left.createdAt) ?? 0),
      )
      .map(toAgentSession);
  }

  async function createSessionRecord(input: TerminalSessionCreateInput): Promise<AgentSession> {
    if (!input || typeof input !== "object") throw new Error("Terminal session input is required");
    const title = sessionTitle(input.title);
    const workspace = checkedAbsoluteWorkspace(input.workspace);
    const agentKind = input.agentKind === undefined ? "shell" : input.agentKind;
    if (!isAgentKindId(agentKind) || agentKind === "gjc")
      throw new Error("Terminal agent is invalid");
    const launch = launchOptions(agentKind, typeof input.launch === "string" ? undefined : input.launch);
    if (input.isolation !== undefined && input.isolation !== "workspace" && input.isolation !== "worktree")
      throw new Error("Session isolation must be workspace or worktree");
    if (input.isolation === "worktree")
      throw new Error("A session in its own worktree needs herdr-core");
    if (input.worktreeBranch !== undefined)
      throw new Error("Session worktree branch requires worktree isolation");
    if (typeof input.machineId === "string" && input.machineId.trim())
      throw new Error("Remote terminals are not available in the native app");
    const record: TerminalSessionRecord = {
      id: `${TERMINAL_SESSION_PREFIX}${newId()}`,
      title,
      workspace,
      createdAt: now().toISOString(),
      agentKind,
      ...(launch ? { launch } : {}),
    };
    return enqueue(async () => {
      await ensureLoaded();
      const next = [record, ...records];
      await persist(next);
      return toAgentSession(record);
    });
  }

  async function renameSession(sessionId: string, title: string): Promise<void> {
    if (typeof sessionId !== "string" || !isTerminalSessionId(sessionId))
      throw new Error("Terminal session ID is invalid");
    const nextTitle = sessionTitle(title);
    await enqueue(async () => {
      await ensureLoaded();
      const index = records.findIndex((record) => record.id === sessionId);
      if (index < 0) throw new Error("Terminal session not found");
      const next = records.map((record, position) =>
        position === index ? { ...record, title: nextTitle } : record,
      );
      await persist(next);
    });
  }

  async function confirmSessionRemoval(sessionId: string): Promise<boolean> {
    if (typeof sessionId !== "string" || !isTerminalSessionId(sessionId)) return false;
    let record: TerminalSessionRecord | undefined;
    try {
      await ensureLoaded();
      record = records.find((candidate) => candidate.id === sessionId);
    } catch {
      record = undefined;
    }
    const detail = [record?.title, "이 세션에서 실행 중인 셸과 프로그램을 종료합니다."]
      .filter(Boolean)
      .join("\n\n");
    return confirm("터미널 세션을 삭제할까요?", detail);
  }

  async function deleteSession(sessionId: string): Promise<SessionRemovalResult | void> {
    if (typeof sessionId !== "string" || !isTerminalSessionId(sessionId))
      throw new Error("Terminal session ID is invalid");
    await ensureLoaded();
    const record = records.find((entry) => entry.id === sessionId);
    const handle = remoteHandles.get(sessionId);
    const remoteAddress = handle?.address ?? record?.terminalAddress;
    closeRemoteHandle(sessionId, false);
    if (record?.machineId && remoteAddress) {
      try {
        const connection = await resolveRemoteConnection(record);
        await connection.hc.call("terminal.kill", { terminal: remoteAddress });
      } catch (error) {
        const kind =
          typeof error === "object" && error !== null && "kind" in error
            ? String((error as { kind: unknown }).kind)
            : "";
        if (kind !== "not_found") throw parseNativeError(error);
      }
    } else if (!record?.machineId) {
      try {
        await invokeNative("terminal_kill", { id: sessionId });
      } catch (error) {
        throw parseNativeError(error);
      }
    }
    await enqueue(async () => {
      await ensureLoaded();
      const next = records.filter((record) => record.id !== sessionId);
      if (next.length === records.length) return;
      await persist(next);
    });
  }

  async function killBackground(): Promise<number> {
    try {
      const count = await invokeNative("terminal_kill_all");
      return typeof count === "number" && Number.isFinite(count) ? count : 0;
    } catch (error) {
      throw parseNativeError(error);
    }
  }

  async function listAgents(): Promise<AgentAvailability[]> {
    return listAgentsCached();
  }

  function onOutput(listener: (event: TerminalOutputEvent) => void): () => void {
    void ensureListening().catch(() => undefined);
    outputListeners.add(listener);
    for (const live of liveById.values()) flushLivePending(live);
    return () => {
      outputListeners.delete(listener);
    };
  }

  function onExit(listener: (event: TerminalExitEvent) => void): () => void {
    void ensureListening().catch(() => undefined);
    exitListeners.add(listener);
    for (const live of liveById.values()) flushLivePending(live);
    return () => {
      exitListeners.delete(listener);
    };
  }

  function onAttention(listener: (event: TerminalAttentionEvent) => void): () => void {
    attentionListeners.add(listener);
    return () => {
      attentionListeners.delete(listener);
    };
  }

  async function openBackgroundLive(record: TerminalSessionRecord): Promise<LiveTerminal> {
    const existing = liveByKey.get(record.id);
    if (existing) return existing;
    const plan = await planRecordLaunch(record);
    const live = newLive(record.id, record.id, 0, record.workspace);
    live.views.clear();
    liveById.set(record.id, live);
    liveByKey.set(record.id, live);
    try {
      await ensureListening();
      const raw = await invokeNative("terminal_start", {
        request: {
          id: record.id,
          cwd: record.workspace,
          cols: 120,
          rows: 30,
          persistent: true,
          ...(plan.argv ? { argv: plan.argv } : {}),
          ...(plan.env ? { env: plan.env } : {}),
        },
      });
      if (!raw || typeof raw !== "object")
        throw new Error("terminal_start returned an invalid response");
      finalizeLive(live, raw as Record<string, unknown>);
      return live;
    } catch (error) {
      if (liveById.get(record.id) === live) forgetLive(live);
      throw error instanceof Error ? error : parseNativeError(error);
    }
  }

  async function waitUntilReady(live: LiveTerminal, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (live.exitCode !== undefined) return false;
      if (
        live.replay.length > 0 &&
        live.lastOutputAt !== undefined &&
        Date.now() - live.lastOutputAt >= 400
      )
        return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  async function sendFirstMessage(
    sessionId: string,
    input: MessageInput,
  ): Promise<MessageDelivery> {
    if (typeof sessionId !== "string" || !isTerminalSessionId(sessionId))
      throw new Error("Terminal session ID is invalid");
    const text = typeof input?.text === "string" ? input.text : "";
    if (!text.trim()) return { kind: "not_executed", detail: "메시지가 비어 있습니다." };
    await ensureLoaded();
    const record = records.find((candidate) => candidate.id === sessionId);
    if (!record)
      return { kind: "not_executed", detail: "터미널 세션을 찾지 못했습니다." };
    let live: LiveTerminal;
    try {
      live = await openBackgroundLive(record);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { kind: "not_executed", detail };
    }
    const ready = await waitUntilReady(live, 15_000);
    if (live.exitCode !== undefined) {
      return {
        kind: "not_executed",
        detail: `터미널이 종료되었습니다 (${live.exitCode}).`,
      };
    }
    if (!ready) {
      return { kind: "not_executed", detail: "터미널이 준비되지 않았습니다." };
    }
    if (/Do you trust|trust this folder|trust the files/iu.test(live.replay)) {
      return {
        kind: "not_executed",
        detail: "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요.",
      };
    }
    const safe = text.replaceAll("\x1b[201~", "");
    try {
      await invokeNative("terminal_write", {
        id: live.id,
        data: `\x1b[200~${safe}\x1b[201~\r`,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { kind: "not_executed", detail };
    }
    return "prompt";
  }

  return {
    start,
    write,
    resize,
    setPaused,
    dispose,
    listSessions,
    createSession: createSessionRecord,
    renameSession,
    confirmSessionRemoval,
    deleteSession,
    killBackground,
    listAgents,
    pathForFile(file: File): string {
      const path = (file as File & { path?: string }).path;
      return typeof path === "string" ? path : "";
    },
    async savePastedImage(mimeType: string, data: ArrayBuffer): Promise<string> {
      const extension = pastedImageExtension(mimeType);
      const encoded = bytesToBase64(new Uint8Array(data));
      return saveAttachment(`pasted.${extension}`, extension, encoded);
    },
    onOutput,
    onExit,
    onAttention,
    sendFirstMessage,
    openRemoteTerminal,
  };
}
