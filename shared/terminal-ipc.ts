
import type { AgentKindId, AgentSession, ManagedWorktree, SessionRemovalResult, SessionStatus } from "./agent-contract.js";
import type { AgentLaunchOptions } from "./agent-launch.js";

export const TERMINAL_IPC = {
  start: "agent-control:terminal:start",
  input: "agent-control:terminal:input",
  resize: "agent-control:terminal:resize",
  pause: "agent-control:terminal:pause",
  dispose: "agent-control:terminal:dispose",
  output: "agent-control:terminal:output",
  exit: "agent-control:terminal:exit",
  attention: "agent-control:terminal:attention",
  listSessions: "agent-control:terminal:list-sessions",
  createSession: "agent-control:terminal:create-session",
  renameSession: "agent-control:terminal:rename-session",
  confirmSessionRemoval: "agent-control:terminal:confirm-session-removal",
  deleteSession: "agent-control:terminal:delete-session",
  killBackground: "agent-control:terminal:kill-background",
  listAgents: "agent-control:terminal:list-agents",
  savePastedImage: "agent-control:terminal:save-pasted-image",
} as const;

export const TERMINAL_PASTE_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
});

export const TERMINAL_PASTE_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

export const TERMINAL_SESSION_PREFIX = "terminal-";

export function isTerminalSessionId(sessionId: string): boolean {
  return sessionId.startsWith(TERMINAL_SESSION_PREFIX);
}

export interface TerminalSessionRecord {
  id: string;
  title: string;
  workspace: string;
  createdAt: string;
  agentKind?: AgentKindId;
  coreId?: string;
  terminalAddress?: string;
  launch?: AgentLaunchOptions;
  agentSessionRef?: string;
  transcriptPath?: string;
  agentStatus?: SessionStatus;
  worktree?: ManagedWorktree;
  /** When set, this terminal session lives on a paired Doriterm remote machine rather than local herdr-core. */
  machineId?: string;
  machineName?: string;
  remoteArgv?: string[];
}

export interface AgentAvailability {
  id: AgentKindId;
  name: string;
  installed: boolean;
  binary?: string;
  version?: string;
  reason?: string;
  configured?: boolean;
}

export interface TerminalSessionCreateInput {
  title: string;
  workspace: string;
  agentKind?: AgentKindId;
  launch?: AgentLaunchOptions;
  isolation?: "workspace" | "worktree";
  worktreeBranch?: string;
  machineId?: string;
  machineName?: string;
}

export type TerminalColorScheme = "dark" | "light";

export function terminalColorEnvironment(
  colorScheme: TerminalColorScheme | undefined,
): Record<string, string> {
  if (!colorScheme) return {};
  return { COLORFGBG: colorScheme === "light" ? "0;15" : "15;0" };
}

export function terminalColorSchemeReport(colorScheme: TerminalColorScheme): string {
  return `\x1b[?997;${colorScheme === "dark" ? 1 : 2}n`;
}

export function terminalColorSchemeModeReply(enabled: boolean): string {
  return `\x1b[?2031;${enabled ? 1 : 2}$y`;
}

function oscHexToRgb(hex: string): string | undefined {
  const match = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu.exec(hex.trim());
  if (!match) return undefined;
  const r = match[1]!.toLowerCase();
  const g = match[2]!.toLowerCase();
  const b = match[3]!.toLowerCase();
  return `rgb:${r}${r}/${g}${g}/${b}${b}`;
}

export function terminalDisplayColorReport(colors: {
  foreground: string;
  background: string;
  cursor?: string;
}): string {
  let out = "";
  const fg = oscHexToRgb(colors.foreground);
  if (fg) out += `\x1b]10;${fg}\x1b\\`;
  const bg = oscHexToRgb(colors.background);
  if (bg) out += `\x1b]11;${bg}\x1b\\`;
  const cursor = colors.cursor ? oscHexToRgb(colors.cursor) : undefined;
  if (cursor) out += `\x1b]12;${cursor}\x1b\\`;
  return out;
}

export interface TerminalStartRequest {
  cwd?: string;
  session?: string;
  restart?: boolean;
  cols?: number;
  rows?: number;
  colorScheme?: TerminalColorScheme;
  token: number;
}

export interface TerminalSessionInfo {
  id: string;
  cwd: string;
  replay?: string;
  exitCode?: number;
  backend?: "hc" | "pty";
  remote?: boolean;
  notice?: string;
  grid?: { cols: number; rows: number };
}

export interface TerminalOutputEvent {
  id: string;
  data: string;
}

export interface TerminalExitEvent {
  id: string;
  exitCode: number;
  signal?: number;
  disconnected?: boolean;
}

export interface TerminalAttentionEvent {
  id: string;
  sessionId?: string;
  state: "needs_you" | "working" | "done" | "idle";
  msg?: string;
  title?: string;
  app?: string;
}

export type TerminalViewBridge = Pick<
  TerminalDesktopBridge,
  "start" | "write" | "resize" | "setPaused" | "dispose" | "onOutput" | "onExit" | "onAttention" | "pathForFile" | "savePastedImage"
>;

export interface TerminalDesktopBridge {
  start(request: TerminalStartRequest): Promise<TerminalSessionInfo>;
  write(id: string, data: string): void;
  resize(id: string, cols: number, rows: number): void;
  setPaused(id: string, paused: boolean): void;
  dispose(token: number): Promise<void>;
  listSessions(): Promise<AgentSession[]>;
  createSession(input: TerminalSessionCreateInput): Promise<AgentSession>;
  renameSession(sessionId: string, title: string): Promise<void>;
  confirmSessionRemoval(sessionId: string): Promise<boolean>;
  deleteSession(sessionId: string): Promise<SessionRemovalResult | void>;
  killBackground(): Promise<number>;
  listAgents(): Promise<AgentAvailability[]>;
  pathForFile(file: File): string;
  savePastedImage(mimeType: string, data: ArrayBuffer): Promise<string>;
  onOutput(listener: (event: TerminalOutputEvent) => void): () => void;
  onExit(listener: (event: TerminalExitEvent) => void): () => void;
  onAttention?(listener: (event: TerminalAttentionEvent) => void): () => void;
}
