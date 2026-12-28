import type { NativeGitRunner, WorktreeRemovalPlan } from "./native-session-worktree";

export interface WorktreeProof {
  id: string;
  workspace: string;
  repository: string;
  branch: string;
  baseCommit: string;
  snapshot?: string;
}

export type WorktreeVerifyMode = "untouched" | "lossless";

export type WorktreeVerdict = "untouched" | "preserved" | false;

export async function verifyDelegationWorktree(
  proof: WorktreeProof,
  mode: WorktreeVerifyMode,
  deps: {
    git: NativeGitRunner;
    turnSnapshotTree?: (workspace: string) => Promise<string | undefined>;
    plan: WorktreeRemovalPlan;
  },
): Promise<WorktreeVerdict> {
  const { git, plan, turnSnapshotTree } = deps;
  if (proof.branch !== `peacock/delegate-${proof.id}`) return false;
  if (plan.worktreeMissing && !plan.branch && !plan.keptBranch) return "untouched";
  if (plan.branch?.name !== proof.branch) return false;
  const resolve = async (ref: string): Promise<string> =>
    (await git(proof.repository, ["rev-parse", "--verify", ref])).trim();
  const untouched = async (): Promise<boolean> => {
    if (plan.uncommittedFiles !== 0 || plan.detachedCommits !== 0) return false;
    if ((await resolve(`refs/heads/${proof.branch}`)) !== proof.baseCommit) return false;
    if (plan.worktreeMissing) return true;
    return (await git(proof.workspace, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])) === "";
  };
  const preserved = async (): Promise<boolean> => {
    if (!proof.snapshot || !turnSnapshotTree) return false;
    const branch = `refs/heads/${proof.branch}`;
    const [kept, wanted, outside] = await Promise.all([
      resolve(`refs/peacock/delegations/${proof.id}`),
      resolve(`${proof.snapshot}^{tree}`),
      plan.worktreeMissing
        ? git(proof.repository, ["rev-list", "--count", branch, "--not", proof.snapshot])
        : git(proof.workspace, ["rev-list", "--count", branch, "HEAD", "--not", proof.snapshot]),
    ]);
    if (kept !== proof.snapshot || !wanted || outside.trim() !== "0") return false;
    return plan.worktreeMissing === true || (await turnSnapshotTree(proof.workspace)) === wanted;
  };
  try {
    if (await untouched()) return "untouched";
    return mode === "lossless" && (await preserved()) ? "preserved" : false;
  } catch {
    return false;
  }
}
