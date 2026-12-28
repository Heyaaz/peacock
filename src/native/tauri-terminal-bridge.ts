import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { listen as tauriListen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { confirmed, nativeConfirm, type NativeConfirm } from "./native-confirm";
import { TerminalModeTracker } from "../../core/terminal-modes";
import { matchCommandRule, type CommandRule, type CommandRuleDecision } from "../../shared/command-rules";
import { AGENT_CATALOG, agentCatalogEntry } from "../../shared/agent-catalog";
import type {
  AgentControlPreferences,
  AgentKindId,
  AgentSession,
  ManagedWorktree,
  MessageDelivery,
  MessageInput,
  SessionRemovalResult,
  SessionStatus,
  TranscriptItem,
} from "../../shared/agent-contract";
import { isAgentKindId, parseManagedWorktree } from "../../shared/agent-contract";
import { launchOptions, type AgentLaunchOptions } from "../../shared/agent-launch";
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
  nativeGitCommit,
  nativeGitDiff,
  nativeGitPush,
  nativeGitStage,
  nativeGitStatus,
  nativeGitUnstage,
  nativePreviewFile,
  nativePrCreate,
  nativePrFind,
  nativeProgramVersion,
  nativeWorkspaceFiles,
  nativeRepoRun,
  nativeStoreRead,
  nativeStoreWrite,
  parseNativeError,
} from "./native-bridge";
import {
  checkedAbsoluteWorkspace,
  checkedWorktreeBranch,
  createNativeWorktree,
  type NativeWorktreeCreation,
  type NativeWorktreeRequest,
} from "./native-worktree";
import { SessionWorktreeRemoval, discardNativeSessionWorktree } from "./native-session-worktree";
import { readClaudeTerminalTranscript } from "./native-claude-transcript";
import type { CodexHookListing } from "./terminal-agent-codex";
import {
  canConduct,
  delegationOf,
  orchestratorOf,
  parseSessionDelegation,
  type TerminalAgentRecord,
  type TerminalSessionDelegationFields,
} from "./terminal-agent-delegation";
import { nativeSavePastedImage } from "./native-workspace-ops";
import {
  TerminalAgentController,
  timestampMs,
  type TerminalAgentGit,
  type TerminalHookPaths,
  type TerminalLaunchPlan,
  type TerminalScreen,
} from "./terminal-agent-controller";
import type { TerminalCommandRules } from "./terminal-agent-approvals";
import type { TranscriptChunk, TranscriptLocation } from "./terminal-agent-transcripts";
import { renderScreenLines } from "./terminal-screen";
import { typingBlocker } from "./terminal-trust-screen";
import type { Channel, HcConnection } from "../../core/herdr-core/connection";
import type { RemoteTerminalCreationContext } from "./tauri-mesh-bridge";

export interface RemoteTerminalConnection {
  hc: HcConnection;
  coreId: string;
  machineId: string;
  machineName: string;
}

export interface TerminalCommandRulesSource {
  rulesForWorkspace(root: string): Promise<CommandRule[]>;
  add(root: string, prefix: string, decision: CommandRuleDecision): Promise<unknown>;
}

export interface TerminalDragDrop {
  type: "drop";
  paths: string[];
  x: number;
  y: number;
}

export type TerminalWorktreeRemoval = Pick<SessionWorktreeRemoval, "remember" | "decide" | "run">;

export interface TerminalSessionCreateRequest extends TerminalSessionCreateInput, TerminalSessionDelegationFields {
  worktree?: ManagedWorktree;
}

export interface TauriTerminalOptions {
  connectRemoteMachine?: (machineId: string) => Promise<RemoteTerminalConnection>;
  commandRules?: TerminalCommandRulesSource;
  locale?: () => string | undefined;
  listenHooks?: (handler: (payload: unknown) => void) => Promise<() => void>;
  listenDragDrop?: (handler: (event: TerminalDragDrop) => void) => Promise<() => void>;
  dropTarget?: (x: number, y: number) => Element | null;
  worktrees?: TerminalWorktreeRemoval;
  createWorktree?: (request: NativeWorktreeRequest) => Promise<NativeWorktreeCreation>;
  discardWorktree?: (created: NativeWorktreeCreation) => Promise<void>;
  git?: TerminalAgentGit;
  readiness?: { timeoutMs?: number; pollMs?: number };
  transcripts?: { pollMs?: number; initialBytes?: number };
  newRef?: () => string;
  findExecutable?: (name: string) => Promise<string | null>;
  programVersion?: (program: string, args: string[]) => Promise<string | null>;
  readClaudeTranscript?: (path: string, sessionId: string) => Promise<TranscriptItem[]>;
  invokeNative?: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  listenEvents?: (handler: (payload: unknown) => void) => Promise<() => void>;
  readStore?: (name: string) => Promise<string | null>;
  writeStore?: (name: string, content: string) => Promise<void>;
  confirm?: NativeConfirm;
  now?: () => Date;
  newId?: () => string;
  cacheMs?: number;
}

export interface TauriTerminalBridge extends TerminalDesktopBridge {
  readonly agents: TerminalAgentController;
  createSession(input: TerminalSessionCreateRequest): Promise<AgentSession>;
  findAgent(kind: AgentKindId): Promise<AgentAvailability>;
  getTranscript(sessionId: string): Promise<TranscriptItem[]>;
  sendFirstMessage(sessionId: string, input: MessageInput): Promise<MessageDelivery>;
  openRemoteTerminal(context: RemoteTerminalCreationContext): Promise<{ sessionId: string; machineId: string }>;
}

