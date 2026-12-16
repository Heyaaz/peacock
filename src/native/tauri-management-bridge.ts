import type {
  ManagementDesktopBridge,
  ManagementSnapshot,
  McpServerInput,
  McpServerSummary,
  PluginSummary,
  SkillSummary,
  UsageStats,
} from "../../shared/agent-contract";
import type {
  UsageReport,
  UsageReportBody,
  UsageReportGroupBy,
  UsageReportQuery,
} from "../../shared/usage-report";
import { parseUsageReportQuery } from "../../shared/usage-report";
import {
  buildUsageReport,
  usageRangeBounds,
  usageRangeDays,
  type UsageDayRow,
} from "../../shared/usage-report-model";
import { invoke } from "@tauri-apps/api/core";
import { confirmed, nativeConfirm, type NativeConfirm } from "./native-confirm";
import { nativeGjcStatsDbPath, nativeSqliteJson } from "./native-bridge";

const OUTPUT_LIMIT = 4 * 1024 * 1024;
const STATS_OUTPUT_LIMIT = 16 * 1024 * 1024;
const COMMAND_TIMEOUT_MS = 30_000;
const SYNC_MAX_AGE_MS = 60_000;
const FAILED_STOP_REASONS = ["error", "aborted"] as const;
const FAILED_SYNC_RETRY_MS = 15_000;
const BASE_COLUMNS = [
  "timestamp",
  "stop_reason",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "total_tokens",
  "cost_total",
] as const;

interface Grouping {
  key: string;
  name: string;
  columns: readonly string[];
}

