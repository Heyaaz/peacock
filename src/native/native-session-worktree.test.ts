import { describe, expect, it, vi } from "vitest";
import type { AgentSession, ManagedWorktree } from "../../shared/agent-contract";
import {
  SessionWorktreeRemoval,
  delegationWorktreeRemains,
  discardNativeSessionWorktree,
  isPeacockWorktree,
  planWorktreeRemoval,
  usesWorktree,
  worktreeRemovalConfirmation,
  type NativeGitRunner,
} from "./native-session-worktree";

const WORKTREE: ManagedWorktree = {
  sourceWorkspace: "/repo",
  path: "/repo.gajae-worktrees/a",
  branch: "peacock/a",
  managed: true,
  createdBranch: true,
};

const LISTING = [
  "worktree /repo",
  "HEAD 1111",
  "branch refs/heads/main",
  "",
  "worktree /repo.gajae-worktrees/a",
  "HEAD 2222",
  "branch refs/heads/peacock/a",
  "",
].join("\n");

function fakeGit(overrides: Record<string, string | Error> = {}) {
  const calls: string[] = [];
  const git: NativeGitRunner = async (cwd, args) => {
    const key = `${cwd} ${args.join(" ")}`;
    calls.push(key);
    const answer = overrides[key];
    if (answer instanceof Error) throw answer;
    if (answer !== undefined) return answer;
    if (args[0] === "worktree" && args[1] === "list") return LISTING;
    if (args[0] === "status") return " M a.ts\n?? b.ts\n";
    if (args[0] === "rev-parse") return "2222\n";
    if (args[0] === "rev-list") return "3\n";
    return "";
  };
  return { git, calls };
}

const session = (id: string, workspace: string, worktree?: ManagedWorktree): AgentSession =>
  ({ id, title: id, workspace, ...(worktree ? { worktree } : {}) }) as AgentSession;

