import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  isAgentKindId,
  projectPathOf,
  type AgentConfigOption,
  type AgentEvent,
  type TranscriptPage,
  type AgentKindId,
  type AgentSession,
  type CliQuestionAnswer,
  type CreateSessionInput,
  type DelegationBoard,
  type FileAttachment,
  type ImageAttachment,
  type MessageInput,
  type QuestionSubmission,
  type ToolDecision,
  type TranscriptChange,
  type TranscriptItem,
  type TranscriptPageRequest,
  type TrustAnswer,
  type TrustDecision,
  type WorkspaceFileIndex,
} from "../../shared/agent-contract";
import { normalizeRulePrefix } from "../../shared/command-rules";
import type { ModelUsageReport } from "../../shared/model-usage";
import {
  REMOTE_SEARCH_LIMITS,
  REMOTE_SEARCH_QUERY_LIMIT,
  REMOTE_SESSION_TITLE_LIMIT,
  remoteConfigKind,
  remoteConfigOptions,
  type RemoteSearchScope,
  type RemoteSessionRoot,
} from "../../shared/remote-mobile";
import {
  remoteDelegationSignature,
  remoteDelegationSnapshot,
  type RemoteDelegationSnapshot,
} from "../../shared/remote-delegation";
import {
  isRemotePermission,
  parseRemotePort,
  permissionAllows,
  toRemoteEvent,
  toRemoteSession,
  type RemoteAccessState,
  type RemoteDesktopBridge,
  type RemoteOperationName,
  type RemotePermission,
} from "../../shared/remote-protocol";
import { transcriptDelivery } from "../../shared/transcript-item-equal";
import { transcriptSyncWindow } from "../../shared/transcript-page";
import { projectTranscriptItemForDelivery } from "../../shared/transcript-body-preview";
import { remotePushKind } from "../../shared/remote-push";
import { agentCatalogEntry, sessionRuntimeFor } from "../../shared/agent-catalog";
import type { RemoteStartableAgent } from "../../shared/remote-agents";
import { TERMINAL_SESSION_PREFIX, type AgentAvailability } from "../../shared/terminal-ipc";
import { nativeStoreRead, nativeStoreWrite, parseNativeError } from "./native-bridge";
import { NativeRemotePush } from "./native-remote-push";
import {
  createNativeRemoteTerminals,
  subscribeRemoteTerminalsChanged,
  type NativeRemoteTerminalsOptions,
} from "./native-remote-terminals";
import { bytesToBase64 } from "./tauri-mesh-native";

const TRUST_PROMPT_ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/u;
const TRUST_ANSWER_FAILED = "Mac에서 답하지 못했습니다. Mac에서 확인해 주세요.";

const OPERATION_NAMES = new Set<string>([
  "state",
  "history-sessions",
  "transcript",
  "transcript-page",
  "transcript-changes",
  "transcript-revision",
  "context",
  "queued",
  "goal",
  "subagents",
  "git-status",
  "diff",
  "artifact",
  "usage",
  "send-message",
  "steer",
  "queue-follow-up",
  "flush-follow-ups",
  "suggest-next-input",
  "cancel-run",
  "resolve-tool-call",
  "pending-questions",
  "answer-question",
  "mark-read",
  "session-roots",
  "create-session",
  "rename-session",
  "session-config",
  "set-session-config",
  "workspace-files",
  "session-files",
  "session-file",
  "search",
  "delegations",
  "set-auto-wake",
  "answer-trust",
  "agents",
]);

const INTERNAL_OPERATION_NAMES = new Set<string>([
  "push-public-key",
  "push-subscribe",
  "push-unsubscribe",
  "terminal-attach",
  "terminal-write",
  "terminal-read",
  "terminal-pause",
  "terminal-resume",
  "terminal-detach",
]);

type InternalOperationName =
  | "push-public-key"
  | "push-subscribe"
  | "push-unsubscribe"
  | "terminal-attach"
  | "terminal-write"
  | "terminal-read"
  | "terminal-pause"
  | "terminal-resume"
  | "terminal-detach";

const PUSH_STORE_FILE = "remote-push.json";
const ABANDONED_OPERATION_MESSAGE = "The host reloaded before it could answer";

const RUNTIME_AGENTS: Readonly<Record<string, readonly AgentKindId[]>> = {
  gjc: ["gjc"],
  "omp-rpc": ["omp"],
  "antigravity-acp": ["antigravity"],
  herdr: ["claude", "omp", "codex", "antigravity"],
};

const MODEL_PRESET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u;
const UNSAFE_TITLE_CHARACTERS =
  /[\p{Cc}\u2028\u2029\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]+/gu;
const REMOTE_ACTIVE_SESSION_LIMIT = 16;
const REMOTE_SESSION_CREATIONS_PER_MINUTE = 5;
const creationBookings = new Map<string, number[]>();

function admitCreation(deviceId: string): boolean {
  const now = Date.now();
  const recent = (creationBookings.get(deviceId) ?? []).filter((time) => now - time < 60_000);
  if (recent.length >= REMOTE_SESSION_CREATIONS_PER_MINUTE) {
    creationBookings.set(deviceId, recent);
    return false;
  }
  recent.push(now);
  creationBookings.set(deviceId, recent);
  return true;
}
const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/u;
const MACHINE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const BLOCKED_DIRECTORIES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
]);
const BLOCKED_FILES = new Set([
  ".npmrc",
  ".netrc",
  ".pgpass",
  ".pypirc",
  ".git-credentials",
  ".htpasswd",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".dev.vars",
  ".yarnrc.yml",
  "credentials.json",
]);
const BLOCKED_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".p8",
  ".pfx",
  ".keystore",
  ".jks",
  ".ppk",
  ".tfvars",
]);

export interface RemoteSearchSource {
  searchTranscripts(query: string, limit?: number): Promise<unknown[]>;
  searchSessions(query: string, limit?: number): Promise<unknown[]>;
}

export interface TauriRemoteBridgeOptions {
  host: object;
  workspace?: string | (() => Promise<string> | string);
  version: string;
  readModelUsage?: () => Promise<ModelUsageReport>;
  search?: () => RemoteSearchSource;
  terminals?: Pick<NativeRemoteTerminalsOptions, "listSessions" | "connect">;
  push?: NativeRemotePush;
  listAgents?: () => Promise<readonly AgentAvailability[]>;
  startAgentTerminal?: (sessionId: string) => Promise<void>;
  answerTrust?: (sessionId: string, promptId: string, decision: TrustDecision) => Promise<TrustAnswer>;
  invokeNative?: <T>(command: string, args?: Record<string, unknown>) => Promise<T>;
  listenNative?: <T>(
    event: string,
    handler: (event: { payload: T }) => void,
  ) => Promise<UnlistenFn>;
}

export interface TauriRemoteDesktopBridge extends RemoteDesktopBridge {
  dispose(): void;
}

interface RemoteOperationRequest {
  requestId: string;
  operation: RemoteOperationName | InternalOperationName;
  params: Record<string, unknown>;
  body: unknown;
  access: { id: string; name: string; permission: RemotePermission; identity: boolean };
  server: { version: string; workspace: string; protocol: number };
}

interface OperationContext {
  rememberTranscript(accessId: string, items: readonly TranscriptItem[]): void;
  transcriptBaseline(accessId: string): readonly TranscriptItem[] | undefined;
  callNative<T>(command: string, args?: Record<string, unknown>): Promise<T>;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function fail(message: string): never {
  throw new Error(message);
}

function requiredString(value: unknown, label: string): string {
  const hasControl =
    typeof value === "string" &&
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    });
  if (typeof value !== "string" || !value.trim() || value.length > 512 || hasControl) {
    fail(`${label} must be a bounded non-empty string`);
  }
  return value.trim();
}

