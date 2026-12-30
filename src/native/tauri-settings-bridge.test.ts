import { beforeEach, describe, expect, it, vi } from "vitest";
import { nativeReadDroppedFile } from "./native-workspace-ops";
import type { AgentControlPreferences } from "../../shared/agent-contract";
import { DEFAULT_TOOL_VIEW_MODE } from "../../shared/agent-contract";
import type { AppUpdateStatus } from "../../shared/app-update";
import type { ProjectCommandRules } from "../../shared/command-rules";
import { NativeAppUpdateMonitor } from "./native-app-updates";
import { NativeAttachmentLedger } from "./native-guards";
import {
  END_WORKFLOW_DETAIL,
  endWorkflowMessage,
  hostFormat,
  hostText,
  setHostLanguage,
} from "./native-host-text";
import type { PathFact, PathFacts } from "./native-settings-model";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  nativeStoreRead: vi.fn(),
  nativeStoreWrite: vi.fn(),
  nativeInspectWorkspace: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: mocks.open }));
vi.mock("./native-bridge", () => ({
  nativeWorkspace: vi.fn().mockResolvedValue("/Users/test/project"),
  nativeStoreRead: mocks.nativeStoreRead,
  nativeStoreWrite: mocks.nativeStoreWrite,
  nativeSmokeMode: vi.fn().mockResolvedValue(false),
  nativeDataDir: vi.fn().mockResolvedValue("/data"),
  nativeInspectWorkspace: mocks.nativeInspectWorkspace,
  nativeRevealDataFolder: vi.fn().mockResolvedValue(undefined),
  nativeSaveAttachment: vi.fn(),
}));

import { createTauriSettingsBridge, type TauriSettingsBridgeOptions } from "./tauri-settings-bridge";

type Invoke = NonNullable<TauriSettingsBridgeOptions["invokeNative"]>;

const DIRECTORIES = ["/Users/test/project", "/Users/test/other", "/Users/test/stored"];
const EXECUTABLES = ["/usr/local/bin/gjc", "/opt/bin/omp"];

function facts(paths: readonly string[]): PathFacts {
  const map = new Map<string, PathFact>();
  for (const path of paths) {
    if (DIRECTORIES.includes(path)) map.set(path, { kind: "dir", executable: false });
    else if (EXECUTABLES.includes(path)) map.set(path, { kind: "file", executable: true });
    else if (path.endsWith("/plain.txt")) map.set(path, { kind: "file", executable: false });
    else map.set(path, { kind: "missing", executable: false });
  }
  return map;
}

function harness(overrides: Partial<TauriSettingsBridgeOptions> & { files?: Record<string, string> } = {}) {
  const files = new Map<string, string>(Object.entries(overrides.files ?? {}));
  const writes: { file: string; content: string }[] = [];
  const confirm = vi.fn(async (_message: string, _detail?: string) => true);
  const invokeNative = vi.fn(async (command: string, _args?: unknown): Promise<unknown> => {
    throw new Error(`unexpected command ${command}`);
  });
  const options: TauriSettingsBridgeOptions = {
    invokeNative: invokeNative as unknown as Invoke,
    readStore: async (file) => files.get(file) ?? null,
    writeStore: async (file, content) => {
      writes.push({ file, content });
      files.set(file, content);
    },
    defaultWorkspace: async () => "/Users/test/project",
    inspectPaths: async (paths) => facts(paths),
    confirm,
    resolveProjectRoot: async (path) => path,
    appVersion: async () => "1.0.0",
    smokeMode: async () => false,
    packaged: async () => false,
    ...overrides,
  };
  delete (options as { files?: unknown }).files;
  const rules = {
    list: vi.fn(async () => [] as ProjectCommandRules[]),
    remove: vi.fn(async (_root: string, _prefix: string) => [] as ProjectCommandRules[]),
    rulesForWorkspace: vi.fn(async () => []),
    add: vi.fn(async () => [] as ProjectCommandRules[]),
  };
  const bridge = createTauriSettingsBridge(rules, options);
  return { bridge, files, writes, confirm, invokeNative, rules };
}

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => void values.delete(key),
    setItem: (key, value) => void values.set(key, value),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("localStorage", memoryStorage());
  mocks.open.mockResolvedValue("/Users/test/other");
  mocks.nativeStoreRead.mockResolvedValue(null);
  mocks.nativeStoreWrite.mockResolvedValue(undefined);
  mocks.nativeInspectWorkspace.mockResolvedValue({ broad: false, git: false });
});

const writtenPreferences = (writes: { file: string; content: string }[]) =>
  JSON.parse(writes.filter((write) => write.file === "preferences.json").at(-1)!.content) as Record<string, unknown>;