describe("native session worktree removal", () => {
  it("plans removal with uncommitted files and unpushed commits on an owned branch", async () => {
    const { git } = fakeGit();
    const plan = await planWorktreeRemoval(git, WORKTREE);
    expect(plan).toEqual({
      worktreePath: "/repo.gajae-worktrees/a",
      sourceWorkspace: "/repo",
      uncommittedFiles: 2,
      detachedCommits: 0,
      branch: { name: "peacock/a", unpushedCommits: 3 },
    });
    expect(worktreeRemovalConfirmation(plan!)).toEqual({
      message: "이 세션의 worktree도 지울까요?",
      detail: [
        "worktree 삭제: /repo.gajae-worktrees/a (커밋하지 않은 변경 2개가 사라집니다)",
        "브랜치 삭제: peacock/a (push하지 않은 커밋 3개가 사라집니다)",
        "",
        "세션은 지우기로 했습니다. 남겨 두기를 고르면 worktree와 브랜치는 그대로 둡니다.",
      ].join("\n"),
    });
  });

  it("removes a delegation's worktree right after it was verified, and keeps it when in doubt", async () => {
    const sessions = [session("s1", WORKTREE.path, WORKTREE)];
    const removal = (git: NativeGitRunner, listSessions = async () => sessions) =>
      new SessionWorktreeRemoval({ listSessions, git, confirm: async () => false });
    const done = fakeGit();
    let verifiedAt = 0;
    expect(
      await removal(done.git).removeDelegation("s1", () => {
        verifiedAt = done.calls.length;
        return true;
      }),
    ).toBe("removed");
    expect(done.calls[verifiedAt]).toBe("/repo worktree remove --force /repo.gajae-worktrees/a");
    const refused = fakeGit();
    expect(await removal(refused.git).removeDelegation("s1", () => false)).toBe("kept");
    expect(refused.calls.some((call) => call.includes("worktree remove"))).toBe(false);
    const joined = fakeGit();
    let reads = 0;
    const later = async () => ((reads += 1) > 1 ? [...sessions, session("s2", WORKTREE.path)] : sessions);
    expect(await removal(joined.git, later).removeDelegation("s1", () => true)).toBe("kept");
    expect(joined.calls.some((call) => call.includes("worktree remove"))).toBe(false);
    const failing = fakeGit({ "/repo worktree remove --force /repo.gajae-worktrees/a": new Error("locked") });
    expect(await removal(failing.git).removeDelegation("s1", () => true)).toBe("kept");
    expect(await removal(fakeGit({ "/repo worktree list --porcelain": "" }).git).removeDelegation("s1", () => true)).toBe("missing");
  });

  it("removes worktrees of one repository together but touches its branches one at a time", async () => {
    const names = ["a", "b", "c"];
    const listing = [
      "worktree /repo\nHEAD 1111\nbranch refs/heads/main\n",
      ...names.map((name) => `worktree /repo.gajae-worktrees/${name}\nHEAD 2222\nbranch refs/heads/peacock/${name}\n`),
    ].join("\n");
    const running = { remove: 0, branch: 0 };
    const most = { remove: 0, branch: 0 };
    const git: NativeGitRunner = async (_cwd, args) => {
      if (args[0] === "worktree" && args[1] === "list") return listing;
      const kind = args[0] === "branch" ? "branch" : args[1] === "remove" ? "remove" : undefined;
      if (!kind) return args[0] === "rev-list" ? "0\n" : "";
      running[kind] += 1;
      most[kind] = Math.max(most[kind], running[kind]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running[kind] -= 1;
      if (kind === "branch" && args[2] === "peacock/b") throw new Error("busy");
      return "";
    };
    const sessions = names.map((name) =>
      session(name, `/repo.gajae-worktrees/${name}`, {
        ...WORKTREE,
        path: `/repo.gajae-worktrees/${name}`,
        branch: `peacock/${name}`,
      }),
    );
    const removal = new SessionWorktreeRemoval({ listSessions: async () => sessions, git, confirm: async () => false });
    const outcomes = await Promise.all(names.map((name) => removal.removeDelegation(name, () => true)));
    expect(outcomes).toEqual(["removed", "removed", "removed"]);
    expect(most).toEqual({ remove: 3, branch: 1 });
  });

  it("sets a preserved worktree aside instead of waiting for git to delete its files", async () => {
    const sessions = [session("s1", WORKTREE.path, WORKTREE)];
    const run = async (verdict: "preserved" | "untouched", discard: () => Promise<void>) => {
      const { git, calls } = fakeGit();
      const discardFolder = vi.fn(async (path: string) => {
        calls.push(`aside ${path}`);
        await discard();
      });
      const removal = new SessionWorktreeRemoval({ listSessions: async () => sessions, git, confirm: async () => false, discardFolder });
      expect(await removal.removeDelegation("s1", () => verdict)).toBe("removed");
      return calls.filter((call) => /aside|worktree remove|prune|branch -D/u.test(call));
    };
    const remove = "/repo worktree remove --force /repo.gajae-worktrees/a";
    const branch = "/repo branch -D peacock/a";
    expect(await run("preserved", async () => undefined)).toEqual(["aside /repo.gajae-worktrees/a", remove, branch]);
    expect(await run("untouched", async () => undefined)).toEqual([remove, branch]);
    const refused = async () => {
      throw new Error("another volume");
    };
    expect(await run("preserved", refused)).toEqual(["aside /repo.gajae-worktrees/a", remove, branch]);
  });

  it("keeps a clean worktree that someone wrote to after it was verified", async () => {
    let writes = 0;
    const { git } = fakeGit();
    const late: NativeGitRunner = async (cwd, args) =>
      args[0] === "status" ? ((writes += 1) > 1 ? "?? late.txt\n" : "") : git(cwd, args);
    const sessions = [session("s1", WORKTREE.path, WORKTREE)];
    const discardFolder = vi.fn(async () => undefined);
    const removal = new SessionWorktreeRemoval({ listSessions: async () => sessions, git: late, confirm: async () => false, discardFolder });
    expect(await removal.removeDelegation("s1", () => "preserved")).toBe("kept");
    expect(discardFolder).not.toHaveBeenCalled();
  });

  it("falls back to pruning when git will not drop the record of a missing worktree", async () => {
    const { git, calls } = fakeGit({
      "/repo worktree list --porcelain": `${LISTING.trimEnd()}\nprunable gitdir file points to non-existent location\n`,
      "/repo worktree remove --force /repo.gajae-worktrees/a": new Error("not a working tree"),
    });
    const sessions = [session("s1", WORKTREE.path, WORKTREE)];
    const removal = new SessionWorktreeRemoval({ listSessions: async () => sessions, git, confirm: async () => false });
    expect(await removal.removeDelegation("s1", () => "preserved")).toBe("removed");
    expect(calls.slice(-2)).toEqual(["/repo worktree prune", "/repo branch -D peacock/a"]);
  });

  it("tells whether a delegation left a worktree or a branch behind", async () => {
    const proof = { workspace: WORKTREE.path, repository: "/repo", branch: WORKTREE.branch };
    const list = "/repo worktree list --porcelain";
    const refs = "/repo for-each-ref --format=%(refname) refs/heads/peacock/a";
    const remains = (overrides: Record<string, string | Error>) =>
      delegationWorktreeRemains(fakeGit(overrides).git, proof);
    const main = "worktree /repo\nHEAD 1111\nbranch refs/heads/main\n";
    expect(await remains({})).toBe(true);
    expect(await remains({ [list]: main })).toBe(false);
    expect(await remains({ [list]: main, [refs]: "refs/heads/peacock/a\n" })).toBe(true);
    expect(await remains({ [list]: `${LISTING.trimEnd()}\nprunable gitdir file points to non-existent location\n` })).toBe(false);
    await expect(remains({ [list]: new Error("not a repository") })).rejects.toThrow("not a repository");
  });

  it("only treats folders beside the repository as Peacock worktrees", () => {
    expect(isPeacockWorktree(WORKTREE)).toBe(true);
    expect(isPeacockWorktree({ sourceWorkspace: "/repo", path: "/elsewhere/a" })).toBe(false);
    expect(isPeacockWorktree({ sourceWorkspace: "/repo", path: "/repo.gajae-worktrees/a/../b" })).toBe(true);
    expect(usesWorktree(session("x", "/repo.gajae-worktrees/a/sub"), WORKTREE.path)).toBe(true);
    expect(usesWorktree(session("x", "/repo.gajae-worktrees/ab"), WORKTREE.path)).toBe(false);
  });

  it("asks once, removes the worktree and branch, and keeps a shared worktree", async () => {
    const { git, calls } = fakeGit();
    const confirm = vi.fn(async () => true);
    let sessions: AgentSession[] = [session("s1", WORKTREE.path, WORKTREE)];
    const removal = new SessionWorktreeRemoval({ listSessions: async () => sessions, confirm, git });
    await removal.remember("s1");
    const decision = await removal.decide("s1");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(decision?.plan.branch?.name).toBe("peacock/a");
    sessions = [];
    expect(await removal.run(decision!)).toEqual({ status: "removed" });
    expect(calls).toContain("/repo worktree remove --force /repo.gajae-worktrees/a");
    expect(calls).not.toContain("/repo worktree prune");
    expect(calls).toContain("/repo branch -D peacock/a");
    sessions = [session("s2", "/repo.gajae-worktrees/a")];
    expect(await removal.run(decision!)).toEqual({ status: "kept", reason: "shared" });
  });

  it("keeps the worktree when the plan changed or the user said no", async () => {
    const { git } = fakeGit();
    const sessions = [session("s1", WORKTREE.path, WORKTREE)];
    const declined = new SessionWorktreeRemoval({ listSessions: async () => sessions, confirm: async () => false, git });
    expect(await declined.decide("s1")).toBeUndefined();
    const removal = new SessionWorktreeRemoval({ listSessions: async () => [], confirm: async () => true, git });
    const changed = await removal.run({
      sessionId: "s1",
      worktree: WORKTREE,
      plan: { worktreePath: WORKTREE.path, sourceWorkspace: "/repo", uncommittedFiles: 0, detachedCommits: 0 },
    });
    expect(changed).toEqual({ status: "kept", reason: "changed" });
  });

  it("assesses without asking and hands back only what was accepted", async () => {
    const { git } = fakeGit();
    const confirm = vi.fn(async () => true);
    let sessions: AgentSession[] = [session("s1", WORKTREE.path, WORKTREE)];
    const removal = new SessionWorktreeRemoval({ listSessions: async () => sessions, confirm, git });
    const accept = vi.fn(async () => true);
    const decision = await removal.assessFor("s1", accept);
    expect(decision).toMatchObject({ sessionId: "s1", worktree: WORKTREE, plan: { uncommittedFiles: 2 } });
    expect(accept).toHaveBeenCalledWith(decision!.plan);
    expect(await removal.assessFor("s1", () => false)).toBeUndefined();
    expect(
      await removal.assessFor("s1", () => {
        throw new Error("no");
      }),
    ).toBeUndefined();
    expect(await removal.assessFor("missing", () => true)).toBeUndefined();
    sessions = [...sessions, session("s2", WORKTREE.path)];
    expect(await removal.assessFor("s1", () => true)).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("distinguishes an already-removed worktree from a locked, shared, or failed git check", async () => {
    const missingGit = fakeGit({
      "/repo worktree list --porcelain": "worktree /repo\nHEAD 111\nbranch refs/heads/main\n\n",
    }).git;
    const sessions = [session("s1", WORKTREE.path, WORKTREE)];
    const missing = new SessionWorktreeRemoval({ listSessions: async () => sessions, confirm: async () => false, git: missingGit });
    expect(await missing.assessDelegation("s1", () => false)).toEqual({ kind: "missing" });

    const brokenGit = fakeGit({
      "/repo worktree list --porcelain": new Error("git failed"),
    }).git;
    const broken = new SessionWorktreeRemoval({ listSessions: async () => sessions, confirm: async () => false, git: brokenGit });
    expect(await broken.assessDelegation("s1", () => true)).toEqual({ kind: "kept" });

    const lockedGit = fakeGit({
      "/repo worktree list --porcelain": [
        "worktree /repo",
        "HEAD 111",
        "branch refs/heads/main",
        "",
        `worktree ${WORKTREE.path}`,
        "HEAD 222",
        "branch refs/heads/peacock/a",
        "locked",
        "",
      ].join("\n"),
    }).git;
    const locked = new SessionWorktreeRemoval({ listSessions: async () => sessions, confirm: async () => false, git: lockedGit });
    expect(await locked.assessDelegation("s1", () => true)).toEqual({ kind: "kept" });
  });

  it("uses a preset answer once, even a keep, without asking, and forgets it after the TTL", async () => {
    const { git } = fakeGit();
    const confirm = vi.fn(async () => false);
    let clock = 0;
    const sessions = [session("s1", WORKTREE.path, WORKTREE)];
    const removal = new SessionWorktreeRemoval({ listSessions: async () => sessions, confirm, git, now: () => clock });
    const decision = await removal.assessFor("s1", () => true);
    removal.preset("s1", decision);
    expect(await removal.decide("s1")).toBe(decision);
    removal.preset("s1", undefined);
    expect(await removal.decide("s1")).toBeUndefined();
    expect(confirm).not.toHaveBeenCalled();
    removal.preset("s1", decision);
    clock = 3 * 60_000;
    expect(await removal.decide("s1")).toBeUndefined();
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("reports a branch it could not delete after removing the worktree", async () => {
    const { git } = fakeGit({ "/repo branch -D peacock/a": new Error("not fully merged") });
    const sessions = [session("s1", WORKTREE.path, WORKTREE)];
    const removal = new SessionWorktreeRemoval({ listSessions: async () => sessions, confirm: async () => true, git });
    const decision = await removal.decide("s1");
    sessions.length = 0;
    expect(await removal.run(decision!)).toEqual({ status: "removed", branchKept: "peacock/a", detail: "not fully merged" });
  });

  it("discards a just-created worktree and only deletes a branch it created", async () => {
    const { git, calls } = fakeGit();
    await discardNativeSessionWorktree({ worktree: WORKTREE, branchExisted: false }, git);
    expect(calls).toEqual(["/repo worktree remove --force /repo.gajae-worktrees/a", "/repo branch -D peacock/a"]);
    calls.length = 0;
    await discardNativeSessionWorktree({ worktree: WORKTREE, branchExisted: true }, git);
    expect(calls).toEqual(["/repo worktree remove --force /repo.gajae-worktrees/a"]);
  });
});