function requiredId(value: unknown, label: string): string {
  const id = requiredString(value, label);
  if (id.length > 256 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(id)) {
    fail(`${label} is invalid`);
  }
  return id;
}

function parseRemoteState(value: unknown): RemoteAccessState {
  const root = record(value) ?? fail("Remote state was invalid");
  const tailscaleRaw = record(root.tailscale) ?? fail("Remote state was invalid");
  if (
    typeof root.enabled !== "boolean" ||
    typeof root.running !== "boolean" ||
    typeof tailscaleRaw.installed !== "boolean" ||
    typeof tailscaleRaw.connected !== "boolean" ||
    typeof tailscaleRaw.serveEnabled !== "boolean" ||
    !Array.isArray(root.devices)
  ) {
    fail("Remote state was invalid");
  }
  const port = parseRemotePort(root.port) ?? fail("Remote state was invalid");
  const devices = root.devices.map((entry) => {
    const device = record(entry) ?? fail("Remote state was invalid");
    if (
      typeof device.id !== "string" ||
      typeof device.name !== "string" ||
      typeof device.createdAt !== "string" ||
      !isRemotePermission(device.permission)
    ) {
      fail("Remote state was invalid");
    }
    return {
      id: device.id,
      name: device.name,
      permission: device.permission,
      createdAt: device.createdAt,
      ...(typeof device.lastSeenAt === "string" ? { lastSeenAt: device.lastSeenAt } : {}),
      ...(typeof device.clientAddress === "string"
        ? { clientAddress: device.clientAddress }
        : {}),
      ...(device.terminal === true ? { terminal: true } : {}),
    };
  });
  let pairing: RemoteAccessState["pairing"] = null;
  if (root.pairing !== null && root.pairing !== undefined) {
    const raw = record(root.pairing) ?? fail("Remote state was invalid");
    if (
      typeof raw.code !== "string" ||
      typeof raw.expiresAt !== "string" ||
      !isRemotePermission(raw.permission)
    ) {
      fail("Remote state was invalid");
    }
    pairing = { code: raw.code, permission: raw.permission, expiresAt: raw.expiresAt };
  }
  const terminalMachines = Array.isArray(root.terminalMachines)
    ? root.terminalMachines.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  const tailscale = {
    installed: tailscaleRaw.installed,
    connected: tailscaleRaw.connected,
    serveEnabled: tailscaleRaw.serveEnabled,
    ...(typeof tailscaleRaw.backendState === "string"
      ? { backendState: tailscaleRaw.backendState }
      : {}),
    ...(typeof tailscaleRaw.dnsName === "string" ? { dnsName: tailscaleRaw.dnsName } : {}),
    ...(typeof tailscaleRaw.ipv4 === "string" ? { ipv4: tailscaleRaw.ipv4 } : {}),
    ...(typeof tailscaleRaw.version === "string" ? { version: tailscaleRaw.version } : {}),
    ...(typeof tailscaleRaw.serveTarget === "string"
      ? { serveTarget: tailscaleRaw.serveTarget }
      : {}),
    ...(typeof tailscaleRaw.serveOrigin === "string"
      ? { serveOrigin: tailscaleRaw.serveOrigin }
      : {}),
    ...(typeof tailscaleRaw.detail === "string" ? { detail: tailscaleRaw.detail } : {}),
  };
  return {
    enabled: root.enabled,
    running: root.running,
    port,
    ...(typeof root.baseUrl === "string" ? { baseUrl: root.baseUrl } : {}),
    tailscale,
    devices,
    pairing,
    ...(terminalMachines ? { terminalMachines } : {}),
    ...(typeof root.error === "string" && root.error ? { error: root.error } : {}),
  };
}

function messageBody(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    fail("Message input is required");
  }
  const input = (body as { input?: unknown }).input;
  if (input === undefined) fail("Message input is required");
  return input;
}

function questionBody(body: unknown): { submission: unknown; idempotencyKey: unknown } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    fail("Question answer is required");
  }
  const input = body as { submission?: unknown; idempotencyKey?: unknown };
  if (input.submission === undefined) fail("Question answer is required");
  return { submission: input.submission, idempotencyKey: input.idempotencyKey };
}

function trustBody(body: unknown): { promptId: string; decision: TrustDecision } {
  const input = body && typeof body === "object" ? (body as { promptId?: unknown; decision?: unknown }) : {};
  const { promptId, decision } = input;
  if (typeof promptId !== "string" || !TRUST_PROMPT_ID_PATTERN.test(promptId) || (decision !== "trust" && decision !== "cancel")) {
    fail("Trust answer is invalid");
  }
  return { promptId, decision };
}

function decisionBody(body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    fail("Tool decision is required");
  }
  const decision = (body as { decision?: unknown }).decision;
  if (decision === undefined) fail("Tool decision is required");
  return decision;
}

function imageAttachment(value: unknown): ImageAttachment {
  if (!value || typeof value !== "object") fail("Image attachment must be an object");
  const candidate = value as Partial<ImageAttachment>;
  if (typeof candidate.id !== "string" || !candidate.id) fail("Image ID is required");
  const name = typeof candidate.name === "string" ? candidate.name : "";
  if (
    !name ||
    name.length > 255 ||
    /[\\/\p{Cc}\p{Cf}]/u.test(name)
  ) {
    fail("Attachment name is invalid");
  }
  if (
    candidate.token !== undefined &&
    (typeof candidate.token !== "string" || !/^[A-Za-z0-9_-]{43}$/u.test(candidate.token))
  ) {
    fail("Invalid attachment token");
  }
  if (
    typeof candidate.mimeType !== "string" ||
    !["image/png", "image/jpeg", "image/webp", "image/gif"].includes(candidate.mimeType)
  ) {
    fail("Unsupported image type");
  }
  if (Object.prototype.hasOwnProperty.call(candidate, "path")) {
    fail("Attachment path is not allowed");
  }
  if (
    candidate.data !== undefined &&
    (typeof candidate.data !== "string" || candidate.data.length > 14_000_000)
  ) {
    fail("Image data is missing or exceeds the 10 MB limit");
  }
  if (candidate.token === undefined && (!candidate.data || candidate.data.length === 0)) {
    fail("Image data is required");
  }
  return {
    id: candidate.id,
    name,
    mimeType: candidate.mimeType,
    ...(candidate.token !== undefined ? { token: candidate.token } : {}),
    data: candidate.data ?? "",
  };
}

