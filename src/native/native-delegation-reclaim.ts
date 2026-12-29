import type { NativeGitRunner, WorktreeRemovalPlan } from "./native-session-worktree";

const OWNERS = ["themis", "peacock"] as const;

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
  const owner = OWNERS.find((name) => proof.branch === `${name}/delegate-${proof.id}`);
  if (!owner) return false;
  if (plan.worktreeMissing && !plan.branch && !plan.keptBranch) return "untouched";
  if (plan.branch?.name !== proof.branch) return false;
  const snapshotRef = (name: string) => `refs/${name}/delegations/${proof.id}`;
  const resolve = async (ref: string): Promise<string> =>
    (await git(proof.repository, ["rev-parse", "--verify", ref])).trim();
  const untouched = async (): Promise<boolean> => {
    if (plan.uncommittedFiles !== 0 || plan.detachedCommits !== 0) return false;
    if ((await resolve(`refs/heads/${proof.branch}`)) !== proof.baseCommit) return false;
    if (plan.worktreeMissing) return true;
    if ((await git(proof.workspace, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"])) !== "") return false;
    return (await turnSnapshotTree?.(proof.workspace)) !== undefined;
  };
  const preserved = async (): Promise<boolean> => {
    if (!proof.snapshot || !turnSnapshotTree) return false;
    const branch = `refs/heads/${proof.branch}`;
    const [kept, wanted, outside] = await Promise.all([
      owner === "themis"
        ? resolve(snapshotRef("themis"))
        : resolve(snapshotRef("themis")).catch(() => resolve(snapshotRef("peacock"))),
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
