import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseManagedWorktree, type ManagedWorktree } from "../../shared/agent-contract.js";
import { launchOptions, type AgentLaunchOptions } from "../../shared/agent-launch.js";

/** Antigravity ACP chat ids carry this prefix, so a row or a tool id says which runtime owns it. */
export const ANTIGRAVITY_ACP_SESSION_PREFIX = "agy-";
const SESSION_ID = /^agy-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ACP_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const TITLE_LIMIT = 200;
const PATH_LIMIT = 4096;

export function isAntigravityAcpSessionId(value: string): boolean {
  return SESSION_ID.test(value);
}

/** One Antigravity chat as the app keeps it: its folder and the ACP session it resumes. */
export interface AntigravityAcpSessionRecord {
  id: string;
  title: string;
  workspace: string;
  createdAt: string;
  /** When the chat last had a turn, for the rail's order. */
  updatedAt?: string;
  /** The agent's session id, which `session/load` reopens after the process ends. */
  acpSessionId?: string;
  /** The model, effort and mode a new session starts with. */
  launch?: AgentLaunchOptions;
  /** The worktree this app made for the chat; `workspace` is its folder. */
  worktree?: ManagedWorktree;
}

/**
 * The Antigravity ACP chats made in this app, newest first. `agy` keeps the
 * conversation; this file (0600 in userData) is the list of which ones are ours
 * and the ACP id each one resumes.
 */
export class AntigravityAcpSessionStore {
  private readonly filePath: string;
  private sessions: AntigravityAcpSessionRecord[];

  constructor(
    userDataDirectory: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.filePath = path.join(userDataDirectory, "antigravity-acp-sessions.json");
    this.sessions = this.read();
  }

  list(): AntigravityAcpSessionRecord[] {
    return this.sessions.map((session) => ({ ...session }));
  }

  get(sessionId: string): AntigravityAcpSessionRecord | undefined {
    const session = this.sessions.find((candidate) => candidate.id === sessionId);
    return session ? { ...session } : undefined;
  }

  create(input: {
    title: string;
    workspace: string;
    launch?: AgentLaunchOptions;
    worktree?: ManagedWorktree;
  }): AntigravityAcpSessionRecord {
    const launch = launchOptions("antigravity", input.launch);
    const session: AntigravityAcpSessionRecord = {
      id: `${ANTIGRAVITY_ACP_SESSION_PREFIX}${randomUUID()}`,
      title: sessionTitle(input.title),
      workspace: path.resolve(input.workspace),
      createdAt: this.now().toISOString(),
      ...(launch ? { launch } : {}),
      ...(input.worktree ? { worktree: { ...input.worktree } } : {}),
    };
    this.sessions = [session, ...this.sessions];
    this.write();
    return { ...session };
  }

  rename(sessionId: string, title: string): void {
    const session = this.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) throw new Error("Antigravity chat not found");
    session.title = sessionTitle(title);
    this.write();
  }

  /** Records the agent's session id after `session/new`; returns whether it changed. */
  reportSession(sessionId: string, acpSessionId: string): boolean {
    const session = this.sessions.find((candidate) => candidate.id === sessionId);
    if (!session || !ACP_SESSION_ID.test(acpSessionId) || session.acpSessionId === acpSessionId) return false;
    session.acpSessionId = acpSessionId;
    this.write();
    return true;
  }

  /** Notes that the chat had a turn now. */
  touch(sessionId: string, at: Date = this.now()): void {
    const session = this.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) return;
    session.updatedAt = at.toISOString();
    this.write();
  }

  delete(sessionId: string): void {
    const remaining = this.sessions.filter((session) => session.id !== sessionId);
    if (remaining.length === this.sessions.length) return;
    this.sessions = remaining;
    this.write();
  }

  private read(): AntigravityAcpSessionRecord[] {
    try {
      const value = JSON.parse(readFileSync(this.filePath, "utf8")) as { sessions?: unknown };
      return Array.isArray(value?.sessions) ? value.sessions.flatMap(parseRecord) : [];
    } catch {
      return [];
    }
  }

  private write(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify({ sessions: this.sessions }, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporaryPath, 0o600);
    renameSync(temporaryPath, this.filePath);
  }
}

function sessionTitle(value: string): string {
  const title = value.trim().slice(0, TITLE_LIMIT);
  if (!title) throw new Error("Session title cannot be empty");
  return title;
}

function validPath(value: unknown): value is string {
  return typeof value === "string" && path.isAbsolute(value) && value.length <= PATH_LIMIT && !value.includes("\0");
}

function parseRecord(raw: unknown): AntigravityAcpSessionRecord[] {
  if (!raw || typeof raw !== "object") return [];
  const value = raw as Record<string, unknown>;
  if (
    typeof value.id !== "string" ||
    !SESSION_ID.test(value.id) ||
    typeof value.title !== "string" ||
    !value.title.trim() ||
    !validPath(value.workspace) ||
    typeof value.createdAt !== "string"
  )
    return [];
  let launch: AgentLaunchOptions | undefined;
  try {
    launch = launchOptions("antigravity", value.launch);
  } catch {
    launch = undefined;
  }
  const worktree = parseManagedWorktree(value.worktree);
  return [
    {
      id: value.id,
      title: value.title,
      workspace: value.workspace,
      createdAt: value.createdAt,
      ...(typeof value.updatedAt === "string" ? { updatedAt: value.updatedAt } : {}),
      ...(typeof value.acpSessionId === "string" && ACP_SESSION_ID.test(value.acpSessionId) ? { acpSessionId: value.acpSessionId } : {}),
      ...(launch ? { launch } : {}),
      ...(worktree ? { worktree } : {}),
    },
  ];
}
