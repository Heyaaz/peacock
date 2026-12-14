import type { AgentCommand, AgentEvent, AgentSession } from "../shared/agent-contract.js";
import { sdkSlashCommandsForOperations, skillsDisabledByConfig } from "./gjc-sdk-foundation.js";

export const COMMAND_REFRESH_RETRY_BASE_MS = 1_000;

export const COMMAND_REFRESH_RETRY_MAX_MS = 30_000;

export const SESSION_CONTEXT_REFRESH_TTL_MS = 15_000;

export function commandPublicationKey(commands: readonly AgentCommand[]): string {
  return commands
    .map(
      (command) =>
        `${command.name}\0${command.description}\0${command.hint ?? ""}`,
    )
    .join("\n");
}

export interface CommandPaletteHost {
  readonly commandRefreshes: Map<string, Promise<void>>;
  readonly sessionAdvertisedCommands: Map<string, AgentCommand[]>;
  readonly sessionDiscoveredCommands: Map<string, AgentCommand[]>;
  readonly sessionCommands: Map<string, AgentCommand[]>;
  readonly disposed: boolean;
  readonly sessions: Map<string, AgentSession>;
  readonly commandRefreshTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly commandRefreshAttempts: Map<string, number>;
  querySessionItems(
    sessionId: string,
    query: string,
    input?: Record<string, unknown>,
    options?: { strict?: boolean },
  ): Promise<unknown[]>;
  readonly sessionSdkOperations: Map<string, Set<string>>;
  readonly publishedCommandKeys: Map<string, string>;
  readonly emitEvent: (event: AgentEvent) => void;
  readonly sessionContextRefreshes: Map<string, Promise<void>>;
  readonly sessionContextRefreshedAt: Map<string, number>;
  refreshSdkCommands(sessionId: string, advertised?: AgentCommand[]): Promise<void>;
  readTodoRecords(sessionId: string): Promise<unknown[] | undefined>;
}

export function refreshSdkCommands(
  host: CommandPaletteHost,
  sessionId: string,
  advertised?: AgentCommand[],
): Promise<void> {
  if (advertised) return rebuildSdkCommands(host, sessionId, advertised);
  const inFlight = host.commandRefreshes.get(sessionId);
  if (inFlight) return inFlight;
  const refresh = rebuildSdkCommands(host, sessionId).finally(() => {
    if (host.commandRefreshes.get(sessionId) === refresh)
      host.commandRefreshes.delete(sessionId);
  });
  host.commandRefreshes.set(sessionId, refresh);
  return refresh;
}

async function rebuildSdkCommands(
  host: CommandPaletteHost,
  sessionId: string,
  advertised?: AgentCommand[],
): Promise<void> {
  if (advertised) host.sessionAdvertisedCommands.set(sessionId, advertised);
  let operations: Set<string>;
  try {
    operations = await sdkOperations(host, sessionId, { strict: true });
  } catch {
    scheduleCommandRefreshRetry(host, sessionId);
    return;
  }
  const authoritative = host.sessionAdvertisedCommands.get(sessionId);
  let discovered: AgentCommand[] | undefined;
  if (authoritative === undefined) {
    try {
      discovered = await discoverDynamicCommands(host, sessionId, operations);
    } catch {
      scheduleCommandRefreshRetry(host, sessionId);
      return;
    }
  }
  if (discovered) host.sessionDiscoveredCommands.set(sessionId, discovered);
  else host.sessionDiscoveredCommands.delete(sessionId);
  if (
    operations.size === 0 &&
    authoritative === undefined &&
    discovered === undefined
  ) {
    clearCommandRefreshRetry(host, sessionId);
    if (!host.sessionCommands.has(sessionId)) {
      host.sessionCommands.set(sessionId, []);
      publishSessionCommands(host, sessionId, []);
    }
    return;
  }
  const commands = [
    ...new Map(
      [
        ...sdkSlashCommandsForOperations([...operations]),
        ...(discovered ?? []),
        ...(authoritative ?? []),
      ].map((command) => [command.name, command]),
    ).values(),
  ];
  host.sessionCommands.set(sessionId, commands);
  clearCommandRefreshRetry(host, sessionId);
  publishSessionCommands(host, sessionId, commands);
}

function scheduleCommandRefreshRetry(host: CommandPaletteHost, sessionId: string): void {
  if (
    host.disposed ||
    !host.sessions.has(sessionId) ||
    host.commandRefreshTimers.has(sessionId)
  )
    return;
  const attempt = host.commandRefreshAttempts.get(sessionId) ?? 0;
  const delay = Math.min(
    COMMAND_REFRESH_RETRY_MAX_MS,
    COMMAND_REFRESH_RETRY_BASE_MS * 2 ** attempt,
  );
  host.commandRefreshAttempts.set(sessionId, attempt + 1);
  const timer = setTimeout(() => {
    host.commandRefreshTimers.delete(sessionId);
    if (host.disposed || !host.sessions.has(sessionId)) return;
    void refreshSdkCommands(host, sessionId);
  }, delay);
  host.commandRefreshTimers.set(sessionId, timer);
}