const STORE_FILE = "terminal-sessions.json";
const EVENT_NAME = "terminal:event";
const HOOK_EVENT_NAME = "terminal:hook";
const TERMINAL_HOST_SELECTOR = ".terminal-pane__host";
const MACHINE_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const REPLAY_LIMIT = 512 * 1024;
const RECENT_AGENTS_MS = 10 * 60_000;
const BACKGROUND_COLS = 120;
const BACKGROUND_ROWS = 30;
const FIRST_MESSAGE_READY_MS = 15_000;
const FIRST_MESSAGE_RETRY_MS = 100;
const TYPING_CHANGED_DETAIL = "터미널 화면이 계속 바뀌어 보내지 않았습니다. 터미널에서 직접 입력해 주세요.";
const TYPING_BLOCKED_DETAIL = {
  trust: "터미널에서 이 폴더의 신뢰를 먼저 승인해 주세요.",
  dialog: "터미널에서 확인 창에 먼저 답해 주세요.",
  unreadable: "터미널 화면을 확인하지 못해 보내지 않았습니다. 터미널에서 직접 입력해 주세요.",
};
const TITLE_LIMIT = 200;
const MAX_DIMENSION = 1000;
const TERMINAL_ADDRESS = /^[A-Za-z0-9_./-]{1,128}$/u;
const AGENT_SESSION_REF = /^[A-Za-z0-9_-]{1,128}$/u;

