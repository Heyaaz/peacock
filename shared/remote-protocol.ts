import type { AgentEvent, AgentSession, BackendConnection } from "./agent-contract.js";

/**
 * Remote access is a two-sided contract.
 *
 * The desktop app hosts a loopback HTTP server that Tailscale Serve publishes to
 * the owner's tailnet. A phone or another personal machine pairs once, keeps a
 * device token, and then reads the same GJC sessions the desktop shows.
 *
 * Everything shared between the host, the phone, and the desktop settings panel
 * lives here so the three cannot drift: endpoint paths, permission rules, stream
 * frame shapes, and the error vocabulary the client renders.
 */

/** What a paired device may do. Only `control` may change anything on the host. */
export type RemotePermission = "view" | "control";

export const REMOTE_PROTOCOL_VERSION = 1;

/**
 * A session row as a remote device receives it (design §5.8, P5).
 *
 * The desktop names a herdr session's runtime "herdr"; a phone that loaded the PWA
 * before P5 knows such a session only as "terminal" and shows it as a conversation
 * otherwise. The wire keeps the old name, and a newer client reads both
 * (normalizeRuntimeKind, runsInTerminal), so the protocol version stays 1.
 *
 * An omp RPC chat (design §10) keeps its own name `omp-rpc`; an Antigravity ACP chat keeps
 * `antigravity-acp`. A PWA from before them reads such a row through its own `runsInTerminal`,
 * which counts any agent other than GJC as a terminal: a phone shows an omp chat as the agent's
 * chat (send, stop, approval and question cards on its rows), which is what it is. Antigravity's
 * chat needs a current phone build, which reads the new name; older ones have no chat view for it.
 * Calling either `gjc` would make a newer client offer GJC's goals and settings the router
 * refuses for it.
 */
export function toRemoteSession(session: AgentSession): AgentSession {
  return session.runtime === "herdr" ? { ...session, runtime: "terminal" as AgentSession["runtime"] } : session;
}

/** An event as a remote device receives it: a session row in it gets its wire name. */
export function toRemoteEvent(event: AgentEvent): AgentEvent {
  if ((event.type === "session.created" || event.type === "session.updated") && event.session.runtime === "herdr")
    return { ...event, session: toRemoteSession(event.session) };
  return event;
}

/**
 * A fixed loopback port keeps the Tailscale Serve mapping stable across launches,
 * which matters because Serve configs are keyed by the proxied target.
 */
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

/**
 * What the desktop settings panel shows. `devices` never carries tokens: the
 * host keeps only a salted hash and the phone keeps the secret.
 */
export interface RemoteAccessState {
  enabled: boolean;
  running: boolean;
  port: number;
  /** HTTPS address published through Tailscale Serve, when it is available. */
  baseUrl?: string;
  tailscale: TailscaleSummary;
  devices: RemoteDeviceSummary[];
  pairing: RemotePairingSummary | null;
  /**
   * The other computers (mesh machine IDs) whose shells a phone with terminal access may open.
   * Empty, or absent from an older host, is off.
   */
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
  /**
   * The owner turned on terminal access for this device afterwards, on the Mac: a pairing code never
   * carries it, and only a control device may hold it.
   */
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
  /** MagicDNS name of this machine, e.g. `mac-mini.tailnet-abcd.ts.net`. */
  dnsName?: string;
  ipv4?: string;
  version?: string;
  serveEnabled: boolean;
  serveTarget?: string;
  serveOrigin?: string;
  detail?: string;
}

/** The authoritative snapshot a client rebuilds its view from after a gap. */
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
  /**
   * How the host admits this client: a paired device token, or the owner's own
   * tailnet device, which `tailscale serve` proves by the login it stamps on the
   * request. Identity clients never paired and hold no token.
   */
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
  // terminal routes: the request no longer matches the terminal (open it on the desktop first, or attach again)
  | "conflict"
  // terminal routes: the terminal has ended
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

/** Result of one control operation, replayable for a repeated operation ID. */
export interface RemoteOperationOutcome {
  operationId: string;
  state: "completed" | "failed";
  result?: unknown;
  message?: string;
  at: string;
}

export interface RemoteEventFrame {
  seq: number;
  event: AgentEvent;
}

/**
 * Sent when the server cannot replay from the client's cursor. The client
 * responds by refetching the snapshot instead of guessing at missed state.
 */
export interface RemoteResyncFrame {
  seq: number;
  resync: true;
  reason: string;
}

export type RemoteStreamFrame = RemoteEventFrame | RemoteResyncFrame;

export function isResyncFrame(frame: RemoteStreamFrame): frame is RemoteResyncFrame {
  return (frame as RemoteResyncFrame).resync === true;
}