const GROUPINGS: Record<UsageReportGroupBy, Grouping> = {
  model: { key: "provider || '/' || model", name: "model", columns: ["provider", "model"] },
  project: { key: "folder", name: "''", columns: ["folder"] },
  agent: { key: "COALESCE(agent, 'unknown')", name: "''", columns: ["agent"] },
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringValue(value: unknown, maximum = 4096): string {
  return typeof value === "string" ? value.slice(0, maximum) : "";
}

function numberValue(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function parseGjcJsonOutput(text: string, limit = OUTPUT_LIMIT): unknown {
  if (new TextEncoder().encode(text).byteLength > limit)
    throw new Error(`GJC output exceeds the ${Math.floor(limit / (1024 * 1024))} MiB limit`);
  const candidates = [...text.matchAll(/[[{]/gu)].map((match) => match.index ?? 0);
  for (const index of candidates) {
    try {
      return JSON.parse(text.slice(index)) as unknown;
    } catch {
      // keep looking for the JSON payload after log lines
    }
  }
  throw new Error("GJC did not return valid JSON");
}

function validateWorkspace(workspace: string): string {
  if (typeof workspace !== "string" || !workspace.startsWith("/") || workspace.includes("\0")) {
    throw new Error("Workspace must be an absolute path");
  }
  return workspace;
}

function validateName(name: string): string {
  if (typeof name !== "string" || !/^[A-Za-z0-9._-]{1,128}$/u.test(name))
    throw new Error("Invalid name");
  return name;
}

function validatePinnedPluginTarget(target: string): string {
  const value = typeof target === "string" ? target.trim() : "";
  const version = "\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?";
  const unscoped = new RegExp(`^[a-z0-9][a-z0-9._-]*@${version}$`, "u");
  const scoped = new RegExp(`^@[a-z0-9][a-z0-9._-]*/[a-z0-9][a-z0-9._-]*@${version}$`, "u");
  if (!unscoped.test(value) && !scoped.test(value))
    throw new Error("Plugin target must be an exact npm package version, for example package@1.2.3");
  return value;
}

function usageSql(grouping: Grouping): string {
  const failed = FAILED_STOP_REASONS.map((reason) => `'${reason}'`).join(", ");
  return `SELECT strftime('%Y-%m-%d', timestamp / 1000, 'unixepoch', 'localtime') AS day,
       ${grouping.key} AS group_key,
       ${grouping.name} AS group_name,
       COUNT(*) AS requests,
       SUM(CASE WHEN stop_reason IN (${failed}) THEN 1 ELSE 0 END) AS failed_requests,
       SUM(input_tokens) AS input_tokens,
       SUM(cache_read_tokens) AS cache_read_tokens,
       SUM(cache_write_tokens) AS cache_write_tokens,
       SUM(output_tokens) AS output_tokens,
       SUM(total_tokens) AS total_tokens,
       SUM(cost_total) AS cost
  FROM messages
 WHERE timestamp >= ? AND timestamp < ?
 GROUP BY day, group_key, group_name`;
}

function failure(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 300);
}

export interface TauriManagementOptions {
  runGjc?: (args: string[], workspace: string, outputLimit: number) => Promise<string>;
  confirm?: NativeConfirm;
  invokeNative?: typeof invoke;
  statsDbPath?: () => Promise<string | null>;
  sqliteJson?: <T = unknown>(dbPath: string, sql: string) => Promise<T>;
  now?: () => number;
}

export function createTauriManagementBridge(
  options: TauriManagementOptions = {},
): ManagementDesktopBridge {
  const invokeNative = options.invokeNative ?? invoke;
  const ask = options.confirm ?? nativeConfirm;
  const runGjc =
    options.runGjc ??
    (async (args: string[], workspace: string, outputLimit: number) => {
      const output = await invokeNative<unknown>("native_gjc_run", {
        args,
        cwd: workspace,
        maxOutputBytes: outputLimit,
        timeoutMs: COMMAND_TIMEOUT_MS,
      });
      if (typeof output !== "string") throw new Error("GJC returned an invalid response");
      return output;
    });
  const statsDbPath = options.statsDbPath ?? nativeGjcStatsDbPath;
  const sqliteJson = options.sqliteJson ?? nativeSqliteJson;
  const now = options.now ?? Date.now;
  let lastSyncAt: number | undefined;
  let lastFailure: { at: number; message: string } | undefined;
  let syncInFlight: Promise<{ stale: boolean; error?: string }> | undefined;
  const usageInFlight = new Map<string, Promise<UsageReport>>();

  async function runJson(
    args: string[],
    workspace: string,
    limit = OUTPUT_LIMIT,
  ): Promise<unknown> {
    const cwd = validateWorkspace(workspace);
    const output = await runGjc(args, cwd, limit);
    return parseGjcJsonOutput(output, limit);
  }

  const runStatsJson = (workspace: string): Promise<unknown> =>
    runJson(["stats", "--json"], workspace, STATS_OUTPUT_LIMIT);

  async function getSnapshot(workspace: string): Promise<ManagementSnapshot> {
    const [userMcpRaw, projectMcpRaw, skillsRaw, pluginsRaw, statsRaw] = await Promise.all([
      runJson(["mcp", "list", "--json"], workspace),
      runJson(["mcp", "list", "--project", "--json"], workspace),
      runJson(["skills", "discover", "--json"], workspace),
      runJson(["plugin", "list", "--json"], workspace),
      runStatsJson(workspace).then((stats) => {
        lastSyncAt = now();
        lastFailure = undefined;
        return stats;
      }),
    ]);
    const mcpServers: McpServerSummary[] = (
      [
        ["user", userMcpRaw],
        ["project", projectMcpRaw],
      ] as const
    ).flatMap(([scope, raw]) => {
      const mcpRecord = record(raw);
      return (Array.isArray(mcpRecord?.servers) ? mcpRecord.servers : []).flatMap((value) => {
        const server = record(value);
        if (!server || !stringValue(server.name)) return [];
        const type = server.type === "http" || server.type === "sse" ? server.type : "stdio";
        const command = stringValue(server.command) || undefined;
        const url = stringValue(server.url) || undefined;
        const status = stringValue(server.status) || undefined;
        return [
          {
            name: stringValue(server.name, 128),
            scope,
            type,
            enabled: server.enabled !== false,
            ...(status ? { status } : {}),
            ...(command ? { command } : {}),
            ...(url ? { url } : {}),
          },
        ];
      });
    });

    const skillsRecord = record(skillsRaw);
    const skills: SkillSummary[] = (Array.isArray(skillsRecord?.candidates)
      ? skillsRecord.candidates
      : []
    ).flatMap((value) => {
      const skill = record(value);
      if (!skill || !stringValue(skill.name)) return [];
      const path = stringValue(skill.path) || undefined;
      return [
        {
          name: stringValue(skill.name, 128),
          description: stringValue(skill.description, 2048),
          source: stringValue(skill.source, 64),
          ...(path ? { path } : {}),
        },
      ];
    });

    const pluginsRecord = record(pluginsRaw);
    const plugins: PluginSummary[] = (["npm", "marketplace", "gjc"] as const).flatMap((source) => {
      const values = pluginsRecord?.[source];
      if (!Array.isArray(values)) return [];
      return values.flatMap((value) => {
        const plugin = record(value);
        if (!plugin || !stringValue(plugin.name)) return [];
        const version = stringValue(plugin.version, 128) || undefined;
        return [
          {
            name: stringValue(plugin.name, 128),
            ...(version ? { version } : {}),
            source,
            enabled: plugin.enabled !== false,
            enabledFeatures: Array.isArray(plugin.enabledFeatures)
              ? plugin.enabledFeatures
                  .filter((entry): entry is string => typeof entry === "string")
                  .slice(0, 100)
              : [],
          },
        ];
      });
    });

    const statsRecord = record(statsRaw);
    const overall = record(statsRecord?.overall);
    const usage: UsageStats = {
      requests: numberValue(overall?.totalRequests),
      inputTokens: numberValue(overall?.totalInputTokens),
      outputTokens: numberValue(overall?.totalOutputTokens),
      cacheRate: numberValue(overall?.cacheRate),
      cost: numberValue(overall?.totalCost),
      models: (Array.isArray(statsRecord?.byModel) ? statsRecord.byModel : []).flatMap((value) => {
        const model = record(value);
        if (!model || !stringValue(model.model)) return [];
        return [
          {
            model: stringValue(model.model, 256),
            provider: stringValue(model.provider, 128),
            requests: numberValue(model.totalRequests),
            inputTokens: numberValue(model.totalInputTokens),
            outputTokens: numberValue(model.totalOutputTokens),
            cacheRate: numberValue(model.cacheRate),
            cost: numberValue(model.totalCost),
          },
        ];
      }),
    };
    return { mcpServers, skills, plugins, usage, refreshedAt: new Date(now()).toISOString() };
  }

  async function mutate(
    workspace: string,
    args: string[],
    confirmation: { message: string; detail: string },
  ): Promise<ManagementSnapshot> {
    validateWorkspace(workspace);
    if (!(await confirmed(ask, confirmation.message, confirmation.detail)))
      throw new Error("Operation cancelled");
    await runJson(args, workspace);
    return getSnapshot(workspace);
  }

  async function syncUsage(workspace: string): Promise<{ stale: boolean; error?: string }> {
    if (syncInFlight) return syncInFlight;
    const current = now();
    if (lastSyncAt !== undefined && current - lastSyncAt < SYNC_MAX_AGE_MS)
      return { stale: false };
    if (lastFailure && current - lastFailure.at < FAILED_SYNC_RETRY_MS)
      return { stale: true, error: lastFailure.message };
    const run = (async (): Promise<{ stale: boolean; error?: string }> => {
      try {
        await runStatsJson(workspace);
        lastSyncAt = now();
        lastFailure = undefined;
        return { stale: false };
      } catch (error) {
        const message = failure(error);
        lastFailure = { at: now(), message };
        return { stale: true, error: message };
      }
    })().finally(() => {
      if (syncInFlight === run) syncInFlight = undefined;
    });
    syncInFlight = run;
    return run;
  }

  async function getUsageReport(
    workspace: string,
    query: UsageReportQuery,
  ): Promise<UsageReport> {
    const validated = validateWorkspace(workspace);
    const parsed = parseUsageReportQuery(query);
    const key = `${validated}\0${JSON.stringify(parsed)}`;
    const pending = usageInFlight.get(key);
    if (pending) return pending;
    const run = (async (): Promise<UsageReport> => {
    const outcome = await syncUsage(validated);
    const databasePath = await statsDbPath().catch(() => null);
    if (!databasePath) {
      const base: UsageReport = { available: false, reason: "no-database" };
      return outcome.error ? { ...base, detail: outcome.error } : base;
    }
    const grouping = GROUPINGS[parsed.groupBy];
    const { fromMs, toMs } = usageRangeBounds(usageRangeDays(parsed.range, new Date(now())));
    try {
      const rawColumns = await sqliteJson<unknown>(databasePath, "PRAGMA table_info(messages)");
      const present = new Set(
        (Array.isArray(rawColumns) ? rawColumns : [])
          .map((column) => stringValue(record(column)?.name))
          .filter((name) => name.length > 0),
      );
      if (present.size === 0)
        return { available: false, reason: "schema", detail: "messages table not found" };
      const missing = [...BASE_COLUMNS, ...grouping.columns].filter((column) => !present.has(column));
      if (missing.length > 0)
        return { available: false, reason: "schema", detail: `messages is missing ${missing.join(", ")}` };
      const sql = usageSql(grouping).replace("?", String(fromMs)).replace("?", String(toMs));
      const rawRows = await sqliteJson<unknown>(databasePath, sql);
      const rows = (Array.isArray(rawRows) ? rawRows : []).map((row): UsageDayRow => {
        const value = record(row) ?? {};
        return {
          day: String(value.day ?? ""),
          key: String(value.group_key ?? ""),
          name: String(value.group_name ?? ""),
          requests: numberValue(value.requests),
          failedRequests: numberValue(value.failed_requests),
          inputTokens: numberValue(value.input_tokens),
          cacheReadTokens: numberValue(value.cache_read_tokens),
          cacheWriteTokens: numberValue(value.cache_write_tokens),
          outputTokens: numberValue(value.output_tokens),
          totalTokens: numberValue(value.total_tokens),
          cost: numberValue(value.cost),
        };
      });
      const body: UsageReportBody = buildUsageReport(rows, parsed, new Date(now()));
      return {
        ...body,
        stale: outcome.stale,
        ...(lastSyncAt === undefined ? {} : { syncedAt: new Date(lastSyncAt).toISOString() }),
        ...(outcome.error ? { syncError: outcome.error } : {}),
      };
    } catch (error) {
      const base: UsageReport = { available: false, reason: "read-failed", detail: failure(error) };
      return outcome.error && !base.detail ? { ...base, detail: outcome.error } : base;
    }
    })().finally(() => {
      if (usageInFlight.get(key) === run) usageInFlight.delete(key);
    });
    usageInFlight.set(key, run);
    return run;
  }

  return {
    getSnapshot,
    async addMcpServer(workspace, input: McpServerInput) {
      const name = validateName(input.name);
      if (
        input.args.length > 64 ||
        input.args.some(
          (argument) =>
            typeof argument !== "string" || argument.length > 8192 || argument.includes("\0"),
        )
      )
        throw new Error("MCP arguments are invalid");
      const scope = input.scope === "project" ? ["--project"] : [];
      if (input.type === "stdio") {
        if (!input.command || !input.command.startsWith("/"))
          throw new Error("MCP command must be an absolute executable path");
        return mutate(
          workspace,
          [
            "mcp",
            "add",
            name,
            "--json",
            ...scope,
            "--type",
            "stdio",
            "--command",
            input.command,
            ...input.args.flatMap((argument) => ["--arg", argument]),
            ...(input.cwd ? ["--cwd", validateWorkspace(input.cwd)] : []),
          ],
          { message: "MCP 서버를 추가할까요?", detail: name },
        );
      }
      if (!input.url) throw new Error("MCP URL is required");
      const url = new URL(input.url);
      if (
        url.protocol !== "https:" &&
        url.hostname !== "127.0.0.1" &&
        url.hostname !== "localhost"
      )
        throw new Error("Remote MCP URLs must use HTTPS");
      return mutate(
        workspace,
        ["mcp", "add", name, "--json", ...scope, "--type", input.type, "--url", url.toString()],
        { message: "MCP 서버를 추가할까요?", detail: name },
      );
    },
    async removeMcpServer(workspace, scope, name) {
      if (scope !== "user" && scope !== "project") throw new Error("MCP scope is invalid");
      const serverName = validateName(name);
      return mutate(
        workspace,
        ["mcp", "remove", serverName, "--json", ...(scope === "project" ? ["--project"] : [])],
        { message: "MCP 서버를 제거할까요?", detail: serverName },
      );
    },
    async setPluginEnabled(workspace, name, enabled) {
      if (typeof enabled !== "boolean") throw new Error("Plugin enabled state is invalid");
      const pluginName = validateName(name);
      return mutate(workspace, ["plugin", enabled ? "enable" : "disable", pluginName, "--json"], {
        message: enabled ? "플러그인을 켤까요?" : "플러그인을 끌까요?",
        detail: pluginName,
      });
    },
    async installPlugin(workspace, target, scope) {
      if (scope !== "user" && scope !== "project") throw new Error("Plugin scope is invalid");
      const pluginTarget = validatePinnedPluginTarget(target);
      return mutate(
        workspace,
        ["plugin", "install", pluginTarget, "--scope", scope === "project" ? "project" : "user", "--json"],
        {
          message:
            "플러그인을 설치할까요? 패키지 코드가 설치되고 실행할 수 있게 됩니다. 신뢰하는 정확한 버전인지 확인하세요.",
          detail: `${pluginTarget} · ${scope}`,
        },
      );
    },
    async uninstallPlugin(workspace, name) {
      const pluginName = validateName(name);
      return mutate(workspace, ["plugin", "uninstall", pluginName, "--json"], {
        message: "플러그인을 제거할까요? 설치된 코드가 삭제됩니다.",
        detail: pluginName,
      });
    },
    getUsageReport,
  };
}