describe("preferences", () => {
  it("starts from the default workspace and the first-run tool view", async () => {
    const { bridge, writes } = harness();
    const loaded = await bridge.getPreferences();
    expect(loaded).toMatchObject({
      workspace: "/Users/test/project",
      workspaceLabel: "내 작업 공간",
      toolViewMode: DEFAULT_TOOL_VIEW_MODE,
      permissionHandling: "prompt",
    });
    expect(writes).toEqual([]);
  });

  it("reads an Electron settings file and drops values that no longer exist", async () => {
    const { bridge } = harness({
      files: {
        "preferences.json": JSON.stringify({
          workspace: "/gone/project",
          workspaceLabel: "Private workspace",
          modelPreset: "goat",
          permissionHandling: "bogus",
          agents: {
            gjc: { executable: "/not/there" },
            omp: { executable: "/opt/bin/omp", promptSuggestions: true },
          },
          gjcExecutable: "/usr/local/bin/gjc",
          language: "en",
          newSession: null,
        }),
      },
    });
    const loaded = await bridge.getPreferences();
    expect(loaded).toMatchObject({
      workspace: "/Users/test/project",
      workspaceLabel: "내 작업 공간",
      modelPreset: "goat",
      permissionHandling: "prompt",
      language: "en",
      toolViewMode: "reasoning",
      agents: {
        gjc: { executable: "/usr/local/bin/gjc" },
        omp: { executable: "/opt/bin/omp", promptSuggestions: true },
      },
    });
    expect(loaded.newSession).toBeUndefined();
  });

  it("writes the Electron file format with a null new-session choice", async () => {
    const { bridge, writes } = harness();
    await bridge.setLanguage("en");
    expect(writtenPreferences(writes)).toMatchObject({ language: "en", newSession: null });
    await bridge.setNewSession({ agentKind: "gjc", surface: "chat" });
    expect(writtenPreferences(writes).newSession).toEqual({ agentKind: "gjc", surface: "chat" });
    await bridge.setNewSession(null);
    expect(writtenPreferences(writes).newSession).toBeNull();
  });

  it("does not lose updates that run at the same time", async () => {
    const { bridge } = harness();
    await Promise.all([
      bridge.setThoughtsExpanded(true),
      bridge.setToolViewMode("reader"),
      bridge.setRunningSubmission("steer"),
      bridge.setWorkspaceLabel("  Work  "),
    ]);
    expect(await bridge.getPreferences()).toMatchObject({
      thoughtsExpanded: true,
      toolViewMode: "reader",
      runningSubmission: "steer",
      workspaceLabel: "Work",
    });
  });

  it("keeps the old value when the file write fails", async () => {
    let fail = true;
    const { bridge } = harness({
      writeStore: async () => {
        if (fail) throw new Error("disk full");
      },
    });
    await expect(bridge.setThoughtsExpanded(true)).rejects.toThrow("disk full");
    expect((await bridge.getPreferences()).thoughtsExpanded).toBe(false);
    fail = false;
    await expect(bridge.setThoughtsExpanded(true)).resolves.toBe(true);
  });

  it("rejects malformed single-field changes without writing", async () => {
    const { bridge, writes } = harness();
    await expect(bridge.setToolViewMode("nope" as never)).rejects.toThrow("Tool view mode");
    await expect(bridge.setLanguage("fr" as never)).rejects.toThrow("UI language");
    await expect(bridge.setRunningSubmission("later" as never)).rejects.toThrow("Running submission");
    await expect(bridge.setThoughtsExpanded("yes" as never)).rejects.toThrow("boolean");
    await expect(bridge.setWorkspaceLabel("   ")).rejects.toThrow("cannot be empty");
    await expect(bridge.setNewSession({ agentKind: "gjc", surface: "oven" } as never)).rejects.toThrow(
      "New session",
    );
    await expect(bridge.setViewedSession("" as never)).rejects.toThrow("Viewed session");
    expect(writes).toEqual([]);
  });

  it("limits the workspace label to 60 characters", async () => {
    const { bridge } = harness();
    expect((await bridge.setWorkspaceLabel("x".repeat(80))).length).toBe(60);
  });

  it("validates agent preferences against the machine", async () => {
    const { bridge, writes } = harness();
    await expect(bridge.setAgentPreferences("omp", { executable: "/not/there" })).rejects.toThrow(
      "Executable must be blank or an executable absolute path",
    );
    await expect(bridge.setAgentPreferences("omp", { executable: "/Users/test/project/plain.txt" })).rejects.toThrow(
      "Executable",
    );
    await expect(bridge.setAgentPreferences("gjc", { executable: "/usr/local/bin/gjc" })).rejects.toThrow(
      "saved with the GJC settings",
    );
    await expect(bridge.setAgentPreferences("gjc", { promptSuggestions: true })).rejects.toThrow("omp setting");
    expect(writes).toEqual([]);
    const agents = await bridge.setAgentPreferences("omp", {
      executable: "/opt/bin/omp",
      promptSuggestions: true,
    });
    expect(agents).toEqual({ omp: { executable: "/opt/bin/omp", promptSuggestions: true } });
    const cleared = await bridge.setAgentPreferences("omp", { executable: "", promptSuggestions: false });
    expect(cleared).toEqual({ omp: { promptSuggestions: false } });
  });

  it("applies the language to the host and tells the app, and runs the desktop hook after saving", async () => {
    const onLanguage = vi.fn();
    const onDesktopIntegration = vi.fn();
    const { bridge, writes } = harness({ onLanguage, onDesktopIntegration });
    await bridge.setLanguage("en");
    expect(onLanguage).toHaveBeenCalledWith("en");
    const current = await bridge.getPreferences();
    const next = { ...current.desktopIntegration, preventSleep: true };
    const saved = await bridge.setDesktopIntegration(next);
    expect(saved.preventSleep).toBe(true);
    expect(onDesktopIntegration).toHaveBeenCalledWith(saved);
    expect(writtenPreferences(writes)).toMatchObject({ desktopIntegration: { preventSleep: true } });
    await bridge.setLanguage("ko");
  });

  it("passes a failing desktop hook through to the caller", async () => {
    const { bridge } = harness({
      onDesktopIntegration: async () => {
        throw new Error("shortcut taken");
      },
    });
    const current = await bridge.getPreferences();
    await expect(bridge.setDesktopIntegration(current.desktopIntegration)).rejects.toThrow("shortcut taken");
  });

  it("reports the viewed session to the app", async () => {
    const onViewedSession = vi.fn();
    const { bridge } = harness({ onViewedSession });
    await bridge.setViewedSession("s1");
    await bridge.setViewedSession(null);
    expect(onViewedSession.mock.calls).toEqual([["s1"], [null]]);
  });
});

