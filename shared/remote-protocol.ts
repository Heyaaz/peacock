import type { AgentEvent, AgentSession, BackendConnection } from "./agent-contract.js";
import type { RemoteDelegationsEvent } from "./remote-delegation.js";


export type RemotePermission = "view" | "control";

export const REMOTE_PROTOCOL_VERSION = 1;

export function toRemoteSession(session: AgentSession): AgentSession {
  return session.runtime === "herdr" ? { ...session, runtime: "terminal" as AgentSession["runtime"] } : session;
}

export function toRemoteEvent(event: AgentEvent): AgentEvent {
  if ((event.type === "session.created" || event.type === "session.updated") && event.session.runtime === "herdr")
    return { ...event, session: toRemoteSession(event.session) };
  return event;
}

export const REMOTE_DEFAULT_PORT = 8791;

export const REMOTE_MIN_PORT = 1024;
export const REMOTE_MAX_PORT = 65535;

export function isRemotePermission(value: unknown): value is RemotePermission {
  return value === "view" || value === "control";
}

export function remotePermissionLabel(permission: RemotePermission): string {
  return permission === "control" ? "조작 가능" : "보기 전용";
}

export function parseRemotePort(value: unknown): number | undefined {
  const port = typeof value === "string" ? Number(value) : value;
  if (typeof port !== "number" || !Number.isInteger(port)) return undefined;
  if (port < REMOTE_MIN_PORT || port > REMOTE_MAX_PORT) return undefined;
  return port;
}

export interface RemoteAccessState {
  enabled: boolean;
  running: boolean;
  port: number;
  baseUrl?: string;
  tailscale: TailscaleSummary;
  devices: RemoteDeviceSummary[];
  pairing: RemotePairingSummary | null;
  terminalMachines?: string[];
  error?: string;
}

export interface RemoteDeviceSummary {
  id: string;
  name: string;
  permission: RemotePermission;
  createdAt: string;
  lastSeenAt?: string;
  clientAddress?: string;
  terminal?: boolean;
}

export interface RemotePairingSummary {
  code: string;
  permission: RemotePermission;
  expiresAt: string;
}

export interface TailscaleSummary {
  installed: boolean;
  connected: boolean;
  backendState?: string;
  dnsName?: string;
  ipv4?: string;
  version?: string;
  serveEnabled: boolean;
  serveTarget?: string;
  serveOrigin?: string;
  detail?: string;
}

export interface RemoteSnapshot {
  connection: BackendConnection;
  sessions: AgentSession[];
  device: RemoteDeviceIdentity;
  server: {
    version: string;
    time: string;
    workspace: string;
    protocol: number;
  };
}

export interface RemoteDeviceIdentity {
  id: string;
  name: string;
  permission: RemotePermission;
  via?: "device" | "tailscale";
}

export type RemoteErrorCode =
  | "unauthorized"
  | "forbidden"
  | "revoked"
  | "invalid"
  | "not-found"
  | "rate-limited"
  | "unavailable"
  | "internal"
  | "conflict"
  | "gone";

export interface RemoteErrorBody {
  error: { code: RemoteErrorCode; message: string };
}

export interface RemotePairingBody {
  deviceId: string;
  token: string;
  device: RemoteDeviceIdentity;
  server: { version: string; workspace: string; protocol: number };
}

export interface RemoteOperationOutcome {
  operationId: string;
  state: "completed" | "failed";
  result?: unknown;
  message?: string;
  at: string;
}

export interface RemoteEventFrame {
  seq: number;
  event: AgentEvent | RemoteDelegationsEvent;
}

export interface RemoteResyncFrame {
  seq: number;
  resync: true;
  reason: string;
}

export type RemoteStreamFrame = RemoteEventFrame | RemoteResyncFrame;

export function isResyncFrame(frame: RemoteStreamFrame): frame is RemoteResyncFrame {
  return (frame as RemoteResyncFrame).resync === true;
}

export type RemoteOperationName =
  | "state"
  | "history-sessions"
  | "transcript"
  | "transcript-page"
  | "transcript-changes"
  | "transcript-revision"
  | "context"
  | "queued"
  | "goal"
  | "subagents"
  | "git-status"
  | "diff"
  | "artifact"
  | "usage"
  | "send-message"
  | "steer"
  | "queue-follow-up"
  | "flush-follow-ups"
  | "suggest-next-input"
  | "cancel-run"
  | "resolve-tool-call"
  | "pending-questions"
  | "answer-question"
  | "answer-trust"
  | "mark-read"
  | "session-roots"
  | "create-session"
  | "rename-session"
  | "session-config"
  | "set-session-config"
  | "workspace-files"
  | "session-files"
  | "session-file"
  | "search"
  | "delegations"
  | "set-auto-wake"
  | "agents";

