import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import {
  isAgentKindId,
  projectPathOf,
  type AgentConfigOption,
  type AgentEvent,
  type AgentKindId,
  type AgentSession,
  type CreateSessionInput,
} from "../../shared/agent-contract.js";
import {
  REMOTE_SESSION_TITLE_LIMIT,
  remoteConfigKind,
  type RemoteSessionRoot,
} from "../../shared/remote-mobile.js";
import { toRemoteSession } from "../../shared/remote-protocol.js";
import { broadFolders, isBroadWorkspace } from "../workspace-scope.js";
import type { RemoteOperationsHost } from "./operations.js";

/**
 * Session management from a phone (design M5): new sessions, titles, model and effort.
 *
 * A phone's request is never handed to the host as it came. A new session is rebuilt from the
 * few fields a phone may choose, in a folder the host itself lists; a title is cleaned and cut;
 * a setting must be a model or an effort the host already offered for that session. What the
 * desktop's new-session dialog can do besides (worktrees, branches, launch options, a shell) stays
 * on the desktop, where the person can see what it starts.
 */

/** New sessions one device may start a minute. */
export const REMOTE_SESSION_CREATIONS_PER_MINUTE = 5;
/** Sessions working at once (starting, running, or waiting on the person) past which a phone starts no more. */
export const REMOTE_ACTIVE_SESSION_LIMIT = 16;

/**
 * The runtimes a phone may start, and the agent each one runs. A herdr session must name its agent:
 * a herdr session without one is a shell, which a phone may neither see nor start (design §5.7).
 */
const RUNTIME_AGENTS: Readonly<Record<string, readonly AgentKindId[]>> = {
  gjc: ["gjc"],
  "omp-rpc": ["omp"],
  "antigravity-acp": ["antigravity"],
  herdr: ["claude", "omp", "codex", "antigravity"],
};

/** A model profile id as GJC and the agents name one: no spaces, no control characters. */
const MODEL_PRESET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,127}$/u;

// Line breaks, tabs and other control characters, and the marks that reorder text on screen.
const UNSAFE_TITLE_CHARACTERS = /[\p{Cc}\u2028\u2029\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]+/gu;

/**
 * A title as a phone may set it: on one line, without characters that hide or reorder the text,
 * and no longer than the limit. Undefined when nothing is left.
 */
export function remoteSessionTitle(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new Error("Session title must be text");
  const cleaned = value.replace(UNSAFE_TITLE_CHARACTERS, " ").replace(/\s+/gu, " ").trim();
  if (!cleaned) return undefined;
  return Array.from(cleaned).slice(0, REMOTE_SESSION_TITLE_LIMIT).join("").trimEnd();
}

/**
 * The folders a phone may start a session in: the project roots of this Mac's own sessions that
 * a phone can see.
 *
 * Each is resolved through symlinks and kept only while it is a folder. A shell's folder is not
 * offered (its row is not the phone's to see), nor another machine's, nor a folder that holds a
 * person's whole life (home, Documents, Desktop, Downloads, the disk's root): the desktop warns
 * before starting there, and a phone has no such warning.
 */