function messageInput(value: unknown): MessageInput {
  if (!value || typeof value !== "object") fail("Message input is required");
  const candidate = value as { text?: unknown; images?: unknown; files?: unknown };
  if (typeof candidate.text !== "string") fail("Message text must be a string");
  if (!Array.isArray(candidate.images) || candidate.images.length > 6) {
    fail("Attach at most 6 images per message");
  }
  const images = candidate.images.map(imageAttachment);
  if (candidate.files !== undefined && !Array.isArray(candidate.files)) {
    fail("Files must be an array");
  }
  if (Array.isArray(candidate.files) && candidate.files.length > 5) {
    fail("Attach at most 5 files per message");
  }
  const files = ((candidate.files as unknown[] | undefined) ?? []).map((entry): FileAttachment => {
    if (!entry || typeof entry !== "object") fail("File attachment must be an object");
    const file = entry as Partial<FileAttachment>;
    if (
      typeof file.id !== "string" ||
      !file.id ||
      typeof file.mimeType !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,127}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,127}$/.test(
        file.mimeType,
      ) ||
      Object.prototype.hasOwnProperty.call(file, "path") ||
      typeof file.token !== "string" ||
      !/^[A-Za-z0-9_-]{43}$/u.test(file.token) ||
      typeof file.size !== "number" ||
      !Number.isSafeInteger(file.size) ||
      file.size < 0
    ) {
      fail("Invalid file attachment");
    }
    if (typeof file.name !== "string" || !file.name || file.name.length > 255) {
      fail("Attachment name is invalid");
    }
    return {
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      size: file.size,
      token: file.token,
    };
  });
  const totalBytes =
    files.reduce((sum, file) => sum + file.size, 0) +
    images.reduce((sum, image) => sum + Math.ceil((image.data.length * 3) / 4), 0);
  if (files.some((file) => file.size > 25 * 1024 * 1024) || totalBytes > 50 * 1024 * 1024) {
    fail("Attachment size limit exceeded");
  }
  if (!candidate.text.trim() && images.length === 0 && files.length === 0) {
    fail("Message text or an attachment is required");
  }
  return { text: candidate.text, images, files };
}

function remoteMessageInput(value: unknown): MessageInput {
  const input = messageInput(value);
  if (input.files.length > 0) {
    fail("Remote devices cannot attach native files; send images inline instead");
  }
  if (input.images.some((image) => image.token)) {
    fail("Remote devices cannot reference prepared attachments");
  }
  return {
    text: input.text,
    images: input.images.map((image) => ({
      id: image.id,
      name: image.name,
      mimeType: image.mimeType,
      data: image.data,
    })),
    files: [],
  };
}

function optionalQuestionText(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > 8_000) fail(`${label} is invalid`);
  return value;
}

function questionSubmission(value: unknown): QuestionSubmission {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("Question answer is required");
  }
  const input = value as { selected?: unknown; custom?: unknown; clarify?: unknown; cli?: unknown };
  if (
    !Array.isArray(input.selected) ||
    input.selected.length > 32 ||
    input.selected.some((item) => typeof item !== "string" || item.length > 500)
  ) {
    fail("Question selection is invalid");
  }
  const custom = optionalQuestionText(input.custom, "Custom answer");
  const clarify = optionalQuestionText(input.clarify, "Clarification");
  if (input.cli !== undefined) {
    if (
      input.selected.length ||
      custom !== undefined ||
      clarify !== undefined ||
      !input.cli ||
      typeof input.cli !== "object" ||
      Array.isArray(input.cli)
    ) {
      fail("CLI question answer is invalid");
    }
    const cli = input.cli as Record<string, unknown>;
    if (
      Object.keys(cli).length !== 2 ||
      !Object.hasOwn(cli, "requestId") ||
      !Object.hasOwn(cli, "answer") ||
      typeof cli.requestId !== "string" ||
      !cli.requestId.trim() ||
      cli.requestId.length > 512 ||
      !cli.answer ||
      typeof cli.answer !== "object" ||
      Array.isArray(cli.answer)
    ) {
      fail("CLI question answer is invalid");
    }
    const answer = cli.answer as Record<string, unknown>;
    if (Object.keys(answer).length !== 2 || !Object.hasOwn(answer, "kind")) {
      fail("CLI question answer is invalid");
    }
    let parsed: CliQuestionAnswer;
    if (
      answer.kind === "value" &&
      Object.hasOwn(answer, "value") &&
      typeof answer.value === "string" &&
      answer.value.length <= 8_000
    ) {
      parsed = { kind: "value", value: answer.value };
    } else if (
      answer.kind === "control" &&
      Object.hasOwn(answer, "controlId") &&
      typeof answer.controlId === "string" &&
      answer.controlId.length > 0 &&
      answer.controlId.length <= 512
    ) {
      parsed = { kind: "control", controlId: answer.controlId };
    } else {
      fail("CLI question answer is invalid");
    }
    return { selected: [], cli: { requestId: cli.requestId, answer: parsed } };
  }
  return {
    selected: input.selected.map((item) => item.trim()).filter(Boolean),
    ...(custom !== undefined ? { custom } : {}),
    ...(clarify !== undefined ? { clarify } : {}),
  };
}

function questionIdempotencyKey(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/u.test(value)) {
    fail("Question idempotency key is invalid");
  }
  return value;
}

function toolDecision(value: unknown): ToolDecision {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail("Tool decision must be an object");
  }
  const input = value as { optionId?: unknown; comment?: unknown; rule?: unknown };
  if (
    typeof input.optionId !== "string" ||
    !input.optionId.trim() ||
    input.optionId.length > 256 ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/u.test(input.optionId)
  ) {
    fail("Tool decision optionId is invalid");
  }
  if (input.comment !== undefined && (typeof input.comment !== "string" || input.comment.length > 4096)) {
    fail("Tool decision comment is invalid");
  }
  const comment = typeof input.comment === "string" ? input.comment.trim() : "";
  let prefix: string | undefined;
  if (input.rule !== undefined) {
    const candidate =
      input.rule && typeof input.rule === "object"
        ? (input.rule as { prefix?: unknown }).prefix
        : undefined;
    prefix = typeof candidate === "string" ? normalizeRulePrefix(candidate) : undefined;
    if (!prefix) fail("Tool decision rule prefix is invalid");
  }
  return {
    optionId: input.optionId.trim(),
    ...(comment ? { comment } : {}),
    ...(prefix ? { rule: { prefix } } : {}),
  };
}

function remoteSessionTitle(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") fail("Session title must be text");
  const cleaned = value.replace(UNSAFE_TITLE_CHARACTERS, " ").replace(/\s+/gu, " ").trim();
  if (!cleaned) return undefined;
  return Array.from(cleaned).slice(0, REMOTE_SESSION_TITLE_LIMIT).join("").trimEnd();
}

function blockedName(name: string): boolean {
  const lower = name.toLowerCase();
  if (BLOCKED_DIRECTORIES.has(lower) || BLOCKED_FILES.has(lower)) return true;
  if (lower.startsWith(".env") || lower.endsWith(".tfvars.json")) return true;
  const dot = lower.lastIndexOf(".");
  const extension = dot > 0 ? lower.slice(dot) : "";
  return BLOCKED_EXTENSIONS.has(extension);
}

function blockedPath(relative: string): boolean {
  return relative.split("/").some((segment) => segment !== "" && blockedName(segment));
}

function remoteWorkspaceIndex(index: WorkspaceFileIndex): WorkspaceFileIndex {
  return {
    ...index,
    files: index.files.filter(
      (file) =>
        !file.startsWith("/") &&
        !/^[A-Za-z]:/u.test(file) &&
        !file.split("/").includes("..") &&
        !blockedPath(file),
    ),
  };
}

function isBroadRoot(value: string): boolean {
  const trimmed = value.replace(/\/+$/u, "") || "/";
  if (trimmed === "/") return true;
  if (/^\/(?:Users|home|Volumes|private|tmp|var|opt|usr)$/u.test(trimmed)) return true;
  if (
    /^\/(?:Users|home)\/[^/]+$/u.test(trimmed) ||
    /^\/(?:Users|home)\/[^/]+\/(?:Desktop|Documents|Downloads|Library|Movies|Music|Pictures)$/u.test(
      trimmed,
    )
  ) {
    return true;
  }
  return false;
}

async function callHost<T>(host: object, name: string, ...args: unknown[]): Promise<T> {
  const method = (host as Record<string, unknown>)[name];
  if (typeof method !== "function") {
    fail("This host does not support that operation for remote devices");
  }
  try {
    return (await method.apply(host, args)) as T;
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error));
  }
}