export const REMOTE_OPERATION_ACCESS: Record<RemoteOperationName, RemotePermission> = {
  state: "view",
  "history-sessions": "view",
  transcript: "view",
  "transcript-page": "view",
  "transcript-changes": "view",
  "transcript-revision": "view",
  context: "view",
  queued: "view",
  goal: "view",
  subagents: "view",
  "git-status": "view",
  diff: "view",
  artifact: "view",
  usage: "view",
  "send-message": "control",
  steer: "control",
  "queue-follow-up": "control",
  "flush-follow-ups": "control",
  "suggest-next-input": "control",
  "cancel-run": "control",
  "resolve-tool-call": "control",
  "pending-questions": "view",
  "answer-question": "control",
  "answer-trust": "control",
  "mark-read": "control",
  "session-roots": "control",
  "create-session": "control",
  "rename-session": "control",
  "session-config": "view",
  "set-session-config": "control",
  "workspace-files": "view",
  "session-files": "view",
  "session-file": "control",
  search: "view",
  delegations: "view",
  "set-auto-wake": "control",
  agents: "view",
};

export function remoteOperationRequiresControl(operation: RemoteOperationName): boolean {
  return REMOTE_OPERATION_ACCESS[operation] === "control";
}

export function permissionAllows(
  permission: RemotePermission,
  operation: RemoteOperationName,
): boolean {
  return permission === "control" || !remoteOperationRequiresControl(operation);
}

