import {
  parseManagedWorktree,
  parseSessionWorkLink,
  type ManagedWorktree,
  type SessionWorkLink,
} from "../../shared/agent-contract";
import { launchOptions, type AgentLaunchOptions } from "../../shared/agent-launch";
import { safeModelPreset } from "../../shared/parallel-run";
import { isGjcAgentRole } from "../../shared/model-settings";
import { nativeStoreRead, nativeStoreWrite } from "./native-bridge";
import { resolvePosixPath } from "./native-session-worktree";

export const ANTIGRAVITY_ACP_SESSION_PREFIX = "agy-";
export const GJC_ACP_SESSION_PREFIX = "gjc-";
const AGY_SESSION_ID = /^agy-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const GJC_SESSION_ID = /^gjc-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const ACP_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/u;
const TITLE_LIMIT = 200;
const PATH_LIMIT = 4096;
export const ANTIGRAVITY_ACP_STORE = "antigravity-acp-sessions.json";
export const GJC_ACP_STORE = "gjc-acp-sessions.json";

export interface NativeAcpStoreConfig {
  storeFile: string;
  prefix: string;
  agentKind: "antigravity" | "gjc";
  label: string;
}

export const ANTIGRAVITY_ACP_STORE_CONFIG: NativeAcpStoreConfig = {
  storeFile: ANTIGRAVITY_ACP_STORE,
  prefix: ANTIGRAVITY_ACP_SESSION_PREFIX,
  agentKind: "antigravity",
  label: "Antigravity",
};

export const GJC_ACP_STORE_CONFIG: NativeAcpStoreConfig = {
  storeFile: GJC_ACP_STORE,
  prefix: GJC_ACP_SESSION_PREFIX,
  agentKind: "gjc",
  label: "GJC",
};

export function isAntigravityAcpSessionId(value: string): boolean {
  return AGY_SESSION_ID.test(value);
}

export function isGjcAcpSessionId(value: string): boolean {
  return GJC_SESSION_ID.test(value);
}

export interface AntigravityAcpSessionRecord {
  id: string;
  title: string;
  workspace: string;
  createdAt: string;
  updatedAt?: string;
  acpSessionId?: string;
  parentId?: string;
  launch?: AgentLaunchOptions;
  worktree?: ManagedWorktree;
  workLink?: SessionWorkLink;
  modelPreset?: string;
  roleModels?: Record<string, string>;
  delegationAccess?: "read" | "write";
  orchestrator?: boolean;
}

export interface NativeAcpStoreIo {
  read(name: string): Promise<string | null>;
  write(name: string, content: string): Promise<void>;
}

export class NativeAcpSessionStore {
  private sessions: AntigravityAcpSessionRecord[] = [];
  private loaded = false;
  private readFailed = false;
  private chain: Promise<void> = Promise.resolve();
  private readonly io: NativeAcpStoreIo;
  private readonly now: () => Date;
  private readonly config: NativeAcpStoreConfig;
  private readonly idPattern: RegExp;