function hostHidden(host: object, sessionId: string): boolean {
  const method = (host as Record<string, unknown>).hiddenFromRemote;
  return typeof method === "function" ? Boolean(method.call(host, sessionId)) : false;
}

function delegationBoard(host: object): DelegationBoard | undefined {
  return (host as { delegations?: DelegationBoard }).delegations;
}

async function currentDelegations(host: object, board: DelegationBoard): Promise<RemoteDelegationSnapshot> {
  const sessions = await callHost<AgentSession[]>(host, "listSessions");
  return remoteDelegationSnapshot(board, sessions, (id) => hostHidden(host, id));
}

async function resolveRemoteSessionRoot(
  callNative: OperationContext["callNative"],
  workspace: string,
): Promise<string | undefined> {
  try {
    const resolved = await callNative<unknown>("native_remote_session_root", { workspace });
    if (typeof resolved === "string" && resolved.startsWith("/")) return resolved;
    if (resolved === undefined && workspace.startsWith("/")) return workspace;
  } catch {
    return undefined;
  }
  return undefined;
}

async function allowedRoots(
  host: object,
  callNative: OperationContext["callNative"],
): Promise<RemoteSessionRoot[]> {
  const sessions = await callHost<AgentSession[]>(host, "listSessions");
  const workspaces = new Set<string>();
  for (const session of sessions) {
    if (session.machineId || hostHidden(host, session.id)) continue;
    const workspace = projectPathOf(session);
    if (workspace && workspace.startsWith("/") && !workspace.includes("\0") && !isBroadRoot(workspace)) {
      workspaces.add(workspace);
    }
  }
  const resolved = new Set<string>();
  for (const workspace of workspaces) {
    const root = await resolveRemoteSessionRoot(callNative, workspace);
    if (!root || root.includes("\0") || isBroadRoot(root)) continue;
    resolved.add(root);
  }
  return [...resolved]
    .map((root) => ({ root, name: root.split("/").filter(Boolean).pop() ?? root }))
    .sort((left, right) => left.name.localeCompare(right.name) || left.root.localeCompare(right.root));
}

function remoteCreateSessionInput(
  body: unknown,
  roots: readonly RemoteSessionRoot[],
): CreateSessionInput {
  const outer = record(body) ?? fail("Session input is required");
  const input = record(outer.input) ?? fail("Session input is required");
  const runtime = input.runtime ?? "gjc";
  if (typeof runtime !== "string" || !Object.hasOwn(RUNTIME_AGENTS, runtime)) {
    fail("This kind of session cannot be started from a remote device");
  }
  const agents = RUNTIME_AGENTS[runtime]!;
  const requested = input.agentKind;
  if (requested !== undefined && !isAgentKindId(requested)) fail("Agent is invalid");
  const agentKind = requested ?? (runtime === "herdr" ? undefined : agents[0]);
  if (!agentKind || !agents.includes(agentKind)) {
    fail("This agent cannot be started from a remote device");
  }
  const workspace = input.workspace;
  if (typeof workspace !== "string" || !workspace.startsWith("/") || /[\0\r\n]/u.test(workspace)) {
    fail("Choose one of the project folders the host offers");
  }
  const root = roots.find((candidate) => candidate.root === workspace);
  if (!root) fail("Choose one of the project folders the host offers");
  const title = remoteSessionTitle(input.title);
  const modelPreset = input.modelPreset;
  if (
    modelPreset !== undefined &&
    (typeof modelPreset !== "string" || !MODEL_PRESET_PATTERN.test(modelPreset))
  ) {
    fail("Model profile is invalid");
  }
  const orchestrator = input.orchestrator;
  if (orchestrator !== undefined && typeof orchestrator !== "boolean") {
    fail("Orchestrator flag is invalid");
  }
  return {
    runtime: runtime as CreateSessionInput["runtime"],
    workspace: root.root,
    isolation: "workspace",
    ...(title ? { title } : {}),
    ...(agentKind !== "gjc" ? { agentKind } : {}),
    ...(runtime === "gjc" && typeof modelPreset === "string" ? { modelPreset } : {}),
    ...(orchestrator ? { orchestrator: true } : {}),
  };
}

function startableAgents(detected: readonly AgentAvailability[]): RemoteStartableAgent[] {
  return detected.flatMap((agent) => {
    if (!agent.installed || agent.id === "shell") return [];
    const entry = agentCatalogEntry(agent.id);
    const surface = entry.chatRuntime ? "chat" : entry.defaultSurface;
    const runtime = sessionRuntimeFor(agent.id, surface);
    if (!RUNTIME_AGENTS[runtime]?.includes(agent.id)) return [];
    return [
      {
        id: agent.id,
        name: entry.name,
        ...(agent.version ? { version: agent.version } : {}),
        installed: true,
        runtime,
        surface,
      },
    ];
  });
}

function remoteRenameTitle(body: unknown): string {
  const title = remoteSessionTitle((record(body) ?? fail("Session title is required")).title);
  if (!title) fail("Session title is required");
  return title;
}

function remoteConfigChange(
  body: unknown,
  options: readonly AgentConfigOption[] | undefined,
): { configId: string; value: string } {
  const change = record(body) ?? fail("Setting is required");
  const { configId, value } = change;
  if (typeof configId !== "string" || !configId || typeof value !== "string" || !value) {
    fail("Setting and value are required");
  }
  if (!options?.length) fail("The host has not offered settings for this session yet");
  const option = options.find((candidate) => candidate.id === configId);
  if (!option || remoteConfigKind(option) === undefined) {
    fail("Only the model and effort can be changed from a remote device");
  }
  if (!option.options?.some((choice) => choice.value === value)) {
    fail("The host did not offer that value");
  }
  return { configId, value };
}

function redactModelUsageForRemote(report: ModelUsageReport): ModelUsageReport {
  return {
    ...report,
    sources: report.sources.map((source) =>
      source.id === "claude" || source.rowKind === "account"
        ? { ...source, rows: source.rows.map((row, index) => ({ ...row, label: `#${index + 1}` })) }
        : source,
    ),
  };
}

export const REMOTE_USAGE_TTL_MS = 30_000;

export function cachedRemoteUsage(
  read: () => Promise<ModelUsageReport>,
  now: () => number = Date.now,
  ttlMs: number = REMOTE_USAGE_TTL_MS,
): () => Promise<ModelUsageReport> {
  let cached: { at: number; report: ModelUsageReport } | undefined;
  let running: Promise<ModelUsageReport> | undefined;
  return () => {
    if (cached && now() - cached.at < ttlMs) return Promise.resolve(cached.report);
    if (running) return running;
    const run: Promise<ModelUsageReport> = Promise.resolve()
      .then(read)
      .then((report) => {
        cached = { at: now(), report };
        return report;
      })
      .finally(() => {
        if (running === run) running = undefined;
      });
    running = run;
    return run;
  };
}

async function searchRemote(
  host: object,
  source: RemoteSearchSource,
  query: string,
  scope: RemoteSearchScope,
  limit: number,
): Promise<unknown[]> {
  const sessions = await callHost<AgentSession[]>(host, "listSessions");
  const visible = new Set(
    sessions.filter((session) => !hostHidden(host, session.id)).map((session) => session.id),
  );
  const shown = (sessionId: string): boolean =>
    visible.has(sessionId) && !hostHidden(host, sessionId);
  if (scope === "sessions") {
    const rows = await source.searchSessions(query, 50);
    return rows.filter((row) => shown(String(record(row)?.sessionId ?? ""))).slice(0, limit);
  }
  const rows = await source.searchTranscripts(query, 100);
  return rows.filter((row) => shown(String(record(row)?.sessionId ?? ""))).slice(0, limit);
}

