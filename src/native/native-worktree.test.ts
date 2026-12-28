import { describe, expect, it } from "vitest";
import {
  createNativeWorktree,
  excludeGjcState,
  worktreeSetupReport,
} from "./native-worktree";

interface Call {
  command: string;
  args: Record<string, unknown>;
}

function fakeInvoke(options: {
  store?: string | null;
  prepare?: unknown;
  prepareError?: string;
  exclude?: unknown;
}) {
  const calls: Call[] = [];
  const invokeNative = (async (command: string, args: Record<string, unknown> = {}) => {
    calls.push({ command, args });
    switch (command) {
      case "native_repo_run": {
        const argv = args.args as string[];
        if (argv[0] === "rev-parse" && argv[1] === "--show-toplevel")
          return { stdout: "/work/repo\n", stderr: "", code: 0 };
        if (argv[0] === "rev-parse") return { stdout: "", stderr: "", code: 1 };
        if (argv[0] === "remote") return { stdout: "", stderr: "", code: 0 };
        if (argv[0] === "for-each-ref") return { stdout: "", stderr: "", code: 0 };
        return { stdout: "", stderr: "", code: 0 };
      }
      case "native_store_read":
        return options.store ?? null;
      case "native_exclude_gjc_state":
        return options.exclude ?? true;
      case "native_worktree_prepare":
        if (options.prepareError) throw new Error(options.prepareError);
        return options.prepare ?? {};
      default:
        throw new Error("unexpected " + command);
    }
  }) as never;
  return { calls, invokeNative };
}

const request = { workspace: "/work/repo/packages/app", suffix: "abc-1" };