export function parseAgentVersion(output: string): string | undefined {
  return /\d+\.\d+(?:\.\d+)?/u.exec(output)?.[0];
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

function baseName(value: string): string {
  const trimmed = value.replace(/\/+$/u, "");
  const index = trimmed.lastIndexOf("/");
  return index >= 0 ? trimmed.slice(index + 1) : trimmed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function worktreeSuffix(): string {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  return `${Date.now().toString(36)}-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

function parseHookPaths(raw: unknown): TerminalHookPaths {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (typeof value.claudeSettingsPath !== "string" || typeof value.ompExtensionPath !== "string")
    throw new Error("terminal_hooks_start returned an invalid response");
  return {
    claudeSettingsPath: value.claudeSettingsPath,
    ompExtensionPath: value.ompExtensionPath,
    ...(typeof value.relayPath === "string" ? { relayPath: value.relayPath } : {}),
  };
}

function parseCodexHooks(raw: unknown): CodexHookListing | undefined {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (!Array.isArray(value.hooks)) return undefined;
  const hooks = value.hooks.flatMap((entry: unknown) => {
    const { key, currentHash, command, source } =
      entry && typeof entry === "object" ? (entry as Record<string, unknown>) : ({} as Record<string, unknown>);
    return typeof key === "string" && typeof currentHash === "string" && typeof command === "string" && typeof source === "string"
      ? [{ key, currentHash, command, source }]
      : [];
  });
  return { hooks, ...(typeof value.codexHome === "string" ? { codexHome: value.codexHome } : {}) };
}

function parseTranscriptChunk(raw: unknown): TranscriptChunk | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  if (value.missing === true) return undefined;
  const number = (field: unknown): number =>
    typeof field === "number" && Number.isFinite(field) ? field : 0;
  if (typeof value.identity !== "string" || typeof value.path !== "string") return undefined;
  return {
    path: value.path,
    size: number(value.size),
    identity: value.identity,
    text: typeof value.text === "string" ? value.text : "",
    consumed: number(value.consumed),
    read: number(value.read),
  };
}

async function nativeCall<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw parseNativeError(error);
  }
}

const nativeTerminalGit: TerminalAgentGit = {
  diff: (sessionId, workspace) => nativeCall(() => nativeGitDiff(sessionId, workspace)),
  status: (workspace) => nativeCall(() => nativeGitStatus(workspace)),
  stage: (workspace, paths) => nativeCall(() => nativeGitStage(workspace, paths)),
  unstage: (workspace, paths) => nativeCall(() => nativeGitUnstage(workspace, paths)),
  commit: (workspace, message) => nativeCall(() => nativeGitCommit(workspace, message)),
  push: (workspace) => nativeCall(() => nativeGitPush(workspace)),
  toplevel: async (workspace) => {
    const result = await nativeRepoRun("git", ["rev-parse", "--show-toplevel"], workspace);
    if (result.code !== 0) throw new Error(result.stderr.trim() || "git rev-parse failed");
    return result.stdout;
  },
  commonDir: async (workspace) => {
    const result = await nativeRepoRun("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], workspace);
    if (result.code !== 0) throw new Error(result.stderr.trim() || "git rev-parse failed");
    return result.stdout;
  },
  findPull: (workspace) => nativeCall(() => nativePrFind(workspace)),
  createPull: (workspace, title, body, confirmed) =>
    nativeCall(() => nativePrCreate(workspace, title, body, confirmed)),
};

function remoteTerminalFinished(item: unknown): boolean {
  if (!item || typeof item !== "object" || !("finished_ms" in item)) return false;
  return item.finished_ms !== null && item.finished_ms !== undefined;
}

function parseOmpLocate(raw: unknown): { path: string; id?: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.path !== "string" || !value.path) return undefined;
  return {
    path: value.path,
    ...(typeof value.id === "string" && value.id ? { id: value.id } : {}),
  };
}

function parseClaudeSession(raw: unknown): { sessionId: string; transcriptPath?: string } | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as Record<string, unknown>;
  if (typeof value.sessionId !== "string" || !value.sessionId) return undefined;
  return {
    sessionId: value.sessionId,
    ...(typeof value.transcriptPath === "string" && value.transcriptPath
      ? { transcriptPath: value.transcriptPath }
      : {}),
  };
}

function defaultListenDragDrop(handler: (event: TerminalDragDrop) => void): Promise<() => void> {
  return getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload;
    if (payload.type !== "drop") return;
    const scale = navigator.platform.startsWith("Mac") ? 1 : window.devicePixelRatio || 1;
    handler({ type: "drop", paths: payload.paths, x: payload.position.x / scale, y: payload.position.y / scale });
  });
}

const REPLAY_LINE_SEARCH = 4096;
const REPLAY_PIECE = 8192;

function replayPieces(text: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + REPLAY_PIECE, text.length);
    if (end < text.length) {
      const last = text.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    pieces.push(JSON.parse(JSON.stringify(text.slice(start, end))) as string);
    start = end;
  }
  return pieces;
}

export class ReplayBuffer {
  private chunks: string[] = [];
  private length = 0;
  private trimmed = false;
  private readonly dropped = new TerminalModeTracker();
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  push(chunk: string): void {
    if (!chunk) return;
    if (chunk.length <= REPLAY_PIECE) this.chunks.push(chunk);
    else this.chunks.push(...replayPieces(chunk));
    this.length += chunk.length;
    while (this.chunks.length > 1 && this.length - this.chunks[0]!.length >= this.limit) {
      const dropped = this.chunks.shift()!;
      this.length -= dropped.length;
      this.dropped.feed(dropped);
      this.trimmed = true;
    }
  }

  read(): string {
    const text = this.chunks.join("");
    if (!this.trimmed && text.length <= this.limit) return text;
    const kept = text.slice(-this.limit);
    const newline = kept.slice(0, REPLAY_LINE_SEARCH).indexOf("\n");
    const tail = newline < 0 ? kept : kept.slice(newline + 1);
    const modes = this.dropped.clone();
    modes.feed(text.slice(0, text.length - tail.length));
    return modes.restore() + tail;
  }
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
  const agentStatus =
    value.agentStatus === "idle" ||
    value.agentStatus === "running" ||
    value.agentStatus === "waiting" ||
    value.agentStatus === "failed"
      ? value.agentStatus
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
      ...(agentStatus ? { agentStatus } : {}),
      ...(worktree ? { worktree } : {}),
      ...(machineId ? { machineId } : {}),
      ...(machineName ? { machineName } : {}),
      ...(remoteArgv && remoteArgv.length > 0 ? { remoteArgv } : {}),
      ...(canConduct(agentKind) && value.delegation !== undefined
        ? { delegation: parseSessionDelegation(value.delegation) ?? { access: "read" as const } }
        : {}),
      ...(canConduct(agentKind) && value.delegation === undefined && value.orchestrator === true
        ? { orchestrator: true }
        : {}),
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
  replay: ReplayBuffer;
  lastSeq: number;
  cols: number;
  rows: number;
  exitCode?: number;
  exitSignal?: number;
  lastOutputAt?: number;
  starting: boolean;
  started: PromiseWithResolvers<void>;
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
  const readClaudeTranscript = options.readClaudeTranscript ?? readClaudeTerminalTranscript;
  const invokeNative =
    options.invokeNative ??
    ((command: string, args?: Record<string, unknown>) => tauriInvoke<unknown>(command, args));
  const listenEvents =
    options.listenEvents ??
    ((handler: (payload: unknown) => void) =>
      tauriListen<unknown>(EVENT_NAME, (event) => handler(event.payload)));
  const readStore = options.readStore ?? nativeStoreRead;
  const writeStore = options.writeStore ?? nativeStoreWrite;
  const confirm: NativeConfirm = options.confirm ?? nativeConfirm;
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => crypto.randomUUID());
  const cacheMs = options.cacheMs ?? 5_000;
  const locale =
    options.locale ??
    (() =>
      typeof navigator !== "undefined" && typeof navigator.language === "string" ? navigator.language : undefined);
  const createWorktree =
    options.createWorktree ?? ((request: NativeWorktreeRequest) => createNativeWorktree(request));
  const discardWorktree =
    options.discardWorktree ?? ((created: NativeWorktreeCreation) => discardNativeSessionWorktree(created));
  const commandRulesSource = options.commandRules;
  const commandRules: TerminalCommandRules | undefined = commandRulesSource
    ? {
        decide: async (root, toolName, command) =>
          matchCommandRule(await commandRulesSource.rulesForWorkspace(root), toolName, command),
        add: async (root, prefix, decision) => {
          await commandRulesSource.add(root, prefix, decision);
        },
      }
    : undefined;

  let cached: { at: number; agents: AgentAvailability[]; executables: string } | undefined;
  let detecting: Promise<AgentAvailability[]> | undefined;

  async function configuredExecutables(): Promise<Map<AgentKindId, string>> {
    const preferences = await getPreferences().catch(() => undefined);
    return new Map(
      AGENT_CATALOG.flatMap((entry) => {
        const configured = preferences?.agents?.[entry.id]?.executable?.trim();
        return configured ? [[entry.id, configured] as const] : [];
      }),
    );
  }

  async function detect(): Promise<AgentAvailability[]> {
    const executables = await configuredExecutables();
    const agents = await Promise.all(
      AGENT_CATALOG.map(async (entry): Promise<AgentAvailability> => {
        if (entry.binaries.length === 0) return { id: entry.id, name: entry.name, installed: true };
        const configured = executables.get(entry.id);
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
    cached = { at: now().getTime(), agents, executables: JSON.stringify([...executables]) };
    return agents;
  }

  function refreshAgents(): Promise<AgentAvailability[]> {
    detecting ??= detect().finally(() => {
      detecting = undefined;
    });
    return detecting;
  }

  async function listAgentsCached(): Promise<AgentAvailability[]> {
    if (cached && now().getTime() - cached.at < cacheMs) return cached.agents;
    return refreshAgents();
  }

  async function recentAgent(kind: AgentKindId): Promise<AgentAvailability | undefined> {
    const known = cached;
    if (!known || now().getTime() - known.at >= RECENT_AGENTS_MS) return undefined;
    const found = known.agents.find((agent) => agent.id === kind);
    if (!found?.installed || JSON.stringify([...(await configuredExecutables())]) !== known.executables) return undefined;
    if (now().getTime() - known.at < cacheMs) return found;
    if (found.configured) return undefined;
    let binary: string | undefined;
    for (const name of agentCatalogEntry(kind).binaries) binary ??= (await findExecutable(name)) ?? undefined;
    if (binary !== found.binary) return undefined;
    void refreshAgents().catch((error: unknown) => console.error("terminal sessions: could not look for agents", error));
    return found;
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

  function reportAgentSession(
    sessionId: string,
    patch: { agentSessionRef?: string; transcriptPath?: string },
  ): void {
    const record = records.find((candidate) => candidate.id === sessionId);
    if (!record) return;
    let changed = false;
    if (
      patch.agentSessionRef &&
      AGENT_SESSION_REF.test(patch.agentSessionRef) &&
      record.agentSessionRef !== patch.agentSessionRef
    ) {
      record.agentSessionRef = patch.agentSessionRef;
      changed = true;
    }
    if (
      patch.transcriptPath &&
      patch.transcriptPath.startsWith("/") &&
      patch.transcriptPath.length <= 4096 &&
      record.transcriptPath !== patch.transcriptPath
    ) {
      record.transcriptPath = patch.transcriptPath;
      changed = true;
    }
    if (!changed) return;
    void enqueue(async () => {
      await ensureLoaded();
      await persist([...records]);
    }).catch((error: unknown) => console.error("terminal sessions: could not save the agent session", error));
  }

  function reportStatus(sessionId: string, status: SessionStatus): void {
    if (status === "unknown" || status === "starting") return;
    const record = records.find((candidate) => candidate.id === sessionId);
    if (!record || record.agentStatus === status) return;
    record.agentStatus = status;
    void enqueue(async () => {
      await ensureLoaded();
      await persist([...records]);
    }).catch((error: unknown) => console.error("terminal sessions: could not save the agent status", error));
  }

  async function findAgent(kind: AgentKindId): Promise<AgentAvailability> {
    const recent = await recentAgent(kind);
    if (recent) return recent;
    const agents = await listAgentsCached();
    return (
      agents.find((candidate) => candidate.id === kind) ?? {
        id: kind,
        name: agentCatalogEntry(kind).name,
        installed: false,
        reason: "설치되어 있지 않습니다",
      }
    );
  }

  const agents = new TerminalAgentController({
    get: (sessionId) => records.find((record) => record.id === sessionId),
    list: () => records,
    reportAgentSession,
    reportStatus,
    detect: findAgent,
    writeTerminal: async (sessionId, data) => {
      try {
        await invokeNative("terminal_write", { id: sessionId, data });
      } catch (error) {
        throw parseNativeError(error);
      }
    },
    sendTerminal: async (sessionId, text) => {
      try {
        await invokeNative("terminal_send", { id: sessionId, text });
      } catch (error) {
        throw parseNativeError(error);
      }
    },
    startTerminal: async (record) => {
      await openBackgroundLive(record);
    },
    readScreen: (sessionId) => readLiveScreen(sessionId),
    coversHome: async (path) => {
      const found = await invokeNative("native_inspect_workspace", { workspace: path });
      const covers = (found as { coversHome?: unknown } | null)?.coversHome;
      return typeof covers === "boolean" ? covers : undefined;
    },
    confirmTerminal: async (sessionId, data, expect) => {
      try {
        const result = await invokeNative("terminal_keys", { id: sessionId, data, expect });
        return (result as { sent?: unknown } | null)?.sent === true;
      } catch {
        return false;
      }
    },
    resubmitTerminal: async (sessionId, expect) => {
      try {
        const result = await invokeNative("terminal_resubmit", { id: sessionId, expect });
        return Boolean((result as { sent?: unknown } | null)?.sent);
      } catch {
        return false;
      }
    },
    sendTerminalIfUnchanged: async (sessionId, text, expect) => {
      try {
        const result = await invokeNative("terminal_send", { id: sessionId, text, expect });
        return (result as { sent?: unknown } | null)?.sent === true;
      } catch (error) {
        throw parseNativeError(error);
      }
    },
    ready: async () => {
      await ensureLoaded();
      await ensureListening().catch((error: unknown) => console.error("terminal sessions: could not listen", error));
    },
    attachTerminal: async (record, size) => {
      await openBackgroundLive(record, size);
    },
    issueDelegationServer: (sessionId) => invokeNative("delegate_issue", { sessionId }),
    saveDelegationConfig: (sessionId, content) =>
      invokeNative("terminal_delegation_config", { sessionId, content }),
    saveReadWorkerSettings: (sessionId, readWorkspace) =>
      invokeNative("terminal_delegation_config", { sessionId, content: null, readWorkspace }),
    killTerminal: async (sessionId) => {
      await invokeNative("terminal_kill", { id: sessionId });
    },
    listTerminals: () => invokeNative("terminal_list"),
    startHooks: async () => parseHookPaths(await invokeNative("terminal_hooks_start")),
    listCodexHooks: async (binary, args, cwd) =>
      parseCodexHooks(await invokeNative("terminal_codex_hooks", { binary, args, cwd })),
    replyHook: async (channel, answer) => {
      await invokeNative("terminal_hook_reply", { channel, answer });
    },
    listenHooks:
      options.listenHooks ??
      ((handler) => tauriListen<unknown>(HOOK_EVENT_NAME, (event) => handler(event.payload))),
    readTranscript: async (location: TranscriptLocation, offset: number, limit: number) => {
      try {
        return parseTranscriptChunk(
          await invokeNative("terminal_transcript_read", { request: { ...location, offset, limit } }),
        );
      } catch (error) {
        throw parseNativeError(error);
      }
    },
    syncTranscript: async (sessionId: string, location: TranscriptLocation, sinceRevision?: string) => {
      try {
        const raw = await invokeNative("native_terminal_transcript_sync", {
          request: {
            sessionId,
            ...location,
            ...(sinceRevision !== undefined ? { sinceRevision } : {}),
          },
        });
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
        const record = raw as Record<string, unknown>;
        if (typeof record.changed !== "boolean") return undefined;
        return {
          changed: record.changed,
          ...(record.missing === true ? { missing: true } : {}),
          ...(typeof record.revision === "string" ? { revision: record.revision } : {}),
          ...(record.delta === true ? { delta: true } : {}),
          ...(Array.isArray(record.items) ? { items: record.items as TranscriptItem[] } : {}),
          ...(Array.isArray(record.upserts) ? { upserts: record.upserts as TranscriptItem[] } : {}),
          ...(Array.isArray(record.removedIds)
            ? { removedIds: record.removedIds.filter((id): id is string => typeof id === "string") }
            : {}),
          ...(typeof record.cwd === "string" && record.cwd ? { cwd: record.cwd } : {}),
        };
      } catch {
        return undefined;
      }
    },
    forgetTranscript: (sessionId: string) => {
      void invokeNative("native_terminal_transcript_forget", { sessionId }).catch(() => undefined);
    },
    createSession: (input) => createSessionRecord(input),
    renameSession: (sessionId, title) => renameSession(sessionId, title),
    deleteSession: (sessionId) => deleteSession(sessionId),
    confirmSessionRemoval: (sessionId) => confirmSessionRemoval(sessionId),
    previewFile: (workspace, filePath) => nativeCall(() => nativePreviewFile(workspace, filePath)),
    listWorkspaceFiles: (workspace) => nativeCall(() => nativeWorkspaceFiles(workspace)),
    locateOmpSession: async (request) => {
      try {
        return parseOmpLocate(
          await invokeNative("terminal_omp_locate", {
            workspace: request.workspace,
            sinceMs: request.sinceMs,
            pid: request.pid ?? null,
            knownPath: request.knownPath ?? null,
            exclude: request.exclude,
          }),
        );
      } catch (error) {
        throw parseNativeError(error);
      }
    },
    recoverClaudeSession: async (pid, workspace) => {
      try {
        return parseClaudeSession(await invokeNative("terminal_claude_session", { pid, workspace }));
      } catch (error) {
        throw parseNativeError(error);
      }
    },
    git: options.git ?? nativeTerminalGit,
    confirm,
    ...(commandRules ? { commandRules } : {}),
    ...(options.readiness ? { readiness: options.readiness } : {}),
    ...(options.transcripts ? { transcripts: options.transcripts } : {}),
    now: () => now().getTime(),
    ...(options.newRef ? { newRef: options.newRef } : {}),
  });

  const worktrees: TerminalWorktreeRemoval =
    options.worktrees ?? new SessionWorktreeRemoval({ listSessions: () => listSessions(), confirm });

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
    live.replay.push(data);
  }

  function replayText(live: LiveTerminal): string | undefined {
    const text = live.replay.read();
    return text ? text : undefined;
  }

  function takeReplay(live: LiveTerminal): { replay?: string } {
    live.pendingOutput = [];
    const replay = replayText(live);
    return replay !== undefined ? { replay } : {};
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
      if (live.views.size > 0) live.pendingOutput.push(data);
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
    agents.observeTerminalEvent(value);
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

  function forgetLive(live: LiveTerminal, reason: unknown = new Error("Terminal start was cancelled")): void {
    if (live.starting) live.started.reject(reason);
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

  function launchPayload(plan: TerminalLaunchPlan | undefined): Record<string, unknown> {
    const language = locale();
    return {
      ...(plan && plan.argv.length > 0 ? { argv: plan.argv } : {}),
      ...(plan && Object.keys(plan.env).length > 0 ? { env: plan.env } : {}),
      ...(typeof language === "string" && language ? { locale: language.slice(0, 64) } : {}),
    };
  }

  function newLive(
    id: string,
    key: string,
    token: number,
    cwd: string,
  ): LiveTerminal {
    const started = Promise.withResolvers<void>();
    started.promise.catch(() => undefined);
    return {
      id,
      key,
      token,
      cwd,
      views: new Set([token]),
      replay: new ReplayBuffer(REPLAY_LIMIT),
      lastSeq: 0,
      cols: 80,
      rows: 24,
      starting: true,
      started,
      startEvents: [],
      pendingOutput: [],
      scanner: new AttentionScanner(),
    };
  }

  function finalizeLive(live: LiveTerminal, response: Record<string, unknown>): void {
    if (typeof response.cwd === "string" && response.cwd) live.cwd = response.cwd;
    if (typeof response.generation === "number" && Number.isFinite(response.generation))
      live.generation = response.generation;
    const replay = typeof response.replay === "string" ? response.replay : "";
    live.replay = new ReplayBuffer(REPLAY_LIMIT);
    if (replay) live.replay.push(replay);
    live.lastSeq =
      typeof response.replaySeq === "number" && Number.isFinite(response.replaySeq)
        ? response.replaySeq
        : new TextEncoder().encode(replay).length;
    if (replay.length > 0) live.lastOutputAt = Date.now();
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
    live.started.resolve();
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
    if (live.starting) await live.started.promise;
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
        ...takeReplay(live),
        ...(live.exitCode !== undefined ? { exitCode: live.exitCode } : {}),
        backend: "hc",
        remote: true,
      };
    }
    void invokeNative("terminal_pause", { id: live.id, paused: false }).catch(() => undefined);
    if (cols !== undefined && rows !== undefined) {
      live.cols = cols;
      live.rows = rows;
      void invokeNative("terminal_resize", { id: live.id, cols, rows }).catch(() => undefined);
    }
    return {
      id: live.id,
      cwd: live.cwd,
      ...takeReplay(live),
      ...(live.exitCode !== undefined ? { exitCode: live.exitCode } : {}),
      backend: "pty",
    };
  }

  async function resolveRemoteConnection(
    record: TerminalSessionRecord,
  ): Promise<RemoteTerminalConnection> {
    const known = remoteContexts.get(record.id);
    if (!options.connectRemoteMachine) {
      if (known && (!record.machineId || known.machineId === record.machineId)) return known;
      throw new Error("Remote machine connection is not available");
    }
    if (!record.machineId) {
      if (known) return known;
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
        ? listed.terminals.find((item) => item.address === address && !remoteTerminalFinished(item))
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
        ...takeReplay(live),
        backend: "hc",
        remote: true,
      };
    } catch (error) {
      if (remoteHandles.get(stored.id) && !liveById.get(stored.id)?.exitCode) {
        closeRemoteHandle(stored.id, false);
      }
      const reason = parseNativeError(error);
      forgetLive(live, reason);
      throw reason;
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
    ensureDragDrop();
    const id = stored ? stored.id : newId();
    const cwd = stored ? stored.workspace : (request.cwd ?? "");
    if (stored) await agents.start();
    const plan = stored ? await agents.prepareLaunch(stored) : undefined;
    const live = newLive(id, key, token, cwd);
    if (cols !== undefined) live.cols = cols;
    if (rows !== undefined) live.rows = rows;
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
        ...launchPayload(plan),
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
      if (stored) agents.observeStart(id, response, plan);
      finalizeLive(live, response);
      return {
        id: live.id,
        cwd: live.cwd,
        ...takeReplay(live),
        ...(live.exitCode !== undefined ? { exitCode: live.exitCode } : {}),
        backend: "pty",
      };
    } catch (error) {
      const reason = error instanceof Error ? error : parseNativeError(error);
      if (liveById.get(id) === live) forgetLive(live, reason);
      throw reason;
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
    const live = liveById.get(id);
    if (live) {
      live.cols = nextCols;
      live.rows = nextRows;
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
    void agents.start();
    return [...records]
      .sort(
        (left, right) =>
          (timestampMs(right.createdAt) ?? 0) - (timestampMs(left.createdAt) ?? 0),
      )
      .map((record) => agents.row(record));
  }

  async function createRemoteSessionRecord(
    input: TerminalSessionCreateRequest,
    title: string,
    machineId: string,
  ): Promise<AgentSession> {
    if (!MACHINE_ID.test(machineId)) throw new Error("Remote machine ID is invalid");
    if ((input.agentKind ?? "shell") !== "shell")
      throw new Error("원격 컴퓨터에는 셸 터미널 세션만 만들 수 있습니다.");
    if (input.isolation === "worktree" || input.worktree !== undefined)
      throw new Error("원격 컴퓨터의 터미널 세션은 worktree로 격리할 수 없습니다.");
    if (!options.connectRemoteMachine) throw new Error("Remote machine connection is not available");
    const requested = typeof input.workspace === "string" ? input.workspace.trim() : "";
    if (
      requested.length > 4096 ||
      [...requested].some((character) => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127)
    )
      throw new Error("Session workspace is invalid");
    const connection = await options.connectRemoteMachine(machineId);
    const machineName =
      (typeof input.machineName === "string" && input.machineName.trim().slice(0, 128)) ||
      connection.machineName.trim().slice(0, 128) ||
      undefined;
    const record: TerminalSessionRecord = {
      id: `${TERMINAL_SESSION_PREFIX}${newId()}`,
      title,
      workspace: requested || "~",
      createdAt: now().toISOString(),
      agentKind: "shell",
      machineId,
      ...(machineName ? { machineName } : {}),
    };
    remoteContexts.set(record.id, connection);
    await enqueue(async () => {
      await ensureLoaded();
      await persist([record, ...records]);
    });
    return agents.created(record);
  }

  async function createSessionRecord(input: TerminalSessionCreateRequest): Promise<AgentSession> {
    if (!input || typeof input !== "object") throw new Error("Terminal session input is required");
    const agentKind = input.agentKind === undefined ? "shell" : input.agentKind;
    if (!isAgentKindId(agentKind) || agentKind === "gjc")
      throw new Error("Terminal agent is invalid");
    const title = sessionTitle(
      typeof input.title === "string" && input.title.trim() ? input.title : agentKind,
    );
    const launch = launchOptions(agentKind, typeof input.launch === "string" ? undefined : input.launch);
    const delegation = parseSessionDelegation(input.delegation);
    if (input.delegation !== undefined && (!delegation || !canConduct(agentKind)))
      throw new Error("Delegated terminal session is invalid");
    if (input.isolation !== undefined && input.isolation !== "workspace" && input.isolation !== "worktree")
      throw new Error("Session isolation must be workspace or worktree");
    if (input.worktreeBranch !== undefined && input.isolation !== "worktree")
      throw new Error("Session worktree branch requires worktree isolation");
    const branch = input.worktreeBranch === undefined ? undefined : checkedWorktreeBranch(input.worktreeBranch);
    const given = input.worktree === undefined ? undefined : parseManagedWorktree(input.worktree);
    if (input.worktree !== undefined && !given) throw new Error("Session worktree is invalid");
    if (given && input.isolation === "worktree")
      throw new Error("A session given its worktree cannot make another one");
    const machineId = typeof input.machineId === "string" ? input.machineId.trim() : "";
    if (machineId) return createRemoteSessionRecord({ ...input, agentKind }, title, machineId);
    const workspace = checkedAbsoluteWorkspace(input.workspace);
    if (given) {
      checkedWorktreeBranch(given.branch);
      checkedAbsoluteWorkspace(given.sourceWorkspace);
      if (checkedAbsoluteWorkspace(given.path) !== workspace)
        throw new Error("Session worktree must be the session workspace");
    }
    if (agentKind !== "shell") {
      const agent = await findAgent(agentKind);
      if (!agent.installed) throw new Error(`${agent.name}: ${agent.reason ?? "not installed"}`);
    }
    const made =
      input.isolation === "worktree"
        ? await createWorktree({ workspace, ...(branch ? { branch } : {}), suffix: worktreeSuffix() })
        : undefined;
    const record: TerminalAgentRecord = {
      id: `${TERMINAL_SESSION_PREFIX}${newId()}`,
      title,
      workspace: made?.worktree.path ?? workspace,
      createdAt: now().toISOString(),
      agentKind,
      ...(launch ? { launch } : {}),
      ...(agentKind === "claude" ? { agentSessionRef: (options.newRef ?? (() => crypto.randomUUID()))() } : {}),
      ...(made ? { worktree: made.worktree } : given ? { worktree: given } : {}),
      ...(delegation ? { delegation } : {}),
      ...(!delegation && input.orchestrator && canConduct(agentKind) ? { orchestrator: true } : {}),
    };
    try {
      await enqueue(async () => {
        await ensureLoaded();
        await persist([record, ...records]);
      });
    } catch (error) {
      if (made) await discardWorktree(made).catch(() => undefined);
      throw error;
    }
    return agents.created(record);
  }

  async function getTranscript(sessionId: string): Promise<TranscriptItem[]> {
    if (typeof sessionId !== "string" || !isTerminalSessionId(sessionId))
      throw new Error("Terminal session ID is invalid");
    await ensureLoaded();
    const record = records.find((candidate) => candidate.id === sessionId);
    if (!record) throw new Error("Terminal session not found");
    const kind = record.agentKind ?? "shell";
    if (record.machineId || (kind !== "claude" && kind !== "omp" && kind !== "codex"))
      throw new Error(`${agentCatalogEntry(kind).name} 터미널 세션은 대화 기록을 읽을 수 없습니다.`);
    if (kind === "omp" || kind === "codex") return agents.getTranscript(sessionId);
    const location = await agents.transcriptLocation(sessionId);
    if (!location) return [];
    let located: unknown;
    try {
      located = await invokeNative("terminal_transcript_read", { request: { ...location, offset: 0, limit: 0 } });
    } catch (error) {
      throw parseNativeError(error);
    }
    const found = located && typeof located === "object" ? (located as Record<string, unknown>) : {};
    if (found.missing === true) return [];
    if (typeof found.path !== "string" || !found.path.startsWith("/"))
      throw new Error("Claude transcript could not be located");
    return readClaudeTranscript(found.path, sessionId);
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
    agents.renamed(sessionId);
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
    if (!(await confirmed(confirm, "터미널 세션을 삭제할까요?", detail))) return false;
    if (record?.worktree?.managed)
      await worktrees
        .remember(sessionId)
        .catch((error: unknown) => console.error("terminal sessions: could not ask about the worktree", error));
    return true;
  }

  async function deleteSession(sessionId: string): Promise<SessionRemovalResult | void> {
    if (typeof sessionId !== "string" || !isTerminalSessionId(sessionId))
      throw new Error("Terminal session ID is invalid");
    await ensureLoaded();
    const record = records.find((entry) => entry.id === sessionId);
    const decision = record?.worktree?.managed ? await worktrees.decide(sessionId) : undefined;
    const handle = remoteHandles.get(sessionId);
    const remoteAddress = handle?.address ?? record?.terminalAddress;
    closeRemoteHandle(sessionId, false);
    agents.noteKilling([sessionId]);
    if (record?.machineId && remoteAddress) {
      try {
        const connection = await resolveRemoteConnection(record);
        await connection.hc.call("terminal.kill", { terminal: remoteAddress });
      } catch (error) {
        void error;
      }
    } else if (!record?.machineId) {
      try {
        await invokeNative("terminal_kill", { id: sessionId });
      } catch (error) {
        throw parseNativeError(error);
      }
    }
    const live = liveByKey.get(sessionId);
    if (live) forgetLive(live);
    remoteContexts.delete(sessionId);
    if (record && (orchestratorOf(record) || delegationOf(record)?.access === "read"))
      void invokeNative("terminal_delegation_config", { sessionId, content: null }).catch(() => undefined);
    await enqueue(async () => {
      await ensureLoaded();
      const next = records.filter((record) => record.id !== sessionId);
      if (next.length === records.length) return;
      await persist(next);
    });
    agents.deleted(sessionId);
    if (decision) return { worktree: await worktrees.run(decision) };
  }

  async function killBackground(): Promise<number> {
    if (
      !(await confirmed(
        confirm,
        "백그라운드 터미널을 모두 종료할까요?",
        "백그라운드에서 실행 중인 셸과 프로그램이 모두 종료됩니다.",
      ))
    )
      throw new Error("Operation cancelled");
    await ensureLoaded().catch(() => undefined);
    agents.noteKilling(records.filter((record) => !record.machineId).map((record) => record.id));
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

  async function openBackgroundLive(
    record: TerminalSessionRecord,
    size: { cols?: number; rows?: number } = {},
  ): Promise<LiveTerminal> {
    const existing = liveByKey.get(record.id);
    if (existing) return existing;
    await agents.start();
    const plan = await agents.prepareLaunch(record);
    const live = newLive(record.id, record.id, 0, record.workspace);
    live.views.clear();
    live.cols = size.cols ?? BACKGROUND_COLS;
    live.rows = size.rows ?? BACKGROUND_ROWS;
    liveById.set(record.id, live);
    liveByKey.set(record.id, live);
    try {
      await ensureListening();
      const raw = await invokeNative("terminal_start", {
        request: {
          id: record.id,
          cwd: record.workspace,
          cols: live.cols,
          rows: live.rows,
          persistent: true,
          ...launchPayload(plan),
        },
      });
      if (!raw || typeof raw !== "object")
        throw new Error("terminal_start returned an invalid response");
      agents.observeStart(record.id, raw as Record<string, unknown>, plan);
      finalizeLive(live, raw as Record<string, unknown>);
      return live;
    } catch (error) {
      const reason = error instanceof Error ? error : parseNativeError(error);
      if (liveById.get(record.id) === live) forgetLive(live, reason);
      throw reason;
    }
  }

  async function readLiveScreen(sessionId: string): Promise<TerminalScreen | undefined> {
    const live = liveById.get(sessionId);
    if (!live || live.starting || live.exitCode !== undefined || live.generation === undefined || remoteHandles.has(sessionId))
      return undefined;
    const { generation, lastSeq: outputSeq, cols, rows } = live;
    const output = live.replay.read();
    try {
      return { lines: await renderScreenLines(output, cols, rows), generation, outputSeq };
    } catch {
      return undefined;
    }
  }

  async function waitUntilReady(live: LiveTerminal, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (live.exitCode !== undefined) return false;
      if (live.lastOutputAt !== undefined && Date.now() - live.lastOutputAt >= 400) return true;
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
    await agents.start();
    if (
      record.agentKind === "codex" ||
      (agents.hooksListening() && agentCatalogEntry(record.agentKind ?? "shell").capabilities.send)
    ) {
      try {
        return await agents.sendWhenReady(sessionId, text);
      } catch (error) {
        return { kind: "not_executed", detail: errorMessage(error) };
      }
    }
    let live: LiveTerminal;
    try {
      live = await openBackgroundLive(record);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { kind: "not_executed", detail };
    }
    return typeFirstMessage(live, record.agentKind ?? "shell", text.replaceAll("\x1b", ""));
  }

  async function typeFirstMessage(live: LiveTerminal, agentKind: AgentKindId, text: string): Promise<MessageDelivery> {
    const deadline = Date.now() + (options.readiness?.timeoutMs ?? FIRST_MESSAGE_READY_MS);
    let detail = "터미널이 준비되지 않았습니다.";
    for (;;) {
      const ready = await waitUntilReady(live, deadline - Date.now());
      if (live.exitCode !== undefined) return { kind: "not_executed", detail: `터미널이 종료되었습니다 (${live.exitCode}).` };
      if (!ready) return { kind: "not_executed", detail };
      const input = (await agents.terminalRow(live.id).catch(() => undefined))?.input;
      const screen = await readLiveScreen(live.id);
      const blocker = typingBlocker(agentKind, screen?.lines);
      if (blocker && blocker !== "unreadable") return { kind: "not_executed", detail: TYPING_BLOCKED_DETAIL[blocker] };
      if (screen && !blocker && screen.outputSeq === live.lastSeq && screen.generation === live.generation) {
        const expect = input ? { expect: { generation: screen.generation, seq: input.seq, output: screen.outputSeq } } : {};
        try {
          const result = await invokeNative("terminal_send", { id: live.id, text, ...expect });
          if ((result as { sent?: unknown } | null)?.sent !== false) return "prompt";
        } catch (error) {
          return { kind: "not_executed", detail: error instanceof Error ? error.message : String(error), uncertain: true };
        }
      }
      detail = blocker ? TYPING_BLOCKED_DETAIL[blocker] : TYPING_CHANGED_DETAIL;
      if (Date.now() >= deadline) return { kind: "not_executed", detail };
      await new Promise((resolve) => setTimeout(resolve, FIRST_MESSAGE_RETRY_MS));
    }
  }

  const droppedFiles = new WeakMap<File, string>();
  let dragDropListening: Promise<void> | undefined;

  function handleDragDrop(event: TerminalDragDrop): void {
    if (event.type !== "drop" || event.paths.length === 0) return;
    let target: Element | null = null;
    try {
      target = (options.dropTarget ?? ((x: number, y: number) => document.elementFromPoint(x, y)))(event.x, event.y);
    } catch {
      target = null;
    }
    const host = target?.closest?.(TERMINAL_HOST_SELECTOR);
    if (!host) return;
    const files = event.paths.map((path) => {
      const file = new File([], baseName(path) || path);
      droppedFiles.set(file, path);
      return file;
    });
    const drop = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(drop, "dataTransfer", {
      value: { types: ["Files"], files, dropEffect: "copy", effectAllowed: "copy" },
    });
    host.dispatchEvent(drop);
  }

  function ensureDragDrop(): void {
    if (dragDropListening) return;
    try {
      dragDropListening = (options.listenDragDrop ?? defaultListenDragDrop)(handleDragDrop).then(
        () => undefined,
        (error: unknown) => {
          console.error("terminal: could not follow dropped files", error);
        },
      );
    } catch (error) {
      dragDropListening = Promise.resolve();
      console.error("terminal: could not follow dropped files", error);
    }
  }

  return {
    agents,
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
    findAgent,
    pathForFile(file: File): string {
      const dropped = droppedFiles.get(file);
      if (dropped !== undefined) return dropped;
      const path = (file as File & { path?: string }).path;
      return typeof path === "string" ? path : "";
    },
    savePastedImage(mimeType: string, data: ArrayBuffer): Promise<string> {
      return nativeSavePastedImage(mimeType, data, options.invokeNative as typeof tauriInvoke | undefined);
    },
    getTranscript,
    onOutput,
    onExit,
    onAttention,
    sendFirstMessage,
    openRemoteTerminal,
  };
}