async function runOperation(
  host: object,
  options: TauriRemoteBridgeOptions,
  request: RemoteOperationRequest & { operation: RemoteOperationName },
  context: OperationContext,
): Promise<unknown> {
  const { operation, params, body } = request;
  if (!permissionAllows(request.access.permission, operation)) {
    fail("This device is view-only");
  }
  const sessionId =
    params.sessionId === undefined ? undefined : requiredId(params.sessionId, "Session ID");
  if (sessionId !== undefined && hostHidden(host, sessionId)) {
    fail("This session is not available on remote devices");
  }
  switch (operation) {
    case "state": {
      const connection = await callHost<unknown>(host, "getConnection");
      const sessions = await callHost<AgentSession[]>(host, "listSessions");
      return {
        connection,
        sessions: sessions
          .filter((session) => !hostHidden(host, session.id))
          .map(toRemoteSession),
      };
    }
    case "history-sessions":
      return callHost(host, "listHistorySessions");
    case "transcript": {
      const items = (await callHost<TranscriptItem[]>(host, "getTranscript", sessionId)).map(
        projectTranscriptItemForDelivery,
      );
      context.rememberTranscript(request.access.id, items);
      return items;
    }
    case "transcript-page": {
      const pageRequest: TranscriptPageRequest | undefined =
        params.beforeId === undefined && params.aroundId === undefined
          ? undefined
          : {
              ...(typeof params.beforeId === "string" ? { beforeId: params.beforeId } : {}),
              ...(typeof params.aroundId === "string" ? { aroundId: params.aroundId } : {}),
            };
      const page = await callHost<TranscriptPage>(host, "getTranscriptPage", sessionId, pageRequest);
      return Array.isArray(page?.items) ? { ...page, items: page.items.map(projectTranscriptItemForDelivery) } : page;
    }
    case "transcript-changes": {
      const previous = context.transcriptBaseline(request.access.id);
      const items = await callHost<TranscriptItem[]>(host, "getTranscript", sessionId);
      const window = transcriptSyncWindow(items, previous).map(projectTranscriptItemForDelivery);
      const change: TranscriptChange = transcriptDelivery(previous, window);
      context.rememberTranscript(request.access.id, window);
      return change;
    }
    case "transcript-revision":
      return callHost(host, "getTranscriptRevision", sessionId);
    case "context":
      await callHost(host, "refreshSessionContext", sessionId);
      return { ok: true };
    case "queued":
      return callHost(host, "listQueuedMessages", sessionId);
    case "goal":
      return callHost(host, "getGoal", sessionId);
    case "subagents":
      return callHost(host, "listSubagents", sessionId);
    case "git-status":
      return callHost(host, "getGitStatus", sessionId);
    case "diff":
      return callHost(host, "getDiff", sessionId);
    case "artifact":
      return callHost(
        host,
        "readArtifact",
        sessionId,
        requiredId(params.artifactId, "Artifact ID"),
      );
    case "usage": {
      if (!options.readModelUsage) fail("Model usage is not available on this host");
      return redactModelUsageForRemote(await options.readModelUsage());
    }
    case "send-message":
      return callHost(host, "sendMessage", sessionId, remoteMessageInput(messageBody(body)));
    case "steer":
      return callHost(host, "steerSession", sessionId, remoteMessageInput(messageBody(body)));
    case "queue-follow-up":
      return callHost(host, "queueFollowUp", sessionId, remoteMessageInput(messageBody(body)));
    case "flush-follow-ups":
      return callHost(host, "flushQueuedNow", sessionId);
    case "suggest-next-input":
      return callHost(host, "suggestNextInput", sessionId);
    case "cancel-run":
      return callHost(host, "cancelRun", sessionId);
    case "resolve-tool-call": {
      const toolId = requiredId(params.toolId, "Tool call ID");
      const lookup = (host as Record<string, unknown>).sessionOfTool;
      let owner: string | undefined =
        typeof lookup === "function" ? (lookup.call(host, toolId) as string | undefined) : undefined;
      if (owner === undefined) {
        const source = (host as Record<string, unknown>).sessionSource;
        if (typeof source === "function") {
          const sessions = await callHost<AgentSession[]>(host, "listSessions");
          for (const session of sessions) {
            const loaded = record(source.call(host, session.id))?.loaded;
            if (Array.isArray(loaded) && loaded.some((item) => record(item)?.id === toolId)) {
              owner = session.id;
              break;
            }
          }
        }
      }
      if (owner !== undefined && hostHidden(host, owner)) {
        fail("This session is not available on remote devices");
      }
      return callHost(host, "resolveToolCall", toolId, toolDecision(decisionBody(body)), "remote");
    }
    case "pending-questions":
      return callHost(host, "listPendingQuestions", sessionId);
    case "answer-question": {
      const answer = questionBody(body);
      return callHost(
        host,
        "answerQuestion",
        sessionId,
        requiredId(params.gateId, "Question ID"),
        questionSubmission(answer.submission),
        questionIdempotencyKey(answer.idempotencyKey),
      );
    }
    case "answer-trust": {
      const answer = trustBody(body);
      if (!options.answerTrust) fail("Folder trust cannot be answered on this host");
      try {
        return await options.answerTrust(requiredId(params.sessionId, "Session ID"), answer.promptId, answer.decision);
      } catch (error) {
        console.warn("Failed to answer a folder trust card", errorMessage(error));
        return fail(TRUST_ANSWER_FAILED);
      }
    }
    case "mark-read":
      return callHost(host, "markSessionRead", sessionId);
    case "session-roots":
      return allowedRoots(host, context.callNative);
    case "create-session": {
      const sessions = await callHost<AgentSession[]>(host, "listSessions");
      const visible = sessions.filter((session) => !hostHidden(host, session.id));
      const working = visible.filter(
        (session) =>
          session.status === "starting" ||
          session.status === "running" ||
          session.status === "waiting",
      ).length;
      if (working >= REMOTE_ACTIVE_SESSION_LIMIT) {
        fail("Too many sessions are working on the host; wait for one to finish");
      }
      const input = remoteCreateSessionInput(body, await allowedRoots(host, context.callNative));
      if (!admitCreation(request.access.id)) fail("Too many new sessions; wait a minute");
      const created = await callHost<AgentSession>(host, "createSession", input);
      if (hostHidden(host, created.id)) {
        fail("This session is not available on remote devices");
      }
      if (input.runtime !== "herdr") return toRemoteSession(created);
      void options.startAgentTerminal?.(created.id).catch((error: unknown) => {
        console.warn("Failed to start the terminal of a session made on a remote device", errorMessage(error));
      });
      const current = (await callHost<AgentSession[]>(host, "listSessions")).find((session) => session.id === created.id);
      return toRemoteSession(current ?? created);
    }
    case "agents": {
      const detected = await options.listAgents?.();
      return detected?.length ? startableAgents(detected) : null;
    }
    case "rename-session":
      return callHost(host, "renameSession", sessionId, remoteRenameTitle(body));
    case "session-config":
      return remoteConfigOptions(contextConfig(context, sessionId) ?? []);
    case "set-session-config": {
      const change = remoteConfigChange(body, contextConfig(context, sessionId));
      return callHost(host, "setSessionConfig", sessionId, change.configId, change.value);
    }
    case "workspace-files": {
      await sessionRootFor(host, sessionId, context.callNative);
      const index = await callHost<WorkspaceFileIndex>(host, "listWorkspaceFiles", sessionId);
      return remoteWorkspaceIndex(index);
    }
    case "session-files":
    case "session-file":
      return sessionFileOperation(host, operation, sessionId, params.path, context.callNative);
    case "search": {
      const source = options.search?.();
      if (!source) fail("Search is not available on this host");
      if (
        typeof params.query !== "string" ||
        (params.scope !== "transcripts" && params.scope !== "sessions") ||
        typeof params.limit !== "number"
      ) {
        fail("A search needs words, a scope and a limit");
      }
      if (
        !params.query.trim() ||
        Array.from(params.query.trim()).length > REMOTE_SEARCH_QUERY_LIMIT
      ) {
        fail("The search is too long");
      }
      const most = REMOTE_SEARCH_LIMITS[params.scope];
      if (!Number.isInteger(params.limit) || params.limit < 1) {
        fail("Search limit is invalid");
      }
      return searchRemote(
        host,
        source,
        params.query.trim(),
        params.scope,
        Math.min(params.limit, most),
      );
    }
    case "delegations": {
      const board = delegationBoard(host);
      return board ? currentDelegations(host, board) : null;
    }
    case "set-auto-wake": {
      const enabled = record(body)?.enabled;
      if (typeof enabled !== "boolean") fail("Auto wake setting is invalid");
      const board = delegationBoard(host);
      if (!board) fail("This host does not support delegation");
      const sessions = await callHost<AgentSession[]>(host, "listSessions");
      const conductor = sessions.find((session) => session.id === sessionId);
      if (!conductor) fail("Session not found");
      await board.setAutoWake(conductor.id, enabled);
      return null;
    }
    default: {
      const exhaustive: never = operation;
      fail(`Unsupported remote operation: ${String(exhaustive)}`);
    }
  }
}

