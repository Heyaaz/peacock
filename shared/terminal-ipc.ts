/**
 * Desktop terminal bridge.
 *
 * The renderer never chooses the program. Main spawns the user's login shell
 * and this channel set only carries bytes, size, and flow control.
 */

import type { AgentKindId, AgentSession, ManagedWorktree, SessionRemovalResult } from "./agent-contract.js";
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

/**
 * Clipboard images a terminal accepts, by MIME type, with the extension their file gets.
 * The agent in the terminal (Claude Code) attaches a pasted image file path as an image.
 */
export const TERMINAL_PASTE_IMAGE_EXTENSIONS: Readonly<Record<string, string>> = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
});

/** The largest clipboard image main writes to disk for a terminal paste. */
export const TERMINAL_PASTE_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

/** Terminal session ids carry this prefix, so a session row says which runtime owns it. */
export const TERMINAL_SESSION_PREFIX = "terminal-";

export function isTerminalSessionId(sessionId: string): boolean {
  return sessionId.startsWith(TERMINAL_SESSION_PREFIX);
}

/**
 * A terminal session as the app stores it. GJC's broker never sees these. The
 * shell behind one runs in herdr-core and outlives the app; when herdr-core is
 * not available it runs in the app instead and lives only while its window does.
 */
export interface TerminalSessionRecord {
  id: string;
  title: string;
  workspace: string;
  createdAt: string;
  /** The agent the session runs. Every terminal session so far is a shell. */
  agentKind?: AgentKindId;
  /** The herdr-core whose terminal this is: an address means something only on its own core. */
  coreId?: string;
  /** The session's terminal on that core (`t7`), while it has one. */
  terminalAddress?: string;
  /** What the agent was started with (model, effort, permission mode). */
  launch?: AgentLaunchOptions;
  /** The agent's own session id (Claude Code's `session_id`), which a new terminal resumes. */
  agentSessionRef?: string;
  /** Where the agent writes that session's transcript, as it last reported. */
  transcriptPath?: string;
  /** The worktree this app made for the session; `workspace` is its folder. */
  worktree?: ManagedWorktree;
  /** When set, this terminal session lives on a paired Doriterm remote machine rather than local herdr-core. */
  machineId?: string;
  /** Display name of the remote machine at creation time. */
  machineName?: string;
  /** Optional command argv to launch on a remote machine (when creating a fresh remote shell/agent). */
  remoteArgv?: string[];
}

/** Whether an agent can be started here, and where it was found. */
export interface AgentAvailability {
  id: AgentKindId;
  name: string;
  installed: boolean;
  /** The executable, as an absolute path. */
  binary?: string;
  version?: string;
  /** Why it cannot be started, for a disabled choice. */
  reason?: string;
  /** The executable is the one the settings name, not one found. */
  configured?: boolean;
}

export interface TerminalSessionCreateInput {
  title: string;
  workspace: string;
  /** The agent the terminal runs; a shell when unset. */
  agentKind?: AgentKindId;
  launch?: AgentLaunchOptions;
  /** `worktree` starts the session in a new worktree of `workspace`'s repository; unset runs in the folder as it is. */
  isolation?: "workspace" | "worktree";
  /** The new worktree's branch; a new `peacock/<id>` branch when unset. */
  worktreeBranch?: string;
  /** When set, opens the session on this paired remote machine instead of local Mac. */
  machineId?: string;
  /** Display name of the target remote machine. */
  machineName?: string;
}

export type TerminalColorScheme = "dark" | "light";

/**
 * The terminal background a CLI should assume. `COLORFGBG` is the long-standing
 * hint terminal applications use to pick a light or dark auto theme.
 */
export function terminalColorEnvironment(
  colorScheme: TerminalColorScheme | undefined,
): Record<string, string> {
  if (!colorScheme) return {};
  return { COLORFGBG: colorScheme === "light" ? "0;15" : "15;0" };
}

/** A mode 2031 color-scheme report: dark = 1, light = 2. */
export function terminalColorSchemeReport(colorScheme: TerminalColorScheme): string {
  return `\x1b[?997;${colorScheme === "dark" ? 1 : 2}n`;
}

/** A DECRPM reply to `CSI ? 2031 $ p`: 1 = set (subscribed), 2 = reset (supported, off). */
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

/**
 * OSC 10/11/12 colour replies for herdr-core's `CoreAttachSession.takeReplies()`,
 * so display facts stay in sync when Peacock's theme changes without a focus cycle.
 */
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
  /** Working directory. Main ignores anything that is not an existing directory. */
  cwd?: string;
  /**
   * A terminal session to attach to. Its shell outlives the view: starting again
   * replays what it printed instead of opening a new one. Main takes the folder
   * from the stored session, not from `cwd`.
   */
  session?: string;
  /** Replaces the session's shell, even a running one, with a fresh one. */
  restart?: boolean;
  cols?: number;
  rows?: number;
  /** The resolved terminal background, for CLI auto themes (COLORFGBG / mode 2031). */
  colorScheme?: TerminalColorScheme;
  /**
   * Pairs this start with the dispose that ends its view. A dispose for the same
   * token wins even when it is processed first. A session's shell sends output
   * only while a view that started it is still there.
   */
  token: number;
}

export interface TerminalSessionInfo {
  id: string;
  /** Directory the shell actually started in. Missing paths fall back to home. */
  cwd: string;
  /** Output so far, for a view attaching to a session shell that was already running. */
  replay?: string;
  /** Set when the session's shell has already exited. */
  exitCode?: number;
  /** Where the shell runs: in herdr-core (kept when the app quits), or in the app (`pty`). */
  backend?: "hc" | "pty";
  /** The shell runs on a paired remote machine, where this computer's file paths mean nothing. */
  remote?: boolean;
  /** Why the shell runs in the app although it should have run in herdr-core. */
  notice?: string;
  /**
   * The terminal's size belongs to its computer (a phone watching another computer's shell): the view draws
   * exactly this grid, shrinking its font or scrolling sideways to fit, and never resizes the terminal.
   */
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
  /**
   * The view lost its connection to the terminal, which may still be running: starting the
   * session again attaches to it. Nothing exited, so `exitCode` means nothing here.
   */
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

/** What a terminal view needs of a bridge: the desktop's own, or a phone's to another computer's terminal. */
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
  /** Asks the user, in the host's own dialog, before the session and its shell go away. */
  confirmSessionRemoval(sessionId: string): Promise<boolean>;
  /** Resolves what became of the session's worktree when the user asked for it to go too. */
  deleteSession(sessionId: string): Promise<SessionRemovalResult | void>;
  /** Ends every terminal session's shell that keeps running in herdr-core; resolves how many. */
  killBackground(): Promise<number>;
  /** The terminal agents and whether each can be started here. */
  listAgents(): Promise<AgentAvailability[]>;
  /** The local path of a file the user dropped on the view, or "" when it has none (a pasted blob, say). */
  pathForFile(file: File): string;
  /**
   * Saves a clipboard image to a temporary file and resolves its absolute path. Main accepts
   * only the types in {@link TERMINAL_PASTE_IMAGE_EXTENSIONS} and up to {@link TERMINAL_PASTE_IMAGE_MAX_BYTES}.
   */
  savePastedImage(mimeType: string, data: ArrayBuffer): Promise<string>;
  onOutput(listener: (event: TerminalOutputEvent) => void): () => void;
  onExit(listener: (event: TerminalExitEvent) => void): () => void;
  onAttention?(listener: (event: TerminalAttentionEvent) => void): () => void;
}