  constructor(
    io: NativeAcpStoreIo = { read: nativeStoreRead, write: nativeStoreWrite },
    now: () => Date = () => new Date(),
    config: NativeAcpStoreConfig = ANTIGRAVITY_ACP_STORE_CONFIG,
  ) {
    this.io = io;
    this.now = now;
    this.config = config;
    this.idPattern = new RegExp(
      `^${config.prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
      "u",
    );
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    let raw: string | null;
    try {
      raw = await this.io.read(this.config.storeFile);
    } catch (error) {
      this.readFailed = true;
      throw error;
    }
    this.readFailed = false;
    try {
      const value = raw ? (JSON.parse(raw) as { sessions?: unknown }) : undefined;
      this.sessions = Array.isArray(value?.sessions)
        ? value.sessions.flatMap((entry) => parseRecord(entry, this.idPattern, this.config.agentKind))
        : [];
    } catch {
      this.sessions = [];
    }
    this.loaded = true;
  }

  flushed(): Promise<void> {
    return this.chain;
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
    acpSessionId?: string;
    parentId?: string;
    launch?: AgentLaunchOptions;
    worktree?: ManagedWorktree;
    workLink?: SessionWorkLink;
    modelPreset?: string;
    roleModels?: Record<string, string>;
    delegationAccess?: "read" | "write";
    orchestrator?: boolean;
  }): AntigravityAcpSessionRecord {
    if (!this.loaded || this.readFailed)
      throw new Error(`${this.config.label} chats have not been loaded; refusing to overwrite them`);
    const launch = launchOptions(this.config.agentKind, input.launch);
    const acpSessionId =
      typeof input.acpSessionId === "string" && ACP_SESSION_ID.test(input.acpSessionId)
        ? input.acpSessionId
        : undefined;
    const parentId =
      typeof input.parentId === "string" && this.idPattern.test(input.parentId)
        ? input.parentId
        : undefined;
    const modelPreset =
      typeof input.modelPreset === "string" && safeModelPreset(input.modelPreset)
        ? input.modelPreset.trim()
        : undefined;
    const session: AntigravityAcpSessionRecord = {
      id: `${this.config.prefix}${crypto.randomUUID()}`,
      title: sessionTitle(input.title),
      workspace: resolvePosixPath(input.workspace),
      createdAt: this.now().toISOString(),
      ...(acpSessionId ? { acpSessionId } : {}),
      ...(parentId ? { parentId } : {}),
      ...(launch ? { launch } : {}),
      ...(input.worktree ? { worktree: { ...input.worktree } } : {}),
      ...(input.workLink ? { workLink: { ...input.workLink } } : {}),
      ...(modelPreset ? { modelPreset } : {}),
      ...(input.roleModels ? { roleModels: { ...input.roleModels } } : {}),
      ...(input.delegationAccess ? { delegationAccess: input.delegationAccess } : {}),
      ...(input.orchestrator === true && !input.delegationAccess ? { orchestrator: true } : {}),
    };
    this.sessions = [session, ...this.sessions];
    this.write();
    return { ...session };
  }

  rename(sessionId: string, title: string): void {
    const session = this.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) throw new Error(`${this.config.label} chat not found`);
    session.title = sessionTitle(title);
    this.write();
  }

  reportSession(sessionId: string, acpSessionId: string): boolean {
    const session = this.sessions.find((candidate) => candidate.id === sessionId);
    if (!session || !ACP_SESSION_ID.test(acpSessionId) || session.acpSessionId === acpSessionId) return false;
    session.acpSessionId = acpSessionId;
    this.write();
    return true;
  }

  setRoleModels(sessionId: string, roleModels: Record<string, string>): void {
    const session = this.sessions.find((candidate) => candidate.id === sessionId);
    if (!session) return;
    if (Object.keys(roleModels).length > 0) session.roleModels = { ...roleModels };
    else delete session.roleModels;
    this.write();
  }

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

  private write(): void {
    if (!this.loaded || this.readFailed) return;
    const snapshot = JSON.stringify({ sessions: this.sessions }, null, 2);
    this.chain = this.chain
      .then(() => this.io.write(this.config.storeFile, `${snapshot}\n`))
      .catch((error: unknown) => console.error(`Failed to persist ${this.config.label} chats`, error));
  }
}

function sessionTitle(value: string): string {
  const title = value.trim().slice(0, TITLE_LIMIT);
  if (!title) throw new Error("Session title cannot be empty");
  return title;
}

function validPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && value.length <= PATH_LIMIT && !value.includes("\0");
}

function parseRoleModels(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(
    (entry): entry is [string, string] => isGjcAgentRole(entry[0]) && typeof entry[1] === "string" && /^[^\s/]+\/\S{1,400}$/u.test(entry[1]),
  );
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function parseRecord(
  raw: unknown,
  idPattern: RegExp,
  agentKind: "antigravity" | "gjc",
): AntigravityAcpSessionRecord[] {
  if (!raw || typeof raw !== "object") return [];
  const value = raw as Record<string, unknown>;
  if (
    typeof value.id !== "string" ||
    !idPattern.test(value.id) ||
    typeof value.title !== "string" ||
    !value.title.trim() ||
    !validPath(value.workspace) ||
    typeof value.createdAt !== "string"
  )
    return [];
  let launch: AgentLaunchOptions | undefined;
  try {
    launch = launchOptions(agentKind, value.launch);
  } catch {
    launch = undefined;
  }
  const worktree = parseManagedWorktree(value.worktree);
  const workLink = parseSessionWorkLink(value.workLink);
  const modelPreset = safeModelPreset(value.modelPreset) ? value.modelPreset.trim() : undefined;
  const roleModels = agentKind === "gjc" ? parseRoleModels(value.roleModels) : undefined;
  const delegationAccess =
    value.delegationAccess === undefined ? undefined : value.delegationAccess === "write" ? "write" : "read";
  return [
    {
      id: value.id,
      title: value.title,
      workspace: value.workspace,
      createdAt: value.createdAt,
      ...(typeof value.updatedAt === "string" ? { updatedAt: value.updatedAt } : {}),
      ...(typeof value.acpSessionId === "string" && ACP_SESSION_ID.test(value.acpSessionId)
        ? { acpSessionId: value.acpSessionId }
        : {}),
      ...(typeof value.parentId === "string" && idPattern.test(value.parentId)
        ? { parentId: value.parentId }
        : {}),
      ...(launch ? { launch } : {}),
      ...(worktree ? { worktree } : {}),
      ...(workLink ? { workLink } : {}),
      ...(modelPreset ? { modelPreset } : {}),
      ...(roleModels ? { roleModels } : {}),
      ...(delegationAccess ? { delegationAccess } : {}),
      ...(value.orchestrator === true && !delegationAccess ? { orchestrator: true } : {}),
    },
  ];
}