describe("savePreferences", () => {
  const candidate = (current: AgentControlPreferences, change: Partial<AgentControlPreferences>) => ({
    ...current,
    ...change,
  });

  it("asks first, then saves only the runtime fields", async () => {
    const onPreferencesSaved = vi.fn(async () => true);
    const { bridge, confirm, writes } = harness({ onPreferencesSaved });
    const current = await bridge.getPreferences();
    const result = await bridge.savePreferences(
      candidate(current, {
        workspace: "/Users/test/other",
        modelPreset: "codex-high",
        permissionHandling: "auto",
        language: "en",
        thoughtsExpanded: true,
        agents: { gjc: { executable: "/usr/local/bin/gjc" } },
      }),
    );
    expect(confirm).toHaveBeenCalledWith(
      "런타임 설정을 적용할까요? GJC 연결이 다시 시작될 수 있습니다.",
      "/Users/test/other · codex-high · auto",
    );
    expect(result.runtimeReconnected).toBe(true);
    expect(result.preferences).toMatchObject({
      workspace: "/Users/test/other",
      modelPreset: "codex-high",
      permissionHandling: "auto",
      language: "ko",
      thoughtsExpanded: false,
      agents: { gjc: { executable: "/usr/local/bin/gjc" } },
    });
    expect(onPreferencesSaved).toHaveBeenCalledWith(result.preferences, current);
    expect(writtenPreferences(writes)).toMatchObject({ workspace: "/Users/test/other" });
  });

  it("clears the GJC executable when it is blank and keeps other agent settings", async () => {
    const { bridge } = harness({
      files: {
        "preferences.json": JSON.stringify({
          workspace: "/Users/test/project",
          agents: { gjc: { executable: "/usr/local/bin/gjc" }, omp: { promptSuggestions: true } },
        }),
      },
    });
    const current = await bridge.getPreferences();
    const result = await bridge.savePreferences(
      candidate(current, { agents: { ...current.agents, gjc: { executable: "" } } }),
    );
    expect(result.preferences.agents).toEqual({ omp: { promptSuggestions: true } });
  });

  it.each([
    ["a workspace that is not a directory", { workspace: "/Users/test/project/plain.txt" }, "Workspace must be"],
    ["a relative workspace", { workspace: "project" }, "Workspace must be"],
    ["an app bundle workspace", { workspace: "/Applications/x.asar" }, "Workspace must be"],
    ["an empty model preset", { modelPreset: "  " }, "GJC model profile"],
    ["a model preset with control characters", { modelPreset: "a\u0007b" }, "GJC model profile"],
    ["an unknown permission mode", { permissionHandling: "yolo" }, "Unsupported GJC permission mode"],
    [
      "a GJC executable that is not executable",
      { agents: { gjc: { executable: "/Users/test/project/plain.txt" } } },
      "GJC executable must be blank",
    ],
    ["a bad language", { language: "fr" }, "UI language must be ko or en"],
    ["a bad tool view", { toolViewMode: "huge" }, "Tool view mode"],
  ])("rejects %s before asking or writing", async (_name, change, message) => {
    const { bridge, confirm, writes } = harness();
    const current = await bridge.getPreferences();
    await expect(bridge.savePreferences({ ...current, ...change } as never)).rejects.toThrow(message);
    expect(confirm).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("does not save when the user declines", async () => {
    const { bridge, confirm, writes } = harness();
    confirm.mockResolvedValueOnce(false);
    const current = await bridge.getPreferences();
    await expect(bridge.savePreferences({ ...current, modelPreset: "other" })).rejects.toThrow("Operation cancelled");
    expect(writes).toEqual([]);
    expect((await bridge.getPreferences()).modelPreset).toBe(current.modelPreset);
  });

  it("applies a model preset without asking, because onboarding chose it", async () => {
    const onPreferencesSaved = vi.fn(async () => false);
    const { bridge, confirm, writes } = harness({ onPreferencesSaved });
    const saved = await bridge.applyModelPreset("claude-opus");
    expect(saved.modelPreset).toBe("claude-opus");
    expect(confirm).not.toHaveBeenCalled();
    expect(writtenPreferences(writes).modelPreset).toBe("claude-opus");
    expect(onPreferencesSaved).toHaveBeenCalledTimes(1);
  });
});

describe("attachments", () => {
  const MIB = 1024 * 1024;

  function sized(name: string, size: number, type = "text/plain"): File {
    const file = new File(["data"], name, { type });
    Object.defineProperty(file, "size", { value: size });
    return file;
  }

  function attachmentHarness() {
    const discarded: string[][] = [];
    const ledger = new NativeAttachmentLedger(async (paths) => {
      discarded.push([...paths]);
    });
    const saved: string[] = [];
    const saveAttachment = vi.fn(async (name: string) => {
      const path = `/data/attachments/${saved.length}-${name}`;
      saved.push(path);
      return path;
    });
    const ctx = harness({ attachments: ledger, saveAttachment });
    return { ...ctx, ledger, discarded, saved, saveAttachment };
  }

  it("keeps the original path of a file read from disk", async () => {
    const { bridge } = attachmentHarness();
    const file = await nativeReadDroppedFile(
      "/Users/me/ideas.md",
      vi.fn(async () => ({ name: "ideas.md", mimeType: "text/markdown", data: "eA==" })) as never,
    );
    expect(await bridge.prepareFiles([file])).toEqual([expect.objectContaining({ originalPath: "/Users/me/ideas.md" })]);
    expect((await bridge.prepareFiles([new File(["x"], "pasted.md")]))[0]).not.toHaveProperty("originalPath");
  });

  it("saves each file once, records its token and path, and removes the file when discarded", async () => {
    const { bridge, discarded, saved } = attachmentHarness();
    const prepared = await bridge.prepareFiles([
      new File(["a"], "notes.md", { type: "text/markdown" }),
      new File(["b"], "data.csv"),
    ]);
    expect(prepared.map((file) => file.name)).toEqual(["notes.md", "data.csv"]);
    expect(prepared.map((file) => (file as { nativePath?: string }).nativePath)).toEqual(saved);
    expect(new Set(prepared.map((file) => file.token)).size).toBe(2);
    await bridge.discardAttachments([prepared[0]!.token]);
    expect(discarded).toEqual([[saved[0]]]);
    await bridge.discardAttachments([prepared[0]!.token]);
    expect(discarded).toHaveLength(1);
  });

  it("skips unnamed files and rejects too many files before saving anything", async () => {
    const { bridge, saveAttachment } = attachmentHarness();
    expect(await bridge.prepareFiles([new File(["x"], "")])).toEqual([]);
    const six = Array.from({ length: 6 }, (_, index) => new File(["x"], `f${index}.txt`));
    await expect(bridge.prepareFiles(six)).rejects.toThrow("Attach at most 5 files per message");
    expect(saveAttachment).not.toHaveBeenCalled();
  });

  it("rejects one file over 25 MiB and a batch over 50 MiB before saving anything", async () => {
    const { bridge, saveAttachment } = attachmentHarness();
    await expect(bridge.prepareFiles([sized("big.bin", 26 * MIB)])).rejects.toThrow("Attachment size limit exceeded");
    await expect(
      bridge.prepareFiles([sized("a.bin", 20 * MIB), sized("b.bin", 20 * MIB), sized("c.bin", 20 * MIB)]),
    ).rejects.toThrow("Attachment size limit exceeded");
    expect(saveAttachment).not.toHaveBeenCalled();
    await expect(bridge.prepareFiles([sized("ok.bin", 25 * MIB)])).resolves.toHaveLength(1);
  });

  it("removes the files already saved when a later one fails", async () => {
    const discarded: string[][] = [];
    const ledger = new NativeAttachmentLedger(async (paths) => {
      discarded.push([...paths]);
    });
    let calls = 0;
    const { bridge } = harness({
      attachments: ledger,
      saveAttachment: async (name: string) => {
        calls += 1;
        if (calls === 2) throw new Error("disk full");
        return `/data/${name}`;
      },
    });
    await expect(
      bridge.prepareFiles([new File(["a"], "one.txt"), new File(["b"], "two.txt"), new File(["c"], "three.txt")]),
    ).rejects.toThrow("disk full");
    expect(discarded).toEqual([["/data/one.txt"]]);
  });

  it("reports a cleanup failure while still raising the original error", async () => {
    const onError = vi.fn();
    const ledger = new NativeAttachmentLedger(async () => {
      throw new Error("cannot delete");
    });
    let calls = 0;
    const { bridge } = harness({
      attachments: ledger,
      onError,
      saveAttachment: async (name: string) => {
        calls += 1;
        if (calls === 2) throw new Error("disk full");
        return `/data/${name}`;
      },
    });
    await expect(bridge.prepareFiles([new File(["a"], "one.txt"), new File(["b"], "two.txt")])).rejects.toThrow("disk full");
    expect(onError).toHaveBeenCalledWith("Attachment cleanup failed", expect.objectContaining({ message: "cannot delete" }));
  });

  it("chooses file MIME types from the extension", async () => {
    const { bridge } = attachmentHarness();
    const prepared = await bridge.prepareFiles([
      new File(["a"], "notes.md"),
      new File(["b"], "config.toml", { type: "" }),
      new File(["c"], "README"),
    ]);
    expect(prepared.map((file) => file.mimeType)).toEqual([
      "text/markdown",
      "application/toml",
      "application/octet-stream",
    ]);
  });

  it("validates image extensions and rejects a single image over 10 MiB", async () => {
    const { bridge } = attachmentHarness();
    await expect(bridge.prepareImages([new File(["x"], "notes.txt", { type: "text/plain" })])).rejects.toThrow(
      "notes.txt은(는) 지원하는 이미지 형식이 아닙니다",
    );
    await expect(bridge.prepareImages([sized("big.png", 11 * MIB, "image/png")])).rejects.toThrow(
      "big.png은(는) 10 MiB 제한을 초과합니다",
    );
    const [image] = await bridge.prepareImages([new File(["img"], "photo.jpg", { type: "" })]);
    expect(image?.mimeType).toBe("image/jpeg");
  });

  it("limits images to six per message and 50 MiB in total, and keeps their data in memory", async () => {
    const { bridge, saveAttachment } = attachmentHarness();
    const images = Array.from({ length: 6 }, (_, index) => new File(["img"], `i${index}.png`, { type: "image/png" }));
    const prepared = await bridge.prepareImages(images);
    expect(prepared).toHaveLength(6);
    expect(prepared[0]).toMatchObject({ name: "i0.png", mimeType: "image/png", data: "aW1n" });
    await expect(bridge.prepareImages([...images, images[0]!])).rejects.toThrow("Attach at most 6 images per message");
    await expect(
      bridge.prepareImages([sized("a.png", 30 * MIB, "image/png"), sized("b.png", 30 * MIB, "image/png")]),
    ).rejects.toThrow("Attachment size limit exceeded");
    expect(saveAttachment).not.toHaveBeenCalled();
  });

  it("ignores image tokens and tokens it never issued when discarding", async () => {
    const { bridge, discarded } = attachmentHarness();
    const [image] = await bridge.prepareImages([new File(["img"], "i.png", { type: "image/png" })]);
    await bridge.discardAttachments([image!.token!, "native-file-unknown"]);
    expect(discarded).toEqual([]);
  });

  it("rejects malformed token lists", async () => {
    const { bridge, discarded } = attachmentHarness();
    await expect(bridge.discardAttachments([])).rejects.toThrow("첨부 권한이 올바르지 않습니다");
    await expect(bridge.discardAttachments(["bad token"])).rejects.toThrow("첨부 권한이 올바르지 않습니다");
    await expect(bridge.discardAttachments([1 as never])).rejects.toThrow("첨부 권한이 올바르지 않습니다");
    await expect(
      bridge.discardAttachments(Array.from({ length: 12 }, (_, index) => `token-${index}`)),
    ).rejects.toThrow("첨부 권한이 올바르지 않습니다");
    await expect(bridge.discardAttachments("native-file-x" as never)).rejects.toThrow("첨부 권한이 올바르지 않습니다");
    expect(discarded).toEqual([]);
  });

  it("does not delete a file whose token the sender has already released", async () => {
    const { bridge, ledger, discarded } = attachmentHarness();
    const [prepared] = await bridge.prepareFiles([new File(["a"], "sent.txt")]);
    ledger.forget([prepared!.token]);
    await bridge.discardAttachments([prepared!.token]);
    expect(discarded).toEqual([]);
  });
});

describe("workspace picker", () => {
  it("uses the Tauri directory picker", async () => {
    const { bridge } = harness();
    expect(await bridge.chooseWorkspace("/Users/test/project")).toBe("/Users/test/other");
    expect(mocks.open).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      defaultPath: "/Users/test",
      title: "프로젝트 폴더 선택",
    });
  });
});

