import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  nativeWorkspace: vi.fn(),
  nativeStoreRead: vi.fn(),
  nativeStoreWrite: vi.fn(),
  nativeOmpVersion: vi.fn(),
  nativeOmpConfig: vi.fn(),
  nativeSmokeMode: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open }));
vi.mock("./native-bridge", () => ({
  nativeWorkspace: mocks.nativeWorkspace,
  nativeStoreRead: mocks.nativeStoreRead,
  nativeStoreWrite: mocks.nativeStoreWrite,
  nativeOmpVersion: mocks.nativeOmpVersion,
  nativeOmpConfig: mocks.nativeOmpConfig,
  nativeSmokeMode: mocks.nativeSmokeMode,
  nativeDataDir: vi.fn().mockResolvedValue("/data"),
  nativeInspectWorkspace: vi.fn().mockResolvedValue({ broad: false, git: false }),
  nativeRevealDataFolder: vi.fn().mockResolvedValue(undefined),
  nativeSaveAttachment: vi.fn(),
}));

import { createTauriSettingsBridge } from "./tauri-settings-bridge";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.nativeWorkspace.mockResolvedValue("/Users/test/project");
  mocks.open.mockResolvedValue("/Users/test/other");
  mocks.nativeStoreRead.mockResolvedValue(null);
  mocks.nativeStoreWrite.mockResolvedValue(undefined);
  mocks.nativeOmpVersion.mockResolvedValue("omp 1.2.3");
  mocks.nativeOmpConfig.mockResolvedValue("{}");
  mocks.nativeSmokeMode.mockResolvedValue(false);
});

describe("createTauriSettingsBridge", () => {
  it("loads the native workspace lazily and keeps saved preferences in memory", async () => {
    const bridge = createTauriSettingsBridge();
    const loaded = await bridge.getPreferences();
    expect(loaded.workspace).toBe("/Users/test/project");
    const saved = await bridge.savePreferences({
      ...loaded,
      workspace: "/Users/test/other",
      language: "en",
    });
    expect(saved).toMatchObject({
      preferences: { workspace: "/Users/test/other", language: "en" },
      runtimeReconnected: false,
    });
    expect((await bridge.getPreferences()).language).toBe("en");
  });

  it("uses the Tauri directory picker and settings toggles", async () => {
    const bridge = createTauriSettingsBridge();
    expect(await bridge.chooseWorkspace("/Users/test/project")).toBe("/Users/test/other");
    expect(mocks.open).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      defaultPath: "/Users/test/project",
      title: "작업 폴더 선택",
    });
    expect(await bridge.setThoughtsExpanded(true)).toBe(true);
    expect(await bridge.setToolViewMode("reader")).toBe("reader");
    expect(await bridge.setLanguage("en")).toBe("en");
    expect(await bridge.setRunningSubmission("steer")).toBe("steer");
    expect(await bridge.environmentCheckDue()).toBe(true);
    expect((await bridge.checkEnvironment()).ready).toBe(true);
    expect(await bridge.environmentCheckDue()).toBe(false);
    expect((await bridge.getAppUpdateStatus()).state).toBe("unchecked");
    expect((await bridge.checkAppUpdate()).state).toBe("unknown");
    await expect(bridge.installAppUpdate()).rejects.toThrow("설치할 수 없습니다");
  });

  it("persists preferences and projects through the app data store", async () => {
    mocks.nativeStoreRead.mockImplementation(async (file: string) => {
      if (file === "preferences.json") {
        return JSON.stringify({ workspace: "/stored/project", language: "en" });
      }
      return null;
    });
    const bridge = createTauriSettingsBridge();
    const loaded = await bridge.getPreferences();
    expect(loaded).toMatchObject({ workspace: "/stored/project", language: "en" });
    await bridge.savePreferences({ ...loaded, language: "ko" });
    expect(mocks.nativeStoreWrite).toHaveBeenCalledWith(
      "preferences.json",
      expect.stringContaining('"language":"ko"'),
    );
    await bridge.setProjectSettings("/stored/project", {
      newSessionWorktree: true,
      setupScript: "",
      copyFiles: [],
    });
    expect(mocks.nativeStoreWrite).toHaveBeenCalledWith(
      "project-settings.json",
      expect.stringContaining("/stored/project"),
    );
    expect(await bridge.listProjectSettings()).toEqual([
      {
        root: "/stored/project",
        settings: expect.objectContaining({ newSessionWorktree: true }),
      },
    ]);
  });

  it("reads and writes GJC settings through omp config", async () => {
    const listing: Record<string, { type: string; value: unknown }> = {
      "retry.enabled": { type: "boolean", value: true },
      "retry.maxRetries": { type: "number", value: 3 },
      "sdk.promptDeadlineMs": { type: "number", value: 1000 },
    };
    mocks.nativeOmpConfig.mockImplementation(async (args: string[]) => {
      if (args[0] === "set") {
        const entry = listing[args[1]!]!;
        entry.value = entry.type === "boolean" ? args[2] === "true" : Number(args[2]);
      }
      return JSON.stringify(listing);
    });
    const bridge = createTauriSettingsBridge();
    expect(await bridge.listGjcSettings()).toEqual([
      { key: "retry.enabled", type: "boolean", value: true },
      { key: "retry.maxRetries", type: "number", value: 3 },
    ]);
    const next = await bridge.applyGjcSettings([
      { key: "retry.enabled", value: false },
      { key: "retry.maxRetries", value: 5 },
    ]);
    expect(mocks.nativeOmpConfig).toHaveBeenCalledWith(["set", "retry.enabled", "false"]);
    expect(mocks.nativeOmpConfig).toHaveBeenCalledWith(["set", "retry.maxRetries", "5"]);
    expect(next.find((setting) => setting.key === "retry.maxRetries")?.value).toBe(5);
    mocks.nativeOmpConfig.mockClear();
    await expect(
      bridge.applyGjcSettings([
        { key: "retry.enabled", value: false },
        { key: "sdk.promptDeadlineMs", value: 1 },
      ]),
    ).rejects.toThrow("cannot be changed here");
    expect(mocks.nativeOmpConfig).not.toHaveBeenCalledWith(
      expect.arrayContaining(["set"]),
    );
  });

  it("lists and removes command rules through the app data command-rules file", async () => {
    mocks.nativeStoreRead.mockImplementation(async (file: string) => {
      if (file === "command-rules.json") {
        return JSON.stringify({
          projects: {
            "/work": [
              {
                tool: "bash",
                prefix: "npm test",
                decision: "allow",
                createdAt: "2026-01-01T00:00:00.000Z",
              },
            ],
          },
        });
      }
      return null;
    });
    const bridge = createTauriSettingsBridge();
    expect(await bridge.listCommandRules()).toEqual([
      {
        root: "/work",
        rules: [
          {
            tool: "bash",
            prefix: "npm test",
            decision: "allow",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
    ]);
    expect(await bridge.removeCommandRule("/work", "npm test")).toEqual([]);
    expect(mocks.nativeStoreWrite).toHaveBeenCalledWith(
      "command-rules.json",
      expect.stringContaining('"projects":{}'),
    );
  });

  it("reports a missing omp executable in the environment check", async () => {
    mocks.nativeOmpVersion.mockRejectedValue(new Error("not found"));
    const bridge = createTauriSettingsBridge();
    const report = await bridge.checkEnvironment();
    expect(report.ready).toBe(false);
    expect(report.rows[0]).toMatchObject({
      id: "gjc",
      required: true,
      status: "missing",
      problem: "not-found",
    });
  });
});