/**
 * The operations a remote client may ask for, and the permission each needs.
 *
 * Host-destructive work (session deletion, compaction, commits, pushes, goal
 * completion) is deliberately absent: those stay on the desktop, where the
 * native confirmation dialog lives. Read-only inspection and the in-flight
 * conversation controls a phone actually needs are here.
 */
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
  | "mark-read"
  // Session management (design M5): the host rebuilds and checks every request itself.
  | "session-roots"
  | "create-session"
  | "rename-session"
  | "session-config"
  | "set-session-config"
  // The phone's reads of files and conversations (design M6)
  | "workspace-files"
  | "session-files"
  | "session-file"
  | "search";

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
  "mark-read": "control",
  // Only a device that may create sessions needs the folders they may start in.
  "session-roots": "control",
  "create-session": "control",
  "rename-session": "control",
  "session-config": "view",
  "set-session-config": "control",
  // A view-only device sees names, as it already sees the conversation; a file's contents need control.
  "workspace-files": "view",
  "session-files": "view",
  "session-file": "control",
  search: "view",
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

/** Endpoint builders shared by the host router and the remote client. */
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
  // Session management (design M5); a new session is a POST to `sessions`.
  sessionRoots: "/api/session-roots",
  rename: (sessionId: string) => `${REMOTE_API.session(sessionId)}/rename`,
  sessionConfigOptions: (sessionId: string) => `${REMOTE_API.session(sessionId)}/config-options`,
  sessionConfig: (sessionId: string) => `${REMOTE_API.session(sessionId)}/config`,
  // Files and search (design M6); a path and a query travel in the query string.
  workspaceFiles: (sessionId: string) => `${REMOTE_API.session(sessionId)}/workspace-files`,
  sessionFiles: (sessionId: string) => `${REMOTE_API.session(sessionId)}/files`,
  sessionFile: (sessionId: string) => `${REMOTE_API.session(sessionId)}/file`,
  search: "/api/search",
  // Another computer's shells (M3/M4) are their own route family, outside the operation table and the shared
  // session state: only a device the owner gave terminal access reaches them.
  terminals: "/api/terminals",
  terminal: (sessionId: string) => `/api/terminals/${encodeURIComponent(sessionId)}`,
  terminalScreen: (sessionId: string) => `${REMOTE_API.terminal(sessionId)}/screen`,
  terminalStream: (sessionId: string) => `${REMOTE_API.terminal(sessionId)}/stream`,
  terminalInput: (sessionId: string) => `${REMOTE_API.terminal(sessionId)}/input`,
} as const;

const OPERATION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/u;

/**
 * A control request carries a client-generated ID so a retry after a dropped
 * connection replays the stored outcome instead of running the instruction
 * twice.
 */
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

/**
 * What the remote client reports about itself to the UI. `revoked` is terminal:
 * the host no longer knows this device and no request will be accepted.
 */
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

/** Status surface the shell uses to gate control affordances. */
export interface RemoteAccessBridge {
  getStatus(): Promise<RemoteClientStatus>;
  subscribe(listener: (status: RemoteClientStatus) => void): () => void;
  /** Consumes a pairing code and stores this device's token. */
  pair(code: string): Promise<void>;
  /** Drops the local token without touching the host's record. */
  forget(): void;
  /** Refetches the authoritative snapshot and reopens the event stream. */
  refresh(): Promise<void>;
}

/** At most this many lines of a terminal's history come with one screen read. */
export const REMOTE_TERMINAL_SCREEN_MAX_LINES = 500;

/** One read of another computer's terminal: its screen and the history above it, as plain text. */
export interface RemoteTerminalScreen {
  text: string;
  /** hc read the whole screen; false when it says the text is partial. */
  complete: boolean;
  /** When the host read it. */
  at: string;
}

/** How a phone's live view of another computer's terminal ended (mobile M4). */
export type RemoteTerminalViewEnd =
  /** The terminal's program exited. */
  | { kind: "exited"; exitCode: number }
  /** The host closed the view: access was taken away, the terminal changed size, input went missing, … */
  | { kind: "closed"; reason: string }
  /** The view never opened; `status` is the host's answer when there was one. */
  | { kind: "refused"; status?: number; message: string }
  /** The connection to the host, or the host's to the terminal, dropped. */
  | { kind: "dropped" };

export interface RemoteTerminalHandlers {
  /** The view is attached: draw exactly this grid, which the phone never changes. */
  onReady(grid: { cols: number; rows: number }): void;
  onOutput(data: string): void;
  /** An input got no answer: whether it ran is unknown, and it was not sent again. */
  onUncertain?(): void;
  onEnd(end: RemoteTerminalViewEnd): void;
}

/** One live view: what is typed goes in order, one request at a time; nothing is ever sent twice. */
export interface RemoteTerminalConnection {
  send(data: string): void;
  close(): void;
}

/** What a phone can do with another computer's terminal it was allowed to open. */
export interface RemoteTerminalBridge {
  readScreen(sessionId: string, lines?: number): Promise<RemoteTerminalScreen>;
  /** A live view with typing (mobile M4); absent where the host has none. */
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
  /** Terminal access for one control device; absent from a main without terminals. */
  setDeviceTerminal?(deviceId: string, enabled: boolean): Promise<RemoteAccessState>;
  /** Whether a phone with terminal access may open this other computer's shells. */
  setTerminalMachine?(machineId: string, allowed: boolean): Promise<RemoteAccessState>;
}