describe("project settings", () => {
  const worktree = { newSessionWorktree: true, setupScript: "", copyFiles: [".env"] };

  it("stores settings under the project's Git root in the Electron format", async () => {
    const { bridge, writes } = harness({
      resolveProjectRoot: async (path) => (path.startsWith("/repo/") ? "/repo" : path),
    });
    const entries = await bridge.setProjectSettings("/repo/packages/app", worktree);
    expect(entries).toEqual([{ root: "/repo", settings: worktree }]);
    expect(JSON.parse(writes.at(-1)!.content)).toEqual({ projects: { "/repo": worktree } });
    expect(await bridge.listProjectSettings()).toEqual(entries);
  });

  it("drops a project whose settings return to the defaults", async () => {
    const { bridge, writes } = harness();
    await bridge.setProjectSettings("/repo", worktree);
    const entries = await bridge.setProjectSettings("/repo", { newSessionWorktree: false, setupScript: "", copyFiles: [] });
    expect(entries).toEqual([]);
    expect(JSON.parse(writes.at(-1)!.content)).toEqual({ projects: {} });
  });

  it("reads both the Electron file and the earlier flat native file", async () => {
    const electron = harness({
      files: { "project-settings.json": JSON.stringify({ projects: { "/a": worktree, "/b": { newSessionWorktree: false } } }) },
    });
    expect(await electron.bridge.listProjectSettings()).toEqual([{ root: "/a", settings: worktree }]);
    const flat = harness({ files: { "project-settings.json": JSON.stringify({ "/c": worktree }) } });
    expect(await flat.bridge.listProjectSettings()).toEqual([{ root: "/c", settings: worktree }]);
  });

  it("asks before saving a changed setup script, with the script in the detail", async () => {
    const { bridge, confirm } = harness();
    const script = "npm ci";
    await bridge.setProjectSettings("/repo", { ...worktree, setupScript: script });
    expect(confirm).toHaveBeenCalledWith(
      "setup 스크립트를 저장할까요? 이 프로젝트의 새 worktree를 만들 때마다 실행됩니다.",
      `/repo\n\n${script}`,
    );
    confirm.mockClear();
    await bridge.setProjectSettings("/repo", { ...worktree, setupScript: script, copyFiles: [] });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("truncates a long script in the confirmation and keeps nothing when declined", async () => {
    const { bridge, confirm, writes } = harness();
    confirm.mockResolvedValueOnce(false);
    const script = "x".repeat(3000);
    await expect(bridge.setProjectSettings("/repo", { ...worktree, setupScript: script })).rejects.toThrow(
      "Operation cancelled",
    );
    expect(confirm.mock.calls[0]![1]).toBe(`/repo\n\n${"x".repeat(1500)}…`);
    expect(writes).toEqual([]);
    expect(await bridge.listProjectSettings()).toEqual([]);
  });

  it("rejects an invalid path or settings before anything else", async () => {
    const { bridge, confirm, writes } = harness();
    await expect(bridge.setProjectSettings("relative", worktree)).rejects.toThrow("Project path is invalid");
    await expect(bridge.setProjectSettings("/a\nb", worktree)).rejects.toThrow("Project path is invalid");
    await expect(bridge.setProjectSettings("/repo", { ...worktree, copyFiles: ["../x"] })).rejects.toThrow(
      "Project copy path is invalid",
    );
    await expect(bridge.setProjectSettings("/repo", null as never)).rejects.toThrow("Project settings are required");
    expect(confirm).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it("reports the worktree root for a Git workspace whose project uses worktrees", async () => {
    mocks.nativeInspectWorkspace.mockResolvedValue({ broad: false, git: true });
    const { bridge } = harness({
      resolveProjectRoot: async () => "/repo",
      files: { "project-settings.json": JSON.stringify({ projects: { "/repo": worktree } }) },
    });
    expect(await bridge.inspectWorkspace("/repo/packages/app")).toEqual({
      broad: false,
      git: true,
      newSessionWorktreeRoot: "/repo",
    });
    expect(await bridge.inspectWorkspace("relative")).toEqual({ broad: false, git: false });
  });

  it("falls back to the plain inspection when the project lookup fails", async () => {
    mocks.nativeInspectWorkspace.mockResolvedValue({ broad: false, git: true });
    const onError = vi.fn();
    const { bridge } = harness({
      resolveProjectRoot: async () => {
        throw new Error("git missing");
      },
      onError,
    });
    expect(await bridge.inspectWorkspace("/repo")).toEqual({ broad: false, git: true });
    expect(onError).toHaveBeenCalledWith("Project settings lookup failed", expect.any(Error));
  });
});

describe("environment", () => {
  const environmentInvoke = (answers: Record<string, unknown>) =>
    async (command: string): Promise<unknown> => {
      if (command in answers) return answers[command];
      throw new Error(`unexpected command ${command}`);
    };

  const ready = {
    native_locate_tool: "/opt/homebrew/bin/gh",
    native_gjc_resolve: "/usr/local/bin/gjc",
    native_path_info: [{ path: "/usr/local/bin/gjc", kind: "file", executable: true, shebang: false }],
    native_run_probe: { found: true, exitCode: 0, stdout: "gjc/0.19.0\n", stderr: "" },
    native_gjc_models_file: null,
  };

  it("reports every check and remembers that the launch check passed", async () => {
    const harnessed = harness();
    harnessed.invokeNative.mockImplementation(environmentInvoke(ready));
    expect(await harnessed.bridge.environmentCheckDue()).toBe(true);
    const report = await harnessed.bridge.checkEnvironment();
    expect(report.rows.map((row) => row.id)).toEqual(["gjc", "provider-login", "model-preset", "gh", "tailscale"]);
    expect(harnessed.writes.find((write) => write.file === "environment-state.json")?.content).toBe(
      '{"environmentReady":true}',
    );
    expect(await harnessed.bridge.environmentCheckDue()).toBe(false);
  });

  it("stays due while the launch check fails", async () => {
    const harnessed = harness({
      files: {
        "preferences.json": JSON.stringify({
          workspace: "/Users/test/project",
          newSession: { agentKind: "gjc", surface: "chat" },
        }),
      },
    });
    harnessed.invokeNative.mockImplementation(
      environmentInvoke({
        native_locate_tool: null,
        native_gjc_resolve: null,
        native_path_info: [],
        native_run_probe: { found: false },
        native_gjc_models_file: null,
      }),
    );
    const report = await harnessed.bridge.checkEnvironment();
    expect(report.ready).toBe(false);
    expect(report.rows[0]).toMatchObject({ id: "gjc", status: "missing", problem: "not-found" });
    expect(harnessed.writes.some((write) => write.file === "environment-state.json")).toBe(false);
    expect(await harnessed.bridge.environmentCheckDue()).toBe(true);
  });

  it("never asks for the check during a smoke run, and not after an earlier pass", async () => {
    expect(await harness({ smokeMode: async () => true }).bridge.environmentCheckDue()).toBe(false);
    const passed = harness({ files: { "environment-state.json": '{"environmentReady":true}' } });
    expect(await passed.bridge.environmentCheckDue()).toBe(false);
  });

  it("requires GJC only when it is the chosen agent", async () => {
    const harnessed = harness({
      files: { "preferences.json": JSON.stringify({ workspace: "/Users/test/project", newSession: { agentKind: "gjc", surface: "chat" } }) },
    });
    harnessed.invokeNative.mockImplementation(
      environmentInvoke({
        native_locate_tool: null,
        native_gjc_resolve: null,
        native_path_info: [],
        native_run_probe: { found: false },
        native_gjc_models_file: null,
      }),
    );
    const report = await harnessed.bridge.checkEnvironment();
    expect(report.rows.find((row) => row.id === "gjc")?.required).toBe(true);
  });

  it("surfaces a native failure to the settings screen", async () => {
    const harnessed = harness();
    harnessed.invokeNative.mockRejectedValue(new Error("denied"));
    await expect(harnessed.bridge.checkEnvironment()).rejects.toThrow("denied");
  });
});

describe("updates", () => {
  const withAsset: AppUpdateStatus = {
    state: "available",
    currentVersion: "1.0.0",
    latestVersion: "1.1.0",
    releaseUrl: "https://github.com/o/r/releases/tag/v1.1.0",
    checkedAtMs: 1,
    asset: { archiveUrl: "https://x/a.zip", checksumUrl: "https://x/a.zip.sha256", archiveName: "a.zip" },
  };

  function monitor(status: AppUpdateStatus) {
    return new NativeAppUpdateMonitor({
      currentVersion: "1.0.0",
      fetchStatus: async () => status,
      announced: { get: async () => undefined, set: async () => undefined },
      notify: async () => undefined,
      onError: () => undefined,
    });
  }

  it("shows the update state and strips the installer for an unbundled build", async () => {
    const { bridge } = harness({ appUpdates: monitor(withAsset) });
    expect((await bridge.getAppUpdateStatus()).state).toBe("unchecked");
    const status = await bridge.checkAppUpdate();
    expect(status.state).toBe("available");
    expect(status).not.toHaveProperty("asset");
    await expect(bridge.installAppUpdate()).rejects.toThrow("설치할 수 없습니다");
  });

  it("keeps the installer for a bundled build and installs after the user agrees", async () => {
    const harnessed = harness({ appUpdates: monitor(withAsset), packaged: async () => true });
    harnessed.invokeNative.mockResolvedValue({ state: "restarting", version: "1.1.0" });
    expect(await harnessed.bridge.checkAppUpdate()).toHaveProperty("asset");
    await expect(harnessed.bridge.installAppUpdate()).resolves.toEqual({ state: "restarting", version: "1.1.0" });
    expect(harnessed.confirm).toHaveBeenCalledWith(
      "Themis를 새 버전으로 바꾸고 앱을 다시 열까요? 지금 열린 세션은 앱이 다시 뜬 뒤에도 남아 있습니다.",
      undefined,
    );
    expect(harnessed.invokeNative).toHaveBeenCalledWith("native_app_update_install", {});
  });

  it("does not install when the user declines", async () => {
    const harnessed = harness({ appUpdates: monitor(withAsset), packaged: async () => true });
    harnessed.confirm.mockResolvedValueOnce(false);
    await expect(harnessed.bridge.installAppUpdate()).rejects.toThrow("Operation cancelled");
    expect(harnessed.invokeNative).not.toHaveBeenCalled();
  });

  it("falls back to an unreachable status through the default monitor when the check fails", async () => {
    const onError = vi.fn();
    const harnessed = harness({ onError });
    harnessed.invokeNative.mockRejectedValue(new Error("offline"));
    const status = await harnessed.bridge.checkAppUpdate();
    expect(status).toMatchObject({ state: "unknown", reason: "unreachable", currentVersion: "1.0.0" });
    expect(onError).toHaveBeenCalledWith("App update check failed", expect.any(Error));
  });

  it("asks before updating GJC and then lets the app reconnect", async () => {
    const onGjcUpdated = vi.fn(async () => undefined);
    const harnessed = harness({ onGjcUpdated });
    const status = { currentVersion: "1", latestVersion: "2", updateAvailable: true };
    harnessed.invokeNative.mockResolvedValue(status);
    await expect(harnessed.bridge.installGjcUpdate()).resolves.toEqual(status);
    expect(harnessed.confirm).toHaveBeenCalledWith("GJC를 업데이트할까요? 업데이트 후 GJC runtime이 다시 연결됩니다.", undefined);
    expect(harnessed.invokeNative).toHaveBeenCalledWith("native_gjc_update_install", {});
    expect(onGjcUpdated).toHaveBeenCalledTimes(1);
    harnessed.confirm.mockResolvedValueOnce(false);
    harnessed.invokeNative.mockClear();
    await expect(harnessed.bridge.installGjcUpdate()).rejects.toThrow("Operation cancelled");
    expect(harnessed.invokeNative).not.toHaveBeenCalled();
    await harnessed.bridge.checkGjcUpdate();
    expect(harnessed.invokeNative).toHaveBeenCalledWith("native_gjc_update_check", {});
  });
});

describe("GJC settings", () => {
  function gjcHarness(onApplied?: TauriSettingsBridgeOptions["onGjcSettingsApplied"]) {
    const listing: Record<string, { type: string; value: unknown }> = {
      "retry.enabled": { type: "boolean", value: true },
      "retry.maxRetries": { type: "number", value: 3 },
      "sdk.promptDeadlineMs": { type: "number", value: 1000 },
    };
    const calls: string[][] = [];
    const runGjc = vi.fn(async (args: string[]) => {
      calls.push(args);
      if (args[1] === "set") {
        const entry = listing[args[2]!]!;
        entry.value = entry.type === "boolean" ? args[3] === "true" : Number(args[3]);
      }
      return JSON.stringify(listing);
    });
    return { ...harness({ runGjc, ...(onApplied ? { onGjcSettingsApplied: onApplied } : {}) }), calls, runGjc };
  }

  it("lists only the editable settings through the GJC executable", async () => {
    const { bridge, calls } = gjcHarness();
    expect(await bridge.listGjcSettings()).toEqual([
      { key: "retry.enabled", type: "boolean", value: true },
      { key: "retry.maxRetries", type: "number", value: 3 },
    ]);
    expect(calls).toEqual([["config", "list", "--json"]]);
  });

  it("asks, writes each change and lets the app apply them live", async () => {
    const onApplied = vi.fn(async () => undefined);
    const { bridge, calls, confirm } = gjcHarness(onApplied);
    const next = await bridge.applyGjcSettings([
      { key: "retry.enabled", value: false },
      { key: "retry.maxRetries", value: 5 },
    ]);
    expect(confirm).toHaveBeenCalledWith(
      "GJC 설정을 바꿀까요?",
      "터미널의 GJC에도 같이 적용됩니다.\n\nretry.enabled = false\nretry.maxRetries = 5",
    );
    expect(calls).toContainEqual(["config", "set", "retry.enabled", "false"]);
    expect(calls).toContainEqual(["config", "set", "retry.maxRetries", "5"]);
    expect(next.find((setting) => setting.key === "retry.maxRetries")?.value).toBe(5);
    expect(onApplied).toHaveBeenCalledWith([
      { key: "retry.enabled", value: false },
      { key: "retry.maxRetries", value: 5 },
    ]);
  });

  it("refuses a setting that is not offered, before changing anything", async () => {
    const { bridge, calls } = gjcHarness();
    await expect(
      bridge.applyGjcSettings([
        { key: "retry.enabled", value: false },
        { key: "sdk.promptDeadlineMs", value: 1 },
      ]),
    ).rejects.toThrow("cannot be changed here");
    expect(calls.some((args) => args[1] === "set")).toBe(false);
  });

  it("refuses a wrong value type and malformed change lists", async () => {
    const { bridge, calls, confirm } = gjcHarness();
    await expect(bridge.applyGjcSettings([{ key: "retry.enabled", value: 1 }])).rejects.toThrow("needs a boolean");
    await expect(bridge.applyGjcSettings([])).rejects.toThrow("non-empty list");
    await expect(bridge.applyGjcSettings([{ key: "bad key", value: true }])).rejects.toThrow("Invalid GJC setting key");
    await expect(bridge.applyGjcSettings([{ key: "retry.maxRetries", value: Number.NaN }])).rejects.toThrow("Invalid value");
    expect(calls.some((args) => args[1] === "set")).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("changes nothing when the user declines", async () => {
    const { bridge, calls, confirm } = gjcHarness();
    confirm.mockResolvedValueOnce(false);
    await expect(bridge.applyGjcSettings([{ key: "retry.enabled", value: false }])).rejects.toThrow("Operation cancelled");
    expect(calls).toEqual([]);
  });

  it("runs the native GJC command with the configured executable when no runner is injected", async () => {
    const harnessed = harness();
    harnessed.invokeNative.mockResolvedValue(JSON.stringify({ "retry.enabled": { type: "boolean", value: true } }));
    await harnessed.bridge.listGjcSettings();
    expect(harnessed.invokeNative).toHaveBeenCalledWith("native_gjc_run", {
      args: ["config", "list", "--json"],
      timeoutMs: 30_000,
    });
  });
});

describe("system information", () => {
  it("merges the legacy import details from the native app", async () => {
    const harnessed = harness();
    harnessed.invokeNative.mockResolvedValue({
      migration: { from: "/Users/me/Library/Application Support/Peacock", migratedAtMs: 1_700_000_000_000, files: 3, bytes: 99 },
      legacyUserData: "/Users/me/Library/Application Support/Peacock",
    });
    expect(await harnessed.bridge.getSystemInfo()).toEqual({
      appVersion: "1.0.0",
      userData: "/data",
      migration: {
        from: "/Users/me/Library/Application Support/Peacock",
        migratedAt: "2023-11-14T22:13:20.000Z",
        files: 3,
        bytes: 99,
      },
      legacyUserData: "/Users/me/Library/Application Support/Peacock",
    });
  });

  it("omits migration details when there is nothing to show", async () => {
    const harnessed = harness();
    harnessed.invokeNative.mockResolvedValue({});
    expect(await harnessed.bridge.getSystemInfo()).toEqual({ appVersion: "1.0.0", userData: "/data" });
  });
});

describe("command rules and shortcut", () => {
  it("delegates command rules to the rules store and validates removal arguments", async () => {
    const listing: ProjectCommandRules[] = [
      {
        root: "/work",
        rules: [{ tool: "bash", prefix: "npm test", decision: "allow", createdAt: "2026-01-01T00:00:00.000Z" }],
      },
    ];
    const { bridge, rules } = harness();
    rules.list.mockResolvedValue(listing);
    expect(await bridge.listCommandRules()).toEqual(listing);
    expect(await bridge.removeCommandRule("/work", "npm test")).toEqual([]);
    expect(rules.remove).toHaveBeenCalledWith("/work", "npm test");
    await expect(bridge.removeCommandRule("", "x")).rejects.toThrow("Command rule project is invalid");
    await expect(bridge.removeCommandRule("/work", "")).rejects.toThrow("Command rule prefix is invalid");
    expect(rules.remove).toHaveBeenCalledTimes(1);
  });

  it("reads the quick input shortcut status from the native shortcut", async () => {
    const harnessed = harness();
    harnessed.invokeNative.mockResolvedValue({ state: "registered", accelerator: "Alt+Space" });
    expect(await harnessed.bridge.quickInputShortcutStatus()).toEqual({ state: "registered", accelerator: "Alt+Space" });
    expect(harnessed.invokeNative).toHaveBeenCalledWith("native_quick_shortcut_status", {});
  });
});

describe("host text", () => {
  it("translates confirmations, placeholders and end-workflow prompts in English", () => {
    try {
      setHostLanguage("en");
      expect(hostText("세션을 삭제할까요?")).toBe("Delete this session?");
      expect(hostText("프로젝트 폴더 선택")).toBe("Choose project folder");
      expect(hostText("에이전트가 브라우저에서 도움을 요청했습니다")).toBe(
        "An agent asked for your help in the browser",
      );
      expect(hostFormat("worktree 삭제: {0}", ["/tmp/wt"])).toBe("Remove worktree: /tmp/wt");
      expect(hostFormat("새 리뷰 {0}건: {1}", [2, "alice"])).toBe("2 new reviews: alice");
      expect(hostText(END_WORKFLOW_DETAIL)).toBe(
        "Its progress is cleared, and any response still running stops with it.",
      );
      expect(hostText(endWorkflowMessage("ralplan"))).toBe("End the ralplan workflow?");
    } finally {
      setHostLanguage("ko");
    }
    expect(hostText("세션을 삭제할까요?")).toBe("세션을 삭제할까요?");
  });
});