export const REMOTE_API = {
  pair: "/api/pair",
  state: "/api/state",
  historySessions: "/api/history-sessions",
  events: "/api/events",
  usage: "/api/usage",
  operations: "/api/operations",
  operation: (operationId: string) =>
    `/api/operations/${encodeURIComponent(operationId)}`,
  sessions: "/api/sessions",
  session: (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}`,
  transcript: (sessionId: string) => `${REMOTE_API.session(sessionId)}/transcript`,
  transcriptPage: (sessionId: string) =>
    `${REMOTE_API.session(sessionId)}/transcript-page`,
  transcriptChanges: (sessionId: string) =>
    `${REMOTE_API.session(sessionId)}/transcript-changes`,
  transcriptRevision: (sessionId: string) =>
    `${REMOTE_API.session(sessionId)}/transcript-revision`,
  context: (sessionId: string) => `${REMOTE_API.session(sessionId)}/context`,
  queued: (sessionId: string) => `${REMOTE_API.session(sessionId)}/queued`,
  goal: (sessionId: string) => `${REMOTE_API.session(sessionId)}/goal`,
  subagents: (sessionId: string) => `${REMOTE_API.session(sessionId)}/subagents`,
  gitStatus: (sessionId: string) => `${REMOTE_API.session(sessionId)}/git-status`,
  diff: (sessionId: string) => `${REMOTE_API.session(sessionId)}/diff`,
  artifact: (sessionId: string, artifactId: string) =>
    `${REMOTE_API.session(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`,
  messages: (sessionId: string) => `${REMOTE_API.session(sessionId)}/messages`,
  steer: (sessionId: string) => `${REMOTE_API.session(sessionId)}/steer`,
  followUps: (sessionId: string) => `${REMOTE_API.session(sessionId)}/follow-ups`,
  flushFollowUps: (sessionId: string) => `${REMOTE_API.session(sessionId)}/follow-ups/flush`,
  suggestNextInput: (sessionId: string) => `${REMOTE_API.session(sessionId)}/suggestion`,
  cancel: (sessionId: string) => `${REMOTE_API.session(sessionId)}/cancel`,
  read: (sessionId: string) => `${REMOTE_API.session(sessionId)}/read`,
  toolCallDecision: (toolId: string) =>
    `/api/tool-calls/${encodeURIComponent(toolId)}/decision`,
  pendingQuestions: (sessionId: string) =>
    `${REMOTE_API.session(sessionId)}/questions`,
  answerQuestion: (sessionId: string, gateId: string) =>
    `${REMOTE_API.session(sessionId)}/questions/${encodeURIComponent(gateId)}/answer`,
  sessionRoots: "/api/session-roots",
  rename: (sessionId: string) => `${REMOTE_API.session(sessionId)}/rename`,
  sessionConfigOptions: (sessionId: string) => `${REMOTE_API.session(sessionId)}/config-options`,
  sessionConfig: (sessionId: string) => `${REMOTE_API.session(sessionId)}/config`,
  workspaceFiles: (sessionId: string) => `${REMOTE_API.session(sessionId)}/workspace-files`,
  sessionFiles: (sessionId: string) => `${REMOTE_API.session(sessionId)}/files`,
  sessionFile: (sessionId: string) => `${REMOTE_API.session(sessionId)}/file`,
  search: "/api/search",
  delegations: "/api/delegations",
  agents: "/api/agents",
  autoWake: (sessionId: string) => `${REMOTE_API.session(sessionId)}/auto-wake`,
  trust: (sessionId: string) => `${REMOTE_API.session(sessionId)}/trust`,
  terminals: "/api/terminals",
  terminal: (sessionId: string) => `/api/terminals/${encodeURIComponent(sessionId)}`,
  terminalScreen: (sessionId: string) => `${REMOTE_API.terminal(sessionId)}/screen`,
  terminalStream: (sessionId: string) => `${REMOTE_API.terminal(sessionId)}/stream`,
  terminalInput: (sessionId: string) => `${REMOTE_API.terminal(sessionId)}/input`,
} as const;

const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u;

export function isRemoteOperationId(value: unknown): value is string {
  return typeof value === "string" && OPERATION_ID_PATTERN.test(value);
}

export function createRemoteOperationId(random?: () => string): string {
  const uuid = random ? random() : defaultUuid();
  return `op-${uuid.replace(/[^A-Za-z0-9._:-]/gu, "")}`;
}

function defaultUuid(): string {
  const source = globalThis.crypto;
  if (source && typeof source.randomUUID === "function") return source.randomUUID();
  const bytes = new Uint8Array(16);
  if (source && typeof source.getRandomValues === "function") source.getRandomValues(bytes);
  else for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
  return [...bytes].map((value) => value.toString(16).padStart(2, "0")).join("");
}

export interface RemoteClientStatus {
  state: "pairing" | "connecting" | "connected" | "revoked" | "offline";
  permission?: RemotePermission;
  deviceName?: string;
  detail?: string;
}

export function remoteClientStatusLabel(status: RemoteClientStatus): string {
  switch (status.state) {
    case "pairing":
      return "기기 연결이 필요합니다";
    case "connecting":
      return "연결 중";
    case "connected":
      return status.permission === "control" ? "원격 조작 가능" : "원격 보기 전용";
    case "revoked":
      return "접근이 해제되었습니다";
    default:
      return "원격 연결 끊김";
  }
}

export interface RemoteAccessBridge {
  getStatus(): Promise<RemoteClientStatus>;
  subscribe(listener: (status: RemoteClientStatus) => void): () => void;
  pair(code: string): Promise<void>;
  forget(): void;
  refresh(): Promise<void>;
}

export const REMOTE_TERMINAL_SCREEN_MAX_LINES = 500;

export interface RemoteTerminalScreen {
  text: string;
  complete: boolean;
  at: string;
}

export type RemoteTerminalViewEnd =
  | { kind: "exited"; exitCode: number }
  | { kind: "closed"; reason: string }
  | { kind: "refused"; status?: number; message: string }
  | { kind: "dropped" };

export interface RemoteTerminalHandlers {
  onReady(grid: { cols: number; rows: number }): void;
  onOutput(data: string): void;
  onUncertain?(): void;
  onEnd(end: RemoteTerminalViewEnd): void;
}

export interface RemoteTerminalConnection {
  send(data: string): void;
  close(): void;
}

export interface RemoteTerminalBridge {
  readScreen(sessionId: string, lines?: number): Promise<RemoteTerminalScreen>;
  open?(sessionId: string, handlers: RemoteTerminalHandlers): RemoteTerminalConnection;
}

export interface RemoteDesktopBridge {
  getState(): Promise<RemoteAccessState>;
  setEnabled(enabled: boolean): Promise<RemoteAccessState>;
  setPort(port: number): Promise<RemoteAccessState>;
  issuePairingCode(permission: RemotePermission): Promise<RemoteAccessState>;
  clearPairingCode(): Promise<RemoteAccessState>;
  setDevicePermission(
    deviceId: string,
    permission: RemotePermission,
  ): Promise<RemoteAccessState>;
  revokeDevice(deviceId: string): Promise<RemoteAccessState>;
  forgetDevice(deviceId: string): Promise<RemoteAccessState>;
  refresh(): Promise<RemoteAccessState>;
  setDeviceTerminal?(deviceId: string, enabled: boolean): Promise<RemoteAccessState>;
  setTerminalMachine?(machineId: string, allowed: boolean): Promise<RemoteAccessState>;
}

export function readPairingCodeFromHash(hash: string): string | null {
  const value = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!value) return null;
  const params = new URLSearchParams(value);
  const code = params.get("pair");
  if (!code) return null;
  const normalized = code.replace(/[\s-]/gu, "").toUpperCase();
  return /^[2-9A-HJKMNP-Z]{8}$/u.test(normalized) ? normalized : null;
}
