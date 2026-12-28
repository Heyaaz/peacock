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

export async function verifyDelegationWorktree(
  proof: WorktreeProof,
  mode: WorktreeVerifyMode,
  deps: {
    git: NativeGitRunner;
    turnSnapshotTree?: (workspace: string) => Promise<string | undefined>;
    plan: WorktreeRemovalPlan;
  },
): Promise<boolean> {
  const { git, plan, turnSnapshotTree } = deps;
  if (proof.branch !== `peacock/delegate-${proof.id}`) return false;
  if (plan.worktreeMissing && !plan.branch && !plan.keptBranch) return true;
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
    if ((await resolve(`refs/peacock/delegations/${proof.id}`)) !== proof.snapshot) return false;
    const branch = `refs/heads/${proof.branch}`;
    const outside = plan.worktreeMissing
      ? await git(proof.repository, ["rev-list", "--count", branch, "--not", proof.snapshot])
      : await git(proof.workspace, ["rev-list", "--count", branch, "HEAD", "--not", proof.snapshot]);
    if (outside.trim() !== "0") return false;
    if (plan.worktreeMissing) return true;
    const tree = await turnSnapshotTree(proof.workspace);
    return !!tree && tree === (await resolve(`${proof.snapshot}^{tree}`));
  };
  try {
    if (await untouched()) return true;
    return mode === "lossless" && (await preserved());
  } catch {
    return false;
  }
}
