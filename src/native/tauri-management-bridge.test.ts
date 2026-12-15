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
    const confirm = vi.fn(async () => true);
    const bridge = createTauriManagementBridge({ runGjc, confirm, now: () => 1_700_000_000_000 });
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
    expect(confirm).toHaveBeenCalledTimes(3);
  });

  describe("confirmation before changing anything", () => {
    function setup() {
      const runGjc = vi.fn(async (args: string[]) => JSON.stringify(snapshotOutputs[args.join(" ")] ?? {}));
      const confirm = vi.fn(async (_message: string, _detail?: string) => true);
      const bridge = createTauriManagementBridge({ runGjc, confirm });
      const mutations = () => runGjc.mock.calls.filter(([args]) => /^(add|remove|enable|disable|install|uninstall)$/u.test(args[1] ?? ""));
      return { bridge, confirm, runGjc, mutations };
    }
    const stdio = { name: "docs", scope: "user" as const, type: "stdio" as const, command: "/usr/bin/docs", args: [] };

    it.each([
      ["adding an MCP server", (b: ReturnType<typeof setup>["bridge"]) => b.addMcpServer("/w", stdio), "MCP 서버를 추가할까요?", "docs"],
      ["removing an MCP server", (b: ReturnType<typeof setup>["bridge"]) => b.removeMcpServer("/w", "project", "docs"), "MCP 서버를 제거할까요?", "docs"],
      ["turning a plugin on", (b: ReturnType<typeof setup>["bridge"]) => b.setPluginEnabled("/w", "lint", true), "플러그인을 켤까요?", "lint"],
      ["turning a plugin off", (b: ReturnType<typeof setup>["bridge"]) => b.setPluginEnabled("/w", "lint", false), "플러그인을 끌까요?", "lint"],
      [
        "installing a plugin",
        (b: ReturnType<typeof setup>["bridge"]) => b.installPlugin("/w", "@scope/pkg@1.2.3", "project"),
        "플러그인을 설치할까요? 패키지 코드가 설치되고 실행할 수 있게 됩니다. 신뢰하는 정확한 버전인지 확인하세요.",
        "@scope/pkg@1.2.3 · project",
      ],
      ["uninstalling a plugin", (b: ReturnType<typeof setup>["bridge"]) => b.uninstallPlugin("/w", "lint"), "플러그인을 제거할까요? 설치된 코드가 삭제됩니다.", "lint"],
    ])("asks before %s and does nothing when declined", async (_name, act, message, detail) => {
      const declined = setup();
      declined.confirm.mockResolvedValueOnce(false);
      await expect(act(declined.bridge)).rejects.toThrow("Operation cancelled");
      expect(declined.confirm).toHaveBeenCalledWith(message, detail);
      expect(declined.runGjc).not.toHaveBeenCalled();
      const accepted = setup();
      await act(accepted.bridge);
      expect(accepted.confirm).toHaveBeenCalledWith(message, detail);
      expect(accepted.mutations()).toHaveLength(1);
    });

    it("rejects invalid input before asking", async () => {
      const { bridge, confirm, runGjc } = setup();
      await expect(bridge.installPlugin("/w", "pkg@latest", "user")).rejects.toThrow("exact npm package version");
      await expect(bridge.removeMcpServer("/w", "user", "bad name")).rejects.toThrow("Invalid name");
      await expect(bridge.addMcpServer("/w", { ...stdio, command: "docs" })).rejects.toThrow("absolute executable");
      await expect(bridge.uninstallPlugin("relative", "lint")).rejects.toThrow("absolute path");
      await expect(bridge.setPluginEnabled("/w", "lint", "yes" as never)).rejects.toThrow("enabled state");
      expect(confirm).not.toHaveBeenCalled();
      expect(runGjc).not.toHaveBeenCalled();
    });
  });

  describe("GJC command execution", () => {
    it("runs through the native GJC command with the stats output limit at 16 MiB", async () => {
      const calls: { args: string[]; cwd: string; maxOutputBytes: number }[] = [];
      const invokeNative = vi.fn(async (_command: string, payload?: unknown) => {
        const call = payload as { args: string[]; cwd: string; maxOutputBytes: number };
        calls.push(call);
        return JSON.stringify(snapshotOutputs[call.args.join(" ")] ?? {});
      });
      const bridge = createTauriManagementBridge({ invokeNative: invokeNative as never, confirm: async () => true });
      await bridge.getSnapshot("/w");
      expect(invokeNative.mock.calls.every(([command]) => command === "native_gjc_run")).toBe(true);
      const stats = calls.find((call) => call.args[0] === "stats")!;
      expect(stats.maxOutputBytes).toBe(16 * 1024 * 1024);
      expect(stats.cwd).toBe("/w");
      expect(calls.filter((call) => call.args[0] !== "stats").every((call) => call.maxOutputBytes === 4 * 1024 * 1024)).toBe(true);
    });

    it("rejects a stats listing above 16 MiB but accepts one between 4 and 16 MiB", async () => {
      const padded = JSON.stringify({ overall: {}, pad: "x".repeat(5 * 1024 * 1024) });
      const accepted = createTauriManagementBridge({
        runGjc: async (args) => (args[0] === "stats" ? padded : JSON.stringify(snapshotOutputs[args.join(" ")] ?? {})),
      });
      await expect(accepted.getSnapshot("/w")).resolves.toMatchObject({ usage: { requests: 0 } });
      const tooBig = JSON.stringify({ overall: {}, pad: "x".repeat(17 * 1024 * 1024) });
      const rejected = createTauriManagementBridge({
        runGjc: async (args) => (args[0] === "stats" ? tooBig : JSON.stringify(snapshotOutputs[args.join(" ")] ?? {})),
      });
      await expect(rejected.getSnapshot("/w")).rejects.toThrow("exceeds the 16 MiB limit");
    });

    it("rejects a non-stats listing above 4 MiB", async () => {
      const bridge = createTauriManagementBridge({
        runGjc: async (args) =>
          args[0] === "mcp" ? JSON.stringify({ servers: [], pad: "x".repeat(5 * 1024 * 1024) }) : JSON.stringify(snapshotOutputs[args.join(" ")] ?? {}),
      });
      await expect(bridge.getSnapshot("/w")).rejects.toThrow("exceeds the 4 MiB limit");
    });
  });

  it("builds usage reports from sqlite rows", async () => {
    const runGjc = vi.fn(async () => JSON.stringify(snapshotOutputs["stats --json"]));
    const columns = [
      "timestamp",
      "stop_reason",
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "cache_write_tokens",
      "total_tokens",
      "cost_total",
      "provider",
      "model",
    ].map((name) => ({ name }));
    const sqliteJson = vi.fn(async (_db: string, sql: string) =>
      sql.startsWith("PRAGMA")
        ? columns
        : [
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
          ],
    );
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
    const sql = sqliteJson.mock.calls.find((call) => !call[1].startsWith("PRAGMA"))?.[1] ?? "";
    expect(sql).toContain("FROM messages");
    expect(sql).not.toContain("?");
  });

  it("reports a schema problem when the messages table or a column is missing", async () => {
    const missingTable = createTauriManagementBridge({
      runGjc: async () => "{}",
      statsDbPath: async () => "/Users/test/.gjc/stats.db",
      sqliteJson: (async () => []) as unknown as <T = unknown>(dbPath: string, sql: string) => Promise<T>,
      now: () => Date.UTC(2026, 11, 15, 12),
    });
    await expect(
      missingTable.getUsageReport("/work/project", { range: "7d", interval: "day", groupBy: "model" }),
    ).resolves.toEqual({ available: false, reason: "schema", detail: "messages table not found" });
    const missingColumn = createTauriManagementBridge({
      runGjc: async () => "{}",
      statsDbPath: async () => "/Users/test/.gjc/stats.db",
      sqliteJson: (async (_db: string, sql: string) =>
        sql.startsWith("PRAGMA")
          ? ["timestamp", "stop_reason", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "total_tokens", "cost_total", "provider", "model"].map((name) => ({ name }))
          : []) as unknown as <T = unknown>(dbPath: string, sql: string) => Promise<T>,
      now: () => Date.UTC(2026, 11, 15, 12),
    });
    await expect(
      missingColumn.getUsageReport("/work/project", { range: "7d", interval: "day", groupBy: "agent" }),
    ).resolves.toEqual({ available: false, reason: "schema", detail: "messages is missing agent" });
  });

  it("deduplicates concurrent usage syncs", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let statsCalls = 0;
    const bridge = createTauriManagementBridge({
      runGjc: async () => {
        statsCalls += 1;
        await gate;
        return JSON.stringify(snapshotOutputs["stats --json"]);
      },
      statsDbPath: async () => "/Users/test/.gjc/stats.db",
      sqliteJson: (async (_db: string, sql: string) =>
        sql.startsWith("PRAGMA")
          ? ["timestamp", "stop_reason", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens", "total_tokens", "cost_total", "provider", "model"].map((name) => ({ name }))
          : []) as unknown as <T = unknown>(dbPath: string, sql: string) => Promise<T>,
      now: () => Date.UTC(2026, 11, 15, 12),
    });
    const query = { range: "7d", interval: "day", groupBy: "model" } as const;
    const first = bridge.getUsageReport("/work/project", query);
    const second = bridge.getUsageReport("/work/project", query);
    release();
    await Promise.all([first, second]);
    expect(statsCalls).toBe(1);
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
