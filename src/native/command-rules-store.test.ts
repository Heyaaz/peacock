import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  stored: null as string | null,
  nativeStoreRead: vi.fn(),
  nativeStoreWrite: vi.fn(),
  nativeRepoRun: vi.fn(),
}));

vi.mock("./native-bridge", () => ({
  nativeStoreRead: mocks.nativeStoreRead,
  nativeStoreWrite: mocks.nativeStoreWrite,
  nativeRepoRun: mocks.nativeRepoRun,
}));

import { createNativeCommandRulesStore, createProjectRootResolver } from "./command-rules-store";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.stored = null;
  mocks.nativeStoreRead.mockImplementation(async () => mocks.stored);
  mocks.nativeStoreWrite.mockImplementation(async (_name: string, content: string) => {
    mocks.stored = content;
  });
});

describe("native command rules", () => {
  it("keys rules by the repository's main worktree like the desktop app", async () => {
    const roots: Record<string, string> = { "/repo.gajae-worktrees/a": "/repo", "/repo/sub": "/repo" };
    const store = createNativeCommandRulesStore(async (path) => roots[path] ?? path);
    await store.add("/repo.gajae-worktrees/a", "npm test", "allow");
    expect(JSON.parse(mocks.stored!)).toEqual({
      projects: { "/repo": [expect.objectContaining({ prefix: "npm test", decision: "allow" })] },
    });
    expect((await store.rulesForWorkspace("/repo/sub")).map((rule) => rule.prefix)).toEqual(["npm test"]);
    expect(await store.rulesForWorkspace("/other")).toEqual([]);
  });

  it("normalizes prefixes when adding and rejecting invalid ones", async () => {
    const store = createNativeCommandRulesStore(async (path) => path);
    await store.add("/repo", "  npm   test  ", "allow");
    const [project] = await store.list();
    expect(project?.rules[0]?.prefix).toBe("npm test");
    await expect(store.add("/repo", "npm test && rm -rf /", "reject")).rejects.toThrow(
      "Command rule prefix is invalid",
    );
    const [afterInvalid] = await store.list();
    expect(afterInvalid?.rules).toHaveLength(1);
    await store.remove("/repo", "  npm   test  ");
    expect(await store.list()).toEqual([]);
  });

  it("serializes concurrent mutations without dropping rules", async () => {
    const store = createNativeCommandRulesStore(async (path) => path);
    await Promise.all([
      store.add("/repo", "npm test", "allow"),
      store.add("/repo", "git status", "allow"),
      store.add("/repo", "rm -rf", "reject"),
    ]);
    const [project] = await store.list();
    expect(project?.rules.map((rule) => rule.prefix).sort()).toEqual([
      "git status",
      "npm test",
      "rm -rf",
    ]);
  });

  it("resolves a project root from git worktree list and caches the answer", async () => {
    let now = 0;
    const run = vi.fn(async (_program: "git" | "gh", _args: readonly string[], cwd: string) =>
      cwd === "/plain"
        ? { stdout: "", stderr: "fatal: not a git repository", code: 128 }
        : { stdout: "worktree /repo\nHEAD 1\nbranch refs/heads/main\n\nworktree /repo.gajae-worktrees/a\nHEAD 2\n", stderr: "", code: 0 },
    );
    const resolve = createProjectRootResolver(run, () => now);
    expect(await resolve("/repo.gajae-worktrees/a")).toBe("/repo");
    expect(await resolve("/repo.gajae-worktrees/a")).toBe("/repo");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith("git", ["worktree", "list", "--porcelain"], "/repo.gajae-worktrees/a");
    now = 60_000;
    await resolve("/repo.gajae-worktrees/a");
    expect(run).toHaveBeenCalledTimes(2);
    expect(await resolve("/plain")).toBe("/plain");
    expect(await resolve("relative")).toBe("relative");
  });
});