export function clearCommandRefreshRetry(host: CommandPaletteHost, sessionId: string): void {
  const timer = host.commandRefreshTimers.get(sessionId);
  if (timer) clearTimeout(timer);
  host.commandRefreshTimers.delete(sessionId);
  host.commandRefreshAttempts.delete(sessionId);
}

async function discoverDynamicCommands(
  host: CommandPaletteHost,
  sessionId: string,
  operations: ReadonlySet<string>,
): Promise<AgentCommand[] | undefined> {
  if (!operations.has("skill.list/state")) return undefined;
  const [skills, config] = await Promise.all([
    host.querySessionItems(sessionId, "skill.list/state", {}, { strict: true }),
    operations.has("config.list/get")
      ? host.querySessionItems(
          sessionId,
          "config.list/get",
          {},
          { strict: true },
        )
      : Promise.resolve([]),
  ]);
  if (skillsDisabledByConfig(config)) return [];
  const commands = new Map<string, AgentCommand>();
  for (const row of skills) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const skill = row as Record<string, unknown>;
    const name = typeof skill.name === "string" ? skill.name.trim() : "";
    if (!name) continue;
    if (
      skill.hide === true ||
      skill.hidden === true ||
      skill.enabled === false ||
      skill.visible === false
    )
      continue;
    const commandName = `skill:${name}`;
    if (commands.has(commandName)) continue;
    const description =
      typeof skill.description === "string" ? skill.description : "";
    commands.set(commandName, {
      name: commandName,
      description: description || `Run the ${name} skill`,
      hint: "[instructions]",
    });
  }
  return [...commands.values()];
}

export async function sdkOperations(
  host: CommandPaletteHost,
  sessionId: string,
  options?: { strict?: boolean },
): Promise<Set<string>> {
  const cached = host.sessionSdkOperations.get(sessionId);
  if (cached) return cached;
  const rows = await host.querySessionItems(
    sessionId,
    "runtime.capabilities",
    {},
    options?.strict ? { strict: true } : undefined,
  );
  const operations = new Set(
    rows.flatMap((row) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) return [];
      const value = row as Record<string, unknown>;
      return [value.operations, value.secureLocalOperations].flatMap(
        (advertised) =>
          Array.isArray(advertised)
            ? advertised.filter(
                (operation): operation is string =>
                  typeof operation === "string",
              )
            : [],
      );
    }),
  );
  if (operations.size > 0) host.sessionSdkOperations.set(sessionId, operations);
  return operations;
}

export function publishSessionCommands(
  host: CommandPaletteHost,
  sessionId: string,
  commands: readonly AgentCommand[],
): void {
  const key = commandPublicationKey(commands);
  if (host.publishedCommandKeys.get(sessionId) === key) return;
  host.publishedCommandKeys.set(sessionId, key);
  host.emitEvent({
    type: "session.commands",
    sessionId,
    commands: commands.map((command) => ({ ...command })),
  });
}

export async function refreshSessionContext(host: CommandPaletteHost, sessionId: string): Promise<void> {
  const commands = host.sessionCommands.get(sessionId);
  if (commands) publishSessionCommands(host, sessionId, commands);
  const refreshedAt = host.sessionContextRefreshedAt.get(sessionId);
  const fresh =
    refreshedAt !== undefined &&
    Date.now() - refreshedAt < SESSION_CONTEXT_REFRESH_TTL_MS;
  const inFlight = host.sessionContextRefreshes.get(sessionId);
  if (inFlight) await inFlight;
  else if (!fresh) await startSessionContextRefresh(host, sessionId);
  if (!host.sessionCommands.has(sessionId) && host.commandRefreshTimers.has(sessionId))
    throw new Error("GJC에서 명령 목록을 받지 못했습니다.");
}

function startSessionContextRefresh(host: CommandPaletteHost, sessionId: string): Promise<void> {
  const refresh = (async () => {
    await Promise.all([
      host.refreshSdkCommands(sessionId),
      host.readTodoRecords(sessionId),
    ]);
    host.sessionContextRefreshedAt.set(sessionId, Date.now());
  })().finally(() => {
    if (host.sessionContextRefreshes.get(sessionId) === refresh)
      host.sessionContextRefreshes.delete(sessionId);
  });
  host.sessionContextRefreshes.set(sessionId, refresh);
  return refresh;
}