describe("createNativeWorktree", () => {
  it("creates the managed worktree and keeps the .gjc state out of git", async () => {
    const { calls, invokeNative } = fakeInvoke({});
    const created = await createNativeWorktree(request, invokeNative);
    expect(created.worktree).toEqual({
      sourceWorkspace: "/work/repo",
      path: "/work/repo.gajae-worktrees/abc-1",
      branch: "peacock/abc-1",
      managed: true,
      createdBranch: true,
    });
    expect(created).not.toHaveProperty("setup");
    expect(
      calls.find((call) => call.command === "native_repo_run" && (call.args.args as string[])[0] === "worktree")
        ?.args.args,
    ).toEqual(["worktree", "add", "-b", "peacock/abc-1", "/work/repo.gajae-worktrees/abc-1"]);
    expect(calls.find((call) => call.command === "native_exclude_gjc_state")?.args).toEqual({
      workspace: "/work/repo.gajae-worktrees/abc-1",
    });
    expect(calls.some((call) => call.command === "native_worktree_prepare")).toBe(false);
  });

  it("asks git nothing about a branch the caller just named", async () => {
    const { calls, invokeNative } = fakeInvoke({});
    const created = await createNativeWorktree({ ...request, branch: "peacock/delegate-dlg-1" }, invokeNative, { freshBranch: true });
    expect(calls.filter((call) => call.command === "native_repo_run").map((call) => call.args.args)).toEqual([
      ["rev-parse", "--show-toplevel"],
      ["worktree", "add", "-b", "peacock/delegate-dlg-1", "/work/repo.gajae-worktrees/abc-1"],
    ]);
    expect(created.worktree.createdBranch).toBe(true);
  });

  it("copies files and runs the project's setup script for every new worktree", async () => {
    const store = JSON.stringify({
      "/work/repo": { newSessionWorktree: true, setupScript: "npm ci", copyFiles: [".env", "config/local.json"] },
    });
    const { calls, invokeNative } = fakeInvoke({
      store,
      prepare: {
        copy: { copied: [".env"], skipped: [{ path: "config/local.json", reason: "missing" }] },
        setup: { status: "ok", exitCode: 0, output: "done", durationMs: 5 },
      },
    });
    const created = await createNativeWorktree(request, invokeNative);
    const prepare = calls.find((call) => call.command === "native_worktree_prepare");
    expect(prepare?.args).toEqual({
      sourceRoot: "/work/repo",
      worktreePath: "/work/repo.gajae-worktrees/abc-1",
      branch: "peacock/abc-1",
      copyFiles: [".env", "config/local.json"],
      setupScript: "npm ci",
    });
    expect(created.setup).toBeUndefined();
  });

  it("uses the settings stored under the workspace when the repository root has none", async () => {
    const store = JSON.stringify({
      "/work/repo/packages/app": { newSessionWorktree: false, setupScript: "make", copyFiles: [] },
    });
    const { calls, invokeNative } = fakeInvoke({ store, prepare: {} });
    await createNativeWorktree(request, invokeNative);
    expect(calls.find((call) => call.command === "native_worktree_prepare")?.args).toMatchObject({
      setupScript: "make",
      copyFiles: [],
    });
  });

  describe("project settings stored in the Electron format", () => {
    const settings = { newSessionWorktree: true, setupScript: "npm ci", copyFiles: [".env"] };
    const prepareOf = (calls: Call[]) => calls.find((call) => call.command === "native_worktree_prepare")?.args;

    it("reads the settings nested under projects for the repository root", async () => {
      const store = JSON.stringify({ projects: { "/work/repo": settings } });
      const { calls, invokeNative } = fakeInvoke({ store, prepare: {} });
      await createNativeWorktree(request, invokeNative);
      expect(prepareOf(calls)).toMatchObject({
        sourceRoot: "/work/repo",
        setupScript: "npm ci",
        copyFiles: [".env"],
      });
    });

    it("falls back to the workspace key inside projects when the root has none", async () => {
      const store = JSON.stringify({
        projects: { "/work/repo/packages/app": { newSessionWorktree: false, setupScript: "make", copyFiles: [] } },
      });
      const { calls, invokeNative } = fakeInvoke({ store, prepare: {} });
      await createNativeWorktree(request, invokeNative);
      expect(prepareOf(calls)).toMatchObject({ setupScript: "make", copyFiles: [] });
    });

    it("prefers the repository root over the workspace inside projects", async () => {
      const store = JSON.stringify({
        projects: {
          "/work/repo/packages/app": { newSessionWorktree: false, setupScript: "make", copyFiles: [] },
          "/work/repo": settings,
        },
      });
      const { calls, invokeNative } = fakeInvoke({ store, prepare: {} });
      await createNativeWorktree(request, invokeNative);
      expect(prepareOf(calls)).toMatchObject({ setupScript: "npm ci" });
    });

    it("does not mistake a project literally named projects, or a flat root key next to projects, for settings", async () => {
      const store = JSON.stringify({ projects: {}, "/work/repo": settings });
      const { calls, invokeNative } = fakeInvoke({ store });
      const created = await createNativeWorktree(request, invokeNative);
      expect(prepareOf(calls)).toBeUndefined();
      expect(created).not.toHaveProperty("setup");
    });

    it("prepares nothing when the nested entry is the default settings", async () => {
      const store = JSON.stringify({
        projects: { "/work/repo": { newSessionWorktree: false, setupScript: "", copyFiles: [] } },
      });
      const { calls, invokeNative } = fakeInvoke({ store });
      await createNativeWorktree(request, invokeNative);
      expect(prepareOf(calls)).toBeUndefined();
    });

    it("still reads the earlier flat file", async () => {
      const store = JSON.stringify({ "/work/repo": settings });
      const { calls, invokeNative } = fakeInvoke({ store, prepare: {} });
      await createNativeWorktree(request, invokeNative);
      expect(prepareOf(calls)).toMatchObject({ setupScript: "npm ci", copyFiles: [".env"] });
    });
  });

  it("reports copy problems and a failing setup script without failing the session", async () => {
    const { invokeNative } = fakeInvoke({
      store: JSON.stringify({ "/work/repo": { newSessionWorktree: false, setupScript: "exit 3", copyFiles: ["a", "b", "c"] } }),
      prepare: {
        copy: {
          copied: [],
          skipped: [
            { path: "a", reason: "symlink" },
            { path: "b", reason: "tracked" },
            { path: "c", reason: "too-large" },
          ],
        },
        setup: { status: "failed", exitCode: 3, output: "boom\n", durationMs: 7 },
      },
    });
    const created = await createNativeWorktree(request, invokeNative);
    expect(created.setup).toEqual({
      copyProblems: [
        { path: "a", reason: "symlink" },
        { path: "c", reason: "too-large" },
      ],
      setup: { status: "failed", exitCode: 3, output: "boom" },
    });
  });

  it("reports a preparation that could not run instead of hiding it", async () => {
    const withScript = fakeInvoke({
      store: JSON.stringify({ "/work/repo": { newSessionWorktree: false, setupScript: "npm ci", copyFiles: ["a"] } }),
      prepareError: "Command native_worktree_prepare not found",
    });
    const scripted = await createNativeWorktree(request, withScript.invokeNative);
    expect(scripted.setup).toEqual({
      copyProblems: [{ path: "a", reason: "failed" }],
      setup: { status: "error", output: "Command native_worktree_prepare not found" },
    });
    const copyOnly = fakeInvoke({
      store: JSON.stringify({ "/work/repo": { newSessionWorktree: false, setupScript: "", copyFiles: ["a"] } }),
      prepareError: "denied",
    });
    expect((await createNativeWorktree(request, copyOnly.invokeNative)).setup).toEqual({
      copyProblems: [{ path: "a", reason: "failed" }],
    });
  });

  it("lets a caller supply the project settings", async () => {
    const { calls, invokeNative } = fakeInvoke({ prepare: {} });
    await createNativeWorktree(request, invokeNative, {
      readProjectSettings: async (roots) => {
        expect(roots).toEqual(["/work/repo", "/work/repo/packages/app"]);
        return { newSessionWorktree: false, setupScript: "echo hi", copyFiles: [] };
      },
    });
    expect(calls.some((call) => call.command === "native_store_read")).toBe(false);
    expect(calls.find((call) => call.command === "native_worktree_prepare")?.args).toMatchObject({
      setupScript: "echo hi",
    });
  });
});

describe("worktreeSetupReport", () => {
  it("is empty when everything worked or was only benignly skipped", () => {
    expect(worktreeSetupReport({})).toBeUndefined();
    expect(
      worktreeSetupReport({
        copy: {
          copied: ["a"],
          skipped: [
            { path: "b", reason: "missing" },
            { path: "c", reason: "tracked" },
            { path: "d", reason: "exists" },
          ],
        },
        setup: { status: "ok", exitCode: 0, output: "fine" },
      }),
    ).toBeUndefined();
  });

  it("keeps only the tail of a long setup output", () => {
    const report = worktreeSetupReport({
      setup: { status: "timeout", output: "x".repeat(5000) + "tail" },
    });
    expect(report?.setup?.status).toBe("timeout");
    expect(report?.setup?.output).toHaveLength(2000);
    expect(report?.setup?.output.endsWith("tail")).toBe(true);
  });
});

describe("excludeGjcState", () => {
  it("reports whether the pattern is in place and never throws", async () => {
    const ok = fakeInvoke({ exclude: true });
    expect(await excludeGjcState("/work/repo", ok.invokeNative)).toBe(true);
    const failing = (async () => {
      throw new Error("no");
    }) as never;
    expect(await excludeGjcState("/work/repo", failing)).toBe(false);
    expect(await excludeGjcState("relative", ok.invokeNative)).toBe(false);
  });
});
