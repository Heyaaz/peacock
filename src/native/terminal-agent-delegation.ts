import { parseManagedWorktree, type SessionDelegation } from "../../shared/agent-contract";
import { launchArgs, type AgentLaunchOptions } from "../../shared/agent-launch";
import { delegationPermission, type DelegationAccess } from "../../shared/delegation";
import type { TerminalSessionRecord } from "../../shared/terminal-ipc";

export interface TerminalSessionDelegationFields {
  delegation?: SessionDelegation;
  orchestrator?: boolean;
}

export type TerminalAgentRecord = TerminalSessionRecord & TerminalSessionDelegationFields;

export interface DelegationServer {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export const DELEGATION_SERVER_NAME = "peacock";
export const DELEGATION_TOOLS = ["delegate", "wait", "cancel"] as const;
export const DELEGATION_TOOL_TIMEOUT_SECONDS = 600;
export const DELEGATION_ISSUE_TIMEOUT_MS = 20_000;

export function delegationOf(record: TerminalSessionRecord): SessionDelegation | undefined {
  return (record as TerminalAgentRecord).delegation;
}

export function orchestratorOf(record: TerminalSessionRecord): boolean {
  const extended = record as TerminalAgentRecord;
  return extended.orchestrator === true && !extended.delegation;
}

export function canConduct(agentKind: string | undefined): boolean {
  return agentKind === "claude" || agentKind === "codex";
}

export function parseSessionDelegation(value: unknown): SessionDelegation | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (raw.access !== "read" && raw.access !== "write") return undefined;
  const worktree = parseManagedWorktree(raw.worktree);
  return { access: raw.access, ...(worktree ? { worktree } : {}) };
}

export function delegatedLaunchArgs(
  kind: "claude" | "codex",
  launch: AgentLaunchOptions | undefined,
  access: DelegationAccess,
): string[] {
  const permission = delegationPermission(kind, access);
  if (!permission?.args) throw new Error(`${kind} cannot work as a delegated ${access} agent`);
  return [
    ...launchArgs(kind, {
      ...(launch?.model ? { model: launch.model } : {}),
      ...(launch?.effort ? { effort: launch.effort } : {}),
      ...(access === "write" && launch?.permissionMode ? { permissionMode: launch.permissionMode } : {}),
    }),
    ...permission.args,
  ];
}

export function parseDelegationServer(value: unknown): DelegationServer | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  const { command, args, env } = raw;
  if (typeof command !== "string" || !command.startsWith("/")) return undefined;
  if (!Array.isArray(args) || !args.every((arg): arg is string => typeof arg === "string")) return undefined;
  if (!env || typeof env !== "object" || Array.isArray(env)) return undefined;
  const entries = Object.entries(env as Record<string, unknown>);
  if (!entries.every((entry): entry is [string, string] => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(entry[0]) && typeof entry[1] === "string"))
    return undefined;
  return { command, args: [...args], env: Object.fromEntries(entries) };
}

export function claudeMcpConfig(server: DelegationServer): string {
  return `${JSON.stringify({ mcpServers: { [DELEGATION_SERVER_NAME]: { type: "stdio", ...server } } })}\n`;
}

export function claudeConductorArgs(configPath: string): string[] {
  return [
    "--mcp-config",
    configPath,
    "--allowedTools",
    ...DELEGATION_TOOLS.map((tool) => `mcp__${DELEGATION_SERVER_NAME}__${tool}`),
  ];
}

function toml(value: string): string {
  return JSON.stringify(value).replaceAll("\u007f", "\\u007f");
}

export function codexConductorArgs(server: DelegationServer): string[] {
  const prefix = `mcp_servers.${DELEGATION_SERVER_NAME}`;
  const env = Object.entries(server.env)
    .map(([name, value]) => `${name}=${toml(value)}`)
    .join(",");
  return [
    `${prefix}.command=${toml(server.command)}`,
    `${prefix}.args=[${server.args.map(toml).join(",")}]`,
    `${prefix}.env={${env}}`,
    `${prefix}.default_tools_approval_mode="approve"`,
    `${prefix}.tool_timeout_sec=${DELEGATION_TOOL_TIMEOUT_SECONDS}`,
  ].flatMap((override) => ["-c", override]);
}