const configs = new Map<string, AgentConfigOption[]>();
const transcriptBaselines = new Map<string, { sessionId: string; items: readonly TranscriptItem[] }>();
const activeBridges = new Set<{
  remember(event: AgentEvent): void;
  notifyActivity(sessionId: string, category: string): void;
}>();

function contextConfig(_context: OperationContext, sessionId: string | undefined): readonly AgentConfigOption[] | undefined {
  return sessionId === undefined ? undefined : configs.get(sessionId);
}

async function sessionRootFor(
  host: object,
  sessionId: string | undefined,
  callNative: OperationContext["callNative"],
): Promise<string> {
  const sessions = await callHost<AgentSession[]>(host, "listSessions");
  const session = sessions.find((candidate) => candidate.id === sessionId);
  if (!session) fail("Session not found");
  if (session.machineId) fail("Files of another machine are not available on remote devices");
  let workspace = projectPathOf(session) ?? "";
  const lookup = (host as Record<string, unknown>).sessionWorktreePath;
  if (typeof lookup === "function") {
    try {
      const worktree = await callHost<string | undefined>(host, "sessionWorktreePath", sessionId);
      if (typeof worktree === "string" && worktree.startsWith("/")) workspace = worktree;
    } catch {
      workspace = projectPathOf(session) ?? "";
    }
  }
  if (!workspace.startsWith("/")) fail("This session has no folder on this Mac");
  if (isBroadRoot(workspace)) {
    fail("This session works in a folder too broad to browse from a remote device");
  }
  const resolved = await resolveRemoteSessionRoot(callNative, workspace);
  if (!resolved) fail("This session's folder is missing");
  if (isBroadRoot(resolved)) {
    fail("This session works in a folder too broad to browse from a remote device");
  }
  return resolved;
}

async function sessionFileOperation(
  host: object,
  operation: "session-files" | "session-file",
  sessionId: string | undefined,
  rawPath: unknown,
  callNative: OperationContext["callNative"],
): Promise<unknown> {
  const workspace = await sessionRootFor(host, sessionId, callNative);
  const path = remoteSessionRelativePath(rawPath);
  if (operation === "session-files") {
    return callNative("native_remote_session_listing", { workspace, path });
  }
  return callNative("native_remote_session_file", { workspace, path });
}

function remoteSessionRelativePath(value: unknown): string {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string") fail("Path must be text");
  if (
    value.length > 1024 ||
    /[\0\r\n\\]/u.test(value) ||
    value.startsWith("/") ||
    /^[A-Za-z]:/u.test(value)
  ) {
    fail("Path must be relative to the session folder");
  }
  const segments = value.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.includes("..")) fail("Path must stay inside the session folder");
  return segments.join("/");
}

function rememberTranscript(accessId: string, sessionId: string, items: readonly TranscriptItem[]): void {
  transcriptBaselines.delete(accessId);
  transcriptBaselines.set(accessId, { sessionId, items });
  while (transcriptBaselines.size > 64) {
    const oldest = transcriptBaselines.keys().next();
    if (oldest.done) break;
    transcriptBaselines.delete(oldest.value);
  }
}

