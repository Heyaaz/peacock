import { describe, expect, it } from "vitest";
import { verifyDelegationWorktree, type WorktreeProof, type WorktreeVerifyMode } from "./native-delegation-reclaim";
import type { NativeGitRunner, WorktreeRemovalPlan } from "./native-session-worktree";

const PROOF: WorktreeProof = {
  id: "dlg-1",
  workspace: "/repo.gajae-worktrees/delegate-dlg-1",
  repository: "/repo",
  branch: "themis/delegate-dlg-1",
  baseCommit: "base",
  snapshot: "snap",
};

const CLEAN: WorktreeRemovalPlan = {
  worktreePath: PROOF.workspace,
  sourceWorkspace: "/repo",
  uncommittedFiles: 0,
  detachedCommits: 0,
  branch: { name: PROOF.branch, unpushedCommits: 0 },
};

const DIRTY: WorktreeRemovalPlan = { ...CLEAN, uncommittedFiles: 2 };

async function verify(
  mode: WorktreeVerifyMode,
  options: {
    plan?: WorktreeRemovalPlan;
    proof?: WorktreeProof;
    answers?: Record<string, string | Error>;
    tree?: string | undefined | Error;
  } = {},
): Promise<boolean> {
  const proof = options.proof ?? PROOF;
  const answers: Record<string, string | Error> = {
    "/repo rev-parse --verify refs/heads/themis/delegate-dlg-1": "base\n",
    "/repo rev-parse --verify refs/themis/delegations/dlg-1": "snap\n",
    "/repo rev-parse --verify snap^{tree}": "tree\n",
    "/repo rev-list --count refs/heads/themis/delegate-dlg-1 --not snap": "0\n",
    [`${PROOF.workspace} rev-list --count refs/heads/themis/delegate-dlg-1 HEAD --not snap`]: "0\n",
    [`${PROOF.workspace} ls-files --others --ignored --exclude-standard -z`]: "",
    ...options.answers,
  };
  const git: NativeGitRunner = async (cwd, args) => {
    const answer = answers[`${cwd} ${args.join(" ")}`];
    if (answer === undefined) throw new Error("unexpected git call");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const tree = "tree" in options ? options.tree : "tree";
  const verdict = await verifyDelegationWorktree(proof, mode, {
    git,
    plan: options.plan ?? CLEAN,
    turnSnapshotTree: async () => {
      if (tree instanceof Error) throw tree;
      return tree;
    },
  });
  return verdict !== false;
}

const MODES = ["untouched", "lossless"] as const;
const IGNORED = { [`${PROOF.workspace} ls-files --others --ignored --exclude-standard -z`]: "dist/out.js\0" };
const MOVED = { "/repo rev-parse --verify refs/heads/themis/delegate-dlg-1": "other\n" };

describe("delegation worktree verification", () => {
  it("accepts a worktree nothing happened in", async () => {
    for (const mode of MODES) expect(await verify(mode)).toBe(true);
  });

  it("refuses a branch that is not the delegation's own", async () => {
    for (const mode of MODES) {
      expect(await verify(mode, { plan: { ...CLEAN, branch: undefined } })).toBe(false);
      expect(await verify(mode, { plan: { ...CLEAN, branch: { name: "main", unpushedCommits: 0 } } })).toBe(false);
      expect(await verify(mode, { proof: { ...PROOF, id: "dlg-2" } })).toBe(false);
    }
  });

  it("does not call edits, detached commits, new commits or ignored files untouched", async () => {
    expect(await verify("untouched", { plan: DIRTY })).toBe(false);
    expect(await verify("untouched", { plan: { ...CLEAN, detachedCommits: 1 } })).toBe(false);
    expect(await verify("untouched", { answers: MOVED })).toBe(false);
    expect(await verify("untouched", { answers: IGNORED })).toBe(false);
  });

  it("keeps a clean worktree whose folders could not be shown to hold no repository of their own", async () => {
    for (const mode of MODES) {
      expect(await verify(mode, { tree: undefined })).toBe(false);
      expect(await verify(mode, { tree: new Error("snapshot failed") })).toBe(false);
    }
  });

  it("accepts edits without loss only while they equal the preserved snapshot", async () => {
    expect(await verify("lossless", { plan: DIRTY })).toBe(true);
    expect(await verify("lossless", { plan: DIRTY, tree: "changed" })).toBe(false);
    expect(await verify("lossless", { plan: DIRTY, tree: undefined })).toBe(false);
    expect(await verify("lossless", { plan: DIRTY, proof: { ...PROOF, snapshot: undefined } })).toBe(false);
    expect(
      await verify("lossless", {
        plan: DIRTY,
        answers: { "/repo rev-parse --verify refs/themis/delegations/dlg-1": "newer\n" },
      }),
    ).toBe(false);
  });

  it("still frees a worktree made under the old name, wherever its snapshot was kept", async () => {
    const branch = "peacock/delegate-dlg-1";
    const old = {
      plan: { ...DIRTY, branch: { name: branch, unpushedCommits: 0 } },
      proof: { ...PROOF, branch },
    };
    const answers = {
      [`/repo rev-parse --verify refs/heads/${branch}`]: "base\n",
      [`${PROOF.workspace} rev-list --count refs/heads/${branch} HEAD --not snap`]: "0\n",
    };
    const missing = { "/repo rev-parse --verify refs/themis/delegations/dlg-1": new Error("missing") };
    const kept = { "/repo rev-parse --verify refs/peacock/delegations/dlg-1": "snap\n" };
    expect(await verify("lossless", { ...old, answers })).toBe(true);
    expect(await verify("lossless", { ...old, answers: { ...answers, ...missing, ...kept } })).toBe(true);
    expect(await verify("lossless", { ...old, answers: { ...answers, ...missing } })).toBe(false);
    expect(await verify("lossless", { ...old, proof: { ...PROOF, branch: "other/delegate-dlg-1" }, answers })).toBe(false);
  });

  it("keeps commits made after the snapshot, such as an amended message", async () => {
    const newer = { [`${PROOF.workspace} rev-list --count refs/heads/themis/delegate-dlg-1 HEAD --not snap`]: "1\n" };
    expect(await verify("lossless", { plan: DIRTY, answers: { ...MOVED, ...newer } })).toBe(false);
    expect(await verify("lossless", { plan: DIRTY, answers: MOVED })).toBe(true);
  });

  it("lets a committed worktree go once its folder is already missing and the snapshot holds the commits", async () => {
    const missing = { ...CLEAN, worktreeMissing: true };
    expect(await verify("lossless", { plan: missing, answers: MOVED, tree: new Error("missing directory") })).toBe(true);
    expect(await verify("untouched", { plan: missing, answers: MOVED })).toBe(false);
    expect(
      await verify("lossless", {
        plan: missing,
        answers: { ...MOVED, "/repo rev-list --count refs/heads/themis/delegate-dlg-1 --not snap": "1\n" },
      }),
    ).toBe(false);
  });

  it("fails closed on any git or snapshot error", async () => {
    const broken = new Error("git failed");
    expect(await verify("untouched", { answers: { "/repo rev-parse --verify refs/heads/themis/delegate-dlg-1": broken } })).toBe(false);
    expect(
      await verify("untouched", {
        answers: { [`${PROOF.workspace} ls-files --others --ignored --exclude-standard -z`]: broken },
      }),
    ).toBe(false);
    expect(
      await verify("lossless", {
        plan: DIRTY,
        answers: { "/repo rev-parse --verify refs/themis/delegations/dlg-1": broken },
      }),
    ).toBe(false);
    expect(await verify("lossless", { plan: DIRTY, tree: broken })).toBe(false);
  });

  it("accepts a prunable worktree whose folder is already missing when safe", async () => {
    const brokenLs = new Error("missing directory");
    expect(
      await verify("untouched", {
        plan: { ...CLEAN, worktreeMissing: true },
        answers: { [`${PROOF.workspace} ls-files --others --ignored --exclude-standard -z`]: brokenLs },
      }),
    ).toBe(true);
    expect(
      await verify("lossless", {
        plan: { ...CLEAN, worktreeMissing: true, branch: undefined },
        answers: { [`${PROOF.workspace} ls-files --others --ignored --exclude-standard -z`]: brokenLs },
      }),
    ).toBe(true);
  });
});