export async function allowedSessionRoots(
  host: Pick<RemoteOperationsHost, "listSessions" | "hiddenFromRemote">,
  projectRoot?: (workspace: string) => Promise<string>,
): Promise<RemoteSessionRoot[]> {
  const workspaces = new Set<string>();
  for (const session of await host.listSessions()) {
    if (session.machineId || host.hiddenFromRemote?.(session.id)) continue;
    const workspace = projectPathOf(session);
    if (workspace && path.isAbsolute(workspace)) workspaces.add(workspace);
  }
  const broad = broadFolders(homedir());
  const roots = new Map<string, RemoteSessionRoot>();
  await Promise.all(
    [...workspaces].map(async (workspace) => {
      const root = projectRoot ? await projectRoot(workspace).catch(() => workspace) : workspace;
      const real = await realpath(root).catch(() => undefined);
      if (!real || isBroadWorkspace(real, broad)) return;
      const info = await stat(real).catch(() => undefined);
      if (!info?.isDirectory()) return;
      roots.set(real, { root: real, name: path.basename(real) || real });
    }),
  );
  return [...roots.values()].sort(
    (left, right) => left.name.localeCompare(right.name) || left.root.localeCompare(right.root),
  );
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} is required`);
  return value as Record<string, unknown>;
}

/**
 * A new session's input, rebuilt from a phone's request.
 *
 * Only the title, folder, runtime, agent and (for GJC) model profile are read; everything else
 * the desktop's input can carry is dropped. The folder must be one of `roots` once resolved, the
 * root itself and not a folder inside it, and the session starts in the root as the host knows it.
 */
export async function remoteCreateSessionInput(
  body: unknown,
  roots: readonly RemoteSessionRoot[],
): Promise<CreateSessionInput> {
  const input = record(record(body, "Session input").input, "Session input");
  const runtime = input.runtime ?? "gjc";
  if (typeof runtime !== "string" || !Object.hasOwn(RUNTIME_AGENTS, runtime))
    throw new Error("This kind of session cannot be started from a remote device");
  const agents = RUNTIME_AGENTS[runtime]!;
  const requested = input.agentKind;
  if (requested !== undefined && !isAgentKindId(requested)) throw new Error("Agent is invalid");
  // a herdr session names its agent itself; the chat runtimes have exactly one
  const agentKind = requested ?? (runtime === "herdr" ? undefined : agents[0]);
  if (!agentKind || !agents.includes(agentKind))
    throw new Error("This agent cannot be started from a remote device");
  const workspace = input.workspace;
  if (typeof workspace !== "string" || !path.isAbsolute(workspace) || /[\0\r\n]/u.test(workspace))
    throw new Error("Choose one of the project folders the host offers");
  const real = await realpath(workspace).catch(() => undefined);
  const root = real === undefined ? undefined : roots.find((candidate) => candidate.root === real);
  if (!root) throw new Error("Choose one of the project folders the host offers");
  const title = remoteSessionTitle(input.title);
  const modelPreset = input.modelPreset;
  if (modelPreset !== undefined && (typeof modelPreset !== "string" || !MODEL_PRESET_PATTERN.test(modelPreset)))
    throw new Error("Model profile is invalid");
  return {
    runtime: runtime as CreateSessionInput["runtime"],
    workspace: root.root,
    isolation: "workspace",
    ...(title ? { title } : {}),
    ...(agentKind !== "gjc" ? { agentKind } : {}),
    ...(runtime === "gjc" && modelPreset ? { modelPreset } : {}),
  };
}

/** Why a phone's new session was not started: its device has started its share this minute. */
export const REMOTE_CREATION_RATE_MESSAGE = "Too many new sessions; wait a minute";

/**
 * Starts a session a phone asked for, once the host has room for it.
 *
 * `admit` books the start against the device's rate. It is asked last, once the folder, the agent
 * and the host's room have passed, so a request the host refuses anyway costs the device nothing.
 */
export async function createRemoteSession(
  host: RemoteOperationsHost,
  body: unknown,
  projectRoot?: (workspace: string) => Promise<string>,
  admit?: () => boolean,
): Promise<AgentSession> {
  if (!host.createSession) throw new Error("This host does not create sessions for remote devices");
  const sessions = (await host.listSessions()).filter((session) => !host.hiddenFromRemote?.(session.id));
  const working = sessions.filter(
    (session) => session.status === "starting" || session.status === "running" || session.status === "waiting",
  ).length;
  if (working >= REMOTE_ACTIVE_SESSION_LIMIT)
    throw new Error("Too many sessions are working on the host; wait for one to finish");
  const input = await remoteCreateSessionInput(body, await allowedSessionRoots(host, projectRoot));
  if (admit && !admit()) throw new Error(REMOTE_CREATION_RATE_MESSAGE);
  const created = await host.createSession(input);
  // Nothing above can start a shell; should a runtime make one anyway, its row stays on the desktop.
  if (host.hiddenFromRemote?.(created.id))
    throw new Error("This session is not available on remote devices");
  return toRemoteSession(created);
}

/** A rename a phone asked for: the title it may set, never an empty one. */
export function remoteRenameTitle(body: unknown): string {
  const title = remoteSessionTitle(record(body, "Session title").title);
  if (!title) throw new Error("Session title is required");
  return title;
}

/**
 * A model or effort change a phone asked for, checked against what the host offered.
 *
 * `options` is the session's last configuration the host published. The change must name one of
 * its model or effort lists, and pick a value from that list: a mode, a switch, or a value the host
 * never offered is refused, and so is any change before the host has offered anything.
 */
export function remoteConfigChange(
  body: unknown,
  options: readonly AgentConfigOption[] | undefined,
): { configId: string; value: string } {
  const change = record(body, "Setting");
  const { configId, value } = change;
  if (typeof configId !== "string" || !configId || typeof value !== "string" || !value)
    throw new Error("Setting and value are required");
  if (!options?.length) throw new Error("The host has not offered settings for this session yet");
  const option = options.find((candidate) => candidate.id === configId);
  if (!option || remoteConfigKind(option) === undefined)
    throw new Error("Only the model and effort can be changed from a remote device");
  if (!option.options?.some((choice) => choice.value === value))
    throw new Error("The host did not offer that value");
  return { configId, value };
}

/** Session configurations kept for remote model and effort changes; the least recently published go first. */
const MAX_SESSION_CONFIGS = 512;

/**
 * Each session's last configuration as the host published it (design M5). A phone's model or effort
 * change must pick from it, and a phone that connected after it was published reads it from here.
 *
 * It belongs to what outlives the listener (RemoteAccessService): GJC publishes a session's
 * configuration when the session opens and not again on a context refresh, so a listener started, or
 * moved to another port, after that would otherwise know none and refuse every change.
 */
export class RemoteSessionConfigs {
  private readonly configs = new Map<string, AgentConfigOption[]>();

  /** Keeps a published configuration, bounded, and forgets a deleted session's. */
  remember(event: AgentEvent): void {
    if (event.type === "session.deleted") {
      this.configs.delete(event.sessionId);
      return;
    }
    if (event.type !== "session.config") return;
    this.configs.delete(event.sessionId);
    this.configs.set(event.sessionId, event.options);
    while (this.configs.size > MAX_SESSION_CONFIGS) {
      const oldest = this.configs.keys().next();
      if (oldest.done) break;
      this.configs.delete(oldest.value);
    }
  }

  get(sessionId: string): readonly AgentConfigOption[] | undefined {
    return this.configs.get(sessionId);
  }
}

/**
 * How many sessions each device started within the last minute.
 *
 * Kept by the server, in memory: a restart forgets it, which costs at most one more minute's worth.
 */
export class RemoteCreationLimiter {
  private readonly booked = new Map<string, number[]>();

  constructor(
    private readonly limit = REMOTE_SESSION_CREATIONS_PER_MINUTE,
    private readonly windowMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Books one creation for the device, or false when it is over its rate. */
  book(deviceId: string): boolean {
    const at = this.now();
    for (const [device, times] of this.booked)
      if (!times.some((time) => at - time < this.windowMs)) this.booked.delete(device);
    const recent = (this.booked.get(deviceId) ?? []).filter((time) => at - time < this.windowMs);
    if (recent.length >= this.limit) {
      this.booked.set(deviceId, recent);
      return false;
    }
    recent.push(at);
    this.booked.set(deviceId, recent);
    return true;
  }
}