function parseRequest(value: unknown): RemoteOperationRequest {
  const root = record(value) ?? fail("Remote operation request was invalid");
  if (typeof root.requestId !== "string" || !root.requestId) {
    fail("Remote operation request was invalid");
  }
  if (
    typeof root.operation !== "string" ||
    (!OPERATION_NAMES.has(root.operation) && !INTERNAL_OPERATION_NAMES.has(root.operation))
  ) {
    fail(`Unsupported remote operation: ${root.operation}`);
  }
  const params = root.params === undefined ? {} : record(root.params);
  if (!params) fail("Remote operation request was invalid");
  const access = record(root.access) ?? fail("Remote operation request was invalid");
  if (
    typeof access.id !== "string" ||
    typeof access.name !== "string" ||
    !isRemotePermission(access.permission) ||
    typeof access.identity !== "boolean"
  ) {
    fail("Remote operation request was invalid");
  }
  const server = record(root.server);
  return {
    requestId: root.requestId,
    operation: root.operation as RemoteOperationName | InternalOperationName,
    params,
    body: root.body,
    access: {
      id: access.id,
      name: access.name,
      permission: access.permission,
      identity: access.identity,
    },
    server: {
      version: typeof server?.version === "string" ? server.version : "",
      workspace: typeof server?.workspace === "string" ? server.workspace : "",
      protocol: typeof server?.protocol === "number" ? server.protocol : 0,
    },
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : String(error);
}

export function notifyTauriRemoteActivity(sessionId: string, category: string): void {
  for (const bridge of activeBridges) bridge.notifyActivity(sessionId, category);
}

function projectRemoteEvent(event: AgentEvent): AgentEvent {
  if (event.type === "transcript.appended") return { ...event, item: projectTranscriptItemForDelivery(event.item) };
  if (event.type === "transcript.synced")
    return { ...event, items: event.items.map(projectTranscriptItemForDelivery) };
  if (event.type === "tool.updated")
    return { ...event, tool: projectTranscriptItemForDelivery(event.tool) as typeof event.tool };
  return event;
}

export async function publishTauriRemoteEvent(event: AgentEvent): Promise<void> {
  for (const bridge of activeBridges) bridge.remember(event);
  try {
    await invoke("native_remote_publish_event", { event: toRemoteEvent(projectRemoteEvent(event)) });
  } catch (error) {
    console.warn("Failed to publish a remote event", parseNativeError(error));
  }
}

export function createTauriRemoteBridge(
  options: TauriRemoteBridgeOptions,
): TauriRemoteDesktopBridge {
  if (!options || !options.host || typeof options.version !== "string") {
    fail("Remote bridge options are invalid");
  }
  const host = options.host;
  const invokeNative = options.invokeNative ?? invoke;
  const listenNative = options.listenNative ?? listen;
  const operationOptions: TauriRemoteBridgeOptions = {
    ...options,
    listAgents: options.listAgents ?? (async () => (await desktop()?.terminal?.listAgents?.()) ?? []),
    startAgentTerminal:
      options.startAgentTerminal ??
      (async (sessionId) => {
        await desktop()?.terminal?.agents?.startInBackground(sessionId);
      }),
    answerTrust:
      options.answerTrust ??
      (async (sessionId, promptId, decision) => {
        const agents = desktop()?.terminal?.agents;
        if (!agents) fail("Folder trust cannot be answered on this host");
        return agents.answerTrust(sessionId, promptId, decision);
      }),
    ...(options.readModelUsage ? { readModelUsage: cachedRemoteUsage(options.readModelUsage) } : {}),
  };
  let disposed = false;
  const inFlight = new Set<string>();
  const generation = `remote-host-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;

  const call = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
    try {
      return await invokeNative<T>(command, args);
    } catch (error) {
      throw parseNativeError(error);
    }
  };

  const workspace = async (): Promise<string> => {
    if (typeof options.workspace === "function") return (await options.workspace()) ?? "";
    return options.workspace ?? "";
  };

  const configure = async (): Promise<void> => {
    await call("native_remote_configure", {
      workspace: await workspace(),
      version: options.version,
    });
  };

  const desktop = (): {
    terminal?: {
      listSessions(): Promise<AgentSession[]>;
      listAgents?(): Promise<AgentAvailability[]>;
      agents?: {
        startInBackground(sessionId: string): Promise<void>;
        answerTrust(sessionId: string, promptId: string, decision: TrustDecision): Promise<TrustAnswer>;
      };
    };
    mesh?: { connectRemoteTerminal?(machineId: string): Promise<{ hc: unknown }> };
  } | undefined =>
    typeof window === "undefined"
      ? undefined
      : (window as unknown as { agentControlDesktop?: ReturnType<typeof desktop> }).agentControlDesktop;

  const terminals = createNativeRemoteTerminals({
    listSessions:
      options.terminals?.listSessions ??
      (async () => (await desktop()?.terminal?.listSessions()) ?? []),
    connect:
      options.terminals?.connect ??
      (async (machineId) => {
        const connect = desktop()?.mesh?.connectRemoteTerminal;
        if (!connect) fail("Remote machines are not available");
        return (await connect.call(desktop()!.mesh, machineId)) as Awaited<
          ReturnType<NativeRemoteTerminalsOptions["connect"]>
        >;
      }),
    invokeNative,
  });

  let terminalSyncing = false;
  let terminalSyncDirty = false;
  const syncTerminals = (): void => {
    if (disposed) return;
    if (terminalSyncing) {
      terminalSyncDirty = true;
      return;
    }
    terminalSyncing = true;
    void (async () => {
      do {
        terminalSyncDirty = false;
        await terminals.sync().catch((error) => {
          console.warn("Failed to share terminals with remote devices", errorMessage(error));
        });
      } while (terminalSyncDirty && !disposed);
      terminalSyncing = false;
    })();
  };
  let initialSyncTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleInitialTerminalSync = (attempt = 0): void => {
    if (disposed) return;
    const configured = options.terminals?.listSessions !== undefined;
    const ready = configured || typeof window === "undefined" || desktop() !== undefined;
    if (!ready && attempt < 100) {
      initialSyncTimer = setTimeout(() => scheduleInitialTerminalSync(attempt + 1), 20);
      return;
    }
    syncTerminals();
  };
  const unsubscribeTerminalChanges = subscribeRemoteTerminalsChanged(syncTerminals);

  let watchedBoard: DelegationBoard | undefined;
  let unwatchBoard: (() => void) | undefined;
  let publishedDelegations: string | undefined;
  let delegationsPublishing = false;
  let delegationsDirty = false;
  const publishDelegations = (): void => {
    delegationsDirty = true;
    if (delegationsPublishing || disposed) return;
    delegationsPublishing = true;
    void (async () => {
      while (delegationsDirty && !disposed) {
        delegationsDirty = false;
        const board = watchedBoard;
        if (!board) continue;
        try {
          const snapshot = await currentDelegations(host, board);
          const signature = remoteDelegationSignature(snapshot);
          if (disposed || signature === publishedDelegations) continue;
          await call("native_remote_publish_event", {
            event: { type: "delegations.updated", delegations: snapshot },
          });
          publishedDelegations = signature;
        } catch (error) {
          console.warn("Failed to share delegations with remote devices", errorMessage(error));
        }
      }
      delegationsPublishing = false;
    })();
  };
  const watchDelegations = (): void => {
    const board = disposed ? undefined : delegationBoard(host);
    if (board === watchedBoard) return;
    unwatchBoard?.();
    watchedBoard = board;
    publishedDelegations = undefined;
    unwatchBoard = board?.onChanged(publishDelegations);
  };

  const push =
    options.push ??
    new NativeRemotePush({
      storage: {
        read: () => nativeStoreRead(PUSH_STORE_FILE).catch(() => null),
        write: (text) => nativeStoreWrite(PUSH_STORE_FILE, text),
      },
      transport: async ({ endpoint, headers, body }) => {
        const result = await call<{ status?: unknown }>("native_remote_push_post", {
          url: endpoint.href,
          headers,
          bodyB64: bytesToBase64(body),
        });
        return { status: typeof result?.status === "number" ? result.status : 0 };
      },
      knownDevices: async () => {
        const known = parseRemoteState(await call<unknown>("native_remote_state"));
        return new Set(known.devices.map((device) => device.id));
      },
      log: (message) => console.warn(message),
    });

  const notifyActivity = (sessionId: string, category: string): void => {
    const kind = remotePushKind(category);
    if (!kind || disposed || hostHidden(host, sessionId)) return;
    void (async () => {
      if ((await push.list()).length === 0) return;
      const current = parseRemoteState(await call<unknown>("native_remote_state"));
      if (!current.enabled) return;
      await push.send({ kind, sessionId });
    })().catch((error) => {
      console.warn("Failed to send a remote notification", errorMessage(error));
    });
  };

  const runInternal = async (request: RemoteOperationRequest): Promise<unknown> => {
    switch (request.operation as InternalOperationName) {
      case "push-public-key":
        return { publicKey: await push.publicKey() };
      case "push-subscribe":
        return pushChange("subscription", () => push.subscribe(request.access.id, request.body));
      case "push-unsubscribe":
        return pushChange("unsubscription", () => push.unsubscribe(request.access.id, request.body));
      case "terminal-attach":
        return terminals.attach(request.params);
      case "terminal-write":
        return terminals.write(request.params);
      case "terminal-read":
        return terminals.read(request.params);
      case "terminal-pause":
        terminals.pause(request.params);
        return { ok: true };
      case "terminal-resume":
        terminals.resume(request.params);
        return { ok: true };
      case "terminal-detach":
        terminals.detach(request.params);
        return { ok: true };
      default:
        return fail(`Unsupported remote operation: ${request.operation}`);
    }
  };

  const pushChange = async (label: string, change: () => Promise<void>): Promise<{ accepted: boolean }> => {
    try {
      await change();
      return { accepted: true };
    } catch (error) {
      console.warn(`remote push ${label} refused`, errorMessage(error));
      return { accepted: false };
    }
  };

  const remember = (event: AgentEvent): void => {
    if (
      (event.type === "session.created" || event.type === "session.updated") &&
      (event.session.machineId || event.session.id.startsWith(TERMINAL_SESSION_PREFIX))
    ) {
      syncTerminals();
    }
    if (event.type === "session.deleted" && event.sessionId.startsWith(TERMINAL_SESSION_PREFIX)) {
      syncTerminals();
    }
    if (event.type === "session.deleted") {
      configs.delete(event.sessionId);
      return;
    }
    if (event.type !== "session.config") return;
    configs.delete(event.sessionId);
    configs.set(event.sessionId, event.options);
    while (configs.size > 512) {
      const oldest = configs.keys().next();
      if (oldest.done) break;
      configs.delete(oldest.value);
    }
  };
  const active = { remember, notifyActivity };
  activeBridges.add(active);
  scheduleInitialTerminalSync();
  watchDelegations();

  const reply = async (
    requestId: string,
    result: unknown,
    error: string | null,
  ): Promise<void> => {
    if (!inFlight.delete(requestId)) return;
    await call("native_remote_operation_result", { requestId, result, error }).catch((replyError) => {
      console.error("Failed to report a remote operation result", replyError);
    });
  };

  const abandonInFlight = (): void => {
    const pending = [...inFlight];
    inFlight.clear();
    for (const requestId of pending) {
      void call("native_remote_operation_result", {
        requestId,
        result: null,
        error: ABANDONED_OPERATION_MESSAGE,
      }).catch(() => undefined);
    }
  };

  const requestIdOf = (payload: unknown): string => {
    const id = record(payload)?.requestId;
    return typeof id === "string" && id.length > 0 && id.length <= 128 ? id : "";
  };

  const accept = async (requestId: string): Promise<boolean> => {
    try {
      return (await call<unknown>("native_remote_operation_ack", { requestId, generation })) === true;
    } catch (error) {
      console.error("Failed to acknowledge a remote operation", errorMessage(error));
      return false;
    }
  };

  const signalHost = (ready: boolean): Promise<void> =>
    call<void>("native_remote_host_state", { generation, ready }).catch((error) => {
      console.error("Failed to report the remote host state", errorMessage(error));
    });

  const handleRequest = async (payload: unknown): Promise<void> => {
    const requestId = requestIdOf(payload);
    if (!requestId) {
      console.error("Rejected a malformed remote operation", "Remote operation request was invalid");
      return;
    }
    if (disposed || !(await accept(requestId)) || disposed) return;
    inFlight.add(requestId);
    try {
      const request = parseRequest(payload);
      const baselineSessionId =
        request.params.sessionId === undefined
          ? undefined
          : typeof request.params.sessionId === "string"
            ? request.params.sessionId
            : undefined;
      const context: OperationContext = {
        rememberTranscript(accessId, items) {
          rememberTranscript(accessId, baselineSessionId ?? "", items);
        },
        transcriptBaseline(accessId) {
          const baseline = transcriptBaselines.get(accessId);
          return baseline && baseline.sessionId === baselineSessionId ? baseline.items : undefined;
        },
        callNative: call,
      };
      if (request.operation === "state") syncTerminals();
      watchDelegations();
      if (request.operation === "delegations") publishedDelegations = undefined;
      const result = INTERNAL_OPERATION_NAMES.has(request.operation)
        ? await runInternal(request)
        : await runOperation(host, operationOptions, request as RemoteOperationRequest & { operation: RemoteOperationName }, context);
      await reply(requestId, result === undefined ? null : result, null);
    } catch (error) {
      await reply(requestId, null, errorMessage(error));
    }
  };

  const listenPromise = Promise.resolve()
    .then(() =>
      listenNative<unknown>("native:remote-operation", (event) => {
        void handleRequest(event.payload);
      }),
    )
    .then(async (unlisten) => {
      await signalHost(true);
      return unlisten;
    })
    .catch((error) => {
      console.error("Failed to subscribe to remote operations", error);
      return undefined;
    });

  const stopListening = (): void => {
    void listenPromise.then((unlisten) => {
      if (typeof unlisten === "function") unlisten();
    });
  };

  const state = async (command: string): Promise<RemoteAccessState> => {
    await configure();
    const raw = await call<unknown>(command);
    return parseRemoteState(raw);
  };

  const validateDeviceId = (deviceId: unknown): string => {
    if (typeof deviceId !== "string" || !DEVICE_ID_PATTERN.test(deviceId)) {
      fail("Device ID is invalid");
    }
    return deviceId;
  };

  const validatePermission = (permission: unknown): RemotePermission => {
    if (!isRemotePermission(permission)) fail("Permission must be view or control");
    return permission;
  };

  const pageHide = (): void => bridge.dispose();
  if (typeof window !== "undefined") window.addEventListener("pagehide", pageHide);

  const bridge: TauriRemoteDesktopBridge = {
    async getState() {
      return state("native_remote_state");
    },
    async setEnabled(enabled) {
      if (typeof enabled !== "boolean") fail("invalid enabled flag");
      await configure();
      return parseRemoteState(await call("native_remote_set_enabled", { enabled }));
    },
    async setPort(port) {
      const parsed = parseRemotePort(port);
      if (parsed === undefined) fail("Port must be between 1024 and 65535");
      await configure();
      return parseRemoteState(await call("native_remote_set_port", { port: parsed }));
    },
    async issuePairingCode(permission) {
      const parsed = validatePermission(permission);
      await configure();
      return parseRemoteState(
        await call("native_remote_issue_pairing_code", { permission: parsed }),
      );
    },
    async clearPairingCode() {
      await configure();
      return parseRemoteState(await call("native_remote_clear_pairing_code"));
    },
    async setDevicePermission(deviceId, permission) {
      await configure();
      return parseRemoteState(
        await call("native_remote_set_device_permission", {
          deviceId: validateDeviceId(deviceId),
          permission: validatePermission(permission),
        }),
      );
    },
    async revokeDevice(deviceId) {
      await configure();
      const next = parseRemoteState(
        await call("native_remote_revoke_device", { deviceId: validateDeviceId(deviceId) }),
      );
      void push.removeDevice(deviceId).catch((error) => {
        console.warn("Failed to drop notification subscriptions", errorMessage(error));
      });
      return next;
    },
    async forgetDevice(deviceId) {
      await configure();
      const next = parseRemoteState(
        await call("native_remote_forget_device", { deviceId: validateDeviceId(deviceId) }),
      );
      void push.removeDevice(deviceId).catch((error) => {
        console.warn("Failed to drop notification subscriptions", errorMessage(error));
      });
      return next;
    },
    async refresh() {
      return state("native_remote_refresh");
    },
    async setDeviceTerminal(deviceId, enabled) {
      if (typeof enabled !== "boolean") fail("invalid terminal flag");
      await configure();
      return parseRemoteState(
        await call("native_remote_set_device_terminal", {
          deviceId: validateDeviceId(deviceId),
          enabled,
        }),
      );
    },
    async setTerminalMachine(machineId, allowed) {
      if (typeof machineId !== "string" || !MACHINE_ID_PATTERN.test(machineId)) {
        fail("Machine ID is invalid");
      }
      if (typeof allowed !== "boolean") fail("invalid machine flag");
      await configure();
      return parseRemoteState(
        await call("native_remote_set_terminal_machine", { machineId, allowed }),
      );
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(initialSyncTimer);
      initialSyncTimer = undefined;
      void signalHost(false);
      abandonInFlight();
      activeBridges.delete(active);
      unsubscribeTerminalChanges();
      watchDelegations();
      terminals.dispose();
      if (typeof window !== "undefined") window.removeEventListener("pagehide", pageHide);
      stopListening();
    },
  };
  return bridge;
}
