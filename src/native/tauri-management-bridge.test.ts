import { describe, expect, it, vi } from "vitest";
import { createTauriManagementBridge } from "./tauri-management-bridge";

const snapshotOutputs: Record<string, unknown> = {
  "mcp list --json": {
    servers: [{ name: "files", type: "stdio", command: "/bin/files", enabled: true }],
  },
  "mcp list --project --json": {
    servers: [{ name: "http-tool", type: "http", url: "https://example.com/mcp" }],
  },
  "skills discover --json": {
    candidates: [{ name: "git-helper", description: "helps", source: "project", path: "/p/skill" }],
  },
  "plugin list --json": {
    npm: [{ name: "lint-plugin", version: "1.2.3", enabled: true, enabledFeatures: ["lint"] }],
  },
  "stats --json": {
    overall: { totalRequests: 4, totalInputTokens: 100, totalOutputTokens: 20, cacheRate: 0.5, totalCost: 0.2 },
    byModel: [
      {
        model: "model-a",
        provider: "provider-a",
        totalRequests: 4,
        totalInputTokens: 100,
        totalOutputTokens: 20,
        cacheRate: 0.5,
        totalCost: 0.2,
      },
    ],
  },
};

describe("createTauriManagementBridge", () => {
  it("builds a management snapshot and sends validated mutation args", async () => {
    const runGjc = vi.fn(async (args: string[]) => JSON.stringify(snapshotOutputs[args.join(" ")] ?? {}));
    const bridge = createTauriManagementBridge({ runGjc, now: () => 1_700_000_000_000 });
    const snapshot = await bridge.getSnapshot("/work/project");
    expect(snapshot.mcpServers).toHaveLength(2);
    expect(snapshot.mcpServers[1]).toMatchObject({ scope: "project", type: "http" });
    expect(snapshot.skills[0]).toMatchObject({ name: "git-helper", source: "project" });
    expect(snapshot.plugins[0]).toMatchObject({ name: "lint-plugin", version: "1.2.3" });
    expect(snapshot.usage).toMatchObject({ requests: 4, inputTokens: 100, outputTokens: 20, cost: 0.2 });

    await bridge.addMcpServer("/work/project", {
      name: "docs",
      scope: "user",
      type: "stdio",
      command: "/usr/bin/docs",
      args: ["--stdio"],
    });
    expect(runGjc.mock.calls.some(([args]) => args.includes("add") && args.includes("docs"))).toBe(true);

    await bridge.removeMcpServer("/work/project", "project", "http-tool");
    expect(runGjc.mock.calls.some(([args]) => args.includes("remove") && args.includes("--project"))).toBe(true);

    await bridge.installPlugin("/work/project", "pkg@1.2.3", "user");
    expect(runGjc.mock.calls.some(([args]) => args.includes("install") && args.includes("pkg@1.2.3"))).toBe(true);
  });

  it("builds usage reports from sqlite rows", async () => {
    const runGjc = vi.fn(async () => JSON.stringify(snapshotOutputs["stats --json"]));
    const sqliteJson = vi.fn(async () => [
      {
        day: "2026-12-10",
        group_key: "provider-a/model-a",
        group_name: "model-a",
        requests: 2,
        failed_requests: 0,
        input_tokens: 10,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        output_tokens: 5,
        total_tokens: 15,
        cost: 0.1,
      },
    ]);
    const bridge = createTauriManagementBridge({
      runGjc,
      statsDbPath: async () => "/Users/test/.gjc/stats.db",
      sqliteJson: sqliteJson as unknown as <T = unknown>(dbPath: string, sql: string) => Promise<T>,
      now: () => Date.UTC(2026, 11, 15, 12),
    });
    const report = await bridge.getUsageReport("/work/project", {
      range: "7d",
      interval: "day",
      groupBy: "model",
    });
    expect(report.available).toBe(true);
    if (!report.available) return;
    expect(report.totals.requests).toBe(2);
    expect(report.groups[0]).toMatchObject({ key: "provider-a/model-a", name: "model-a" });
    const sql = (sqliteJson.mock.calls[0] as unknown as [string, string])[1];
    expect(sql).toContain("FROM messages");
    expect(sql).not.toContain("?");
  });

  it("degrades to no-database when the GJC stats database is absent", async () => {
    const bridge = createTauriManagementBridge({
      runGjc: async () => "{}",
      statsDbPath: async () => null,
    });
    const report = await bridge.getUsageReport("/work/project", {
      range: "7d",
      interval: "day",
      groupBy: "model",
    });
    expect(report).toEqual({ available: false, reason: "no-database" });
  });
});
