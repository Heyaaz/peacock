import type { AgentSession, ManagedWorktree, WorktreeRemovalOutcome } from "../../shared/agent-contract";
import { parseWorktreeList } from "../../shared/repo-service-core";
import type { WorktreeVerdict } from "./native-delegation-reclaim";
import { nativeRepoRun } from "./native-bridge";
import { nativeConfirm, type NativeConfirm } from "./native-confirm";

export type NativeGitRunner = (cwd: string, args: readonly string[]) => Promise<string>;

export const nativeGit: NativeGitRunner = async (cwd, args) => {
  const result = await nativeRepoRun("git", args, cwd, 60_000);
  if (result.code !== 0) throw new Error(result.stderr.trim() || `git exited with code ${result.code}`);
  return result.stdout;
};

export interface WorktreeRemovalPlan {
  worktreePath: string;
  sourceWorkspace: string;
  worktreeMissing?: boolean;
  uncommittedFiles: number;
  detachedCommits: number;
  branch?: { name: string; unpushedCommits: number };
  keptBranch?: string;
}

export interface SessionWorktreeDecision {
  sessionId: string;
  worktree: ManagedWorktree;
  plan: WorktreeRemovalPlan;
}

export type DelegationWorktreeAssessment =
  | { kind: "missing" }
  | { kind: "approved"; decision: SessionWorktreeDecision; preserved: boolean }
  | { kind: "kept" };

type DelegationVerifier = (plan: WorktreeRemovalPlan) => MaybePromise<boolean | WorktreeVerdict>;
type MaybePromise<T> = T | Promise<T>;

export interface WorktreeRemovalConfirmation {
  message: string;
  detail: string;
}

const ANSWER_TTL_MS = 2 * 60_000;

export function resolvePosixPath(value: string): string {
  const absolute = value.startsWith("/");
  const parts: string[] = [];
  for (const segment of value.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return `${absolute ? "/" : ""}${parts.join("/")}` || (absolute ? "/" : ".");
}

function dirname(value: string): string {
  const resolved = resolvePosixPath(value);
  const index = resolved.lastIndexOf("/");
  if (index <= 0) return "/";
  return resolved.slice(0, index);
}

function basename(value: string): string {
  const resolved = resolvePosixPath(value);
  return resolved.slice(resolved.lastIndexOf("/") + 1);
}

export function sessionWorktreeHome(sourceWorkspace: string): string {
  const source = resolvePosixPath(sourceWorkspace);
  const parent = dirname(source);
  return `${parent === "/" ? "" : parent}/${basename(source)}.gajae-worktrees`;
}

export function isPeacockWorktree(worktree: Pick<ManagedWorktree, "sourceWorkspace" | "path">): boolean {
  const target = resolvePosixPath(worktree.path);
  const source = resolvePosixPath(worktree.sourceWorkspace);
  return target !== source && dirname(target) === sessionWorktreeHome(source) && basename(target) !== "";
}

export function usesWorktree(session: Pick<AgentSession, "workspace" | "worktree">, worktreePath: string): boolean {
  const target = resolvePosixPath(worktreePath);
  if (session.worktree && resolvePosixPath(session.worktree.path) === target) return true;
  const workspace = resolvePosixPath(session.workspace);
  return workspace === target || workspace.startsWith(`${target}/`);
}

export function worktreeRemovalConfirmation(plan: WorktreeRemovalPlan): WorktreeRemovalConfirmation {
  const lines: string[] = [];
  if (plan.worktreeMissing) lines.push(`worktree 폴더가 이미 없어 Git의 기록만 정리합니다: ${plan.worktreePath}`);
  else if (plan.uncommittedFiles > 0)
    lines.push(`worktree 삭제: ${plan.worktreePath} (커밋하지 않은 변경 ${plan.uncommittedFiles}개가 사라집니다)`);
  else lines.push(`worktree 삭제: ${plan.worktreePath}`);
  if (plan.detachedCommits > 0) lines.push(`브랜치에 속하지 않은 커밋 ${plan.detachedCommits}개가 사라집니다`);
  if (plan.branch)
    lines.push(
      plan.branch.unpushedCommits > 0
        ? `브랜치 삭제: ${plan.branch.name} (push하지 않은 커밋 ${plan.branch.unpushedCommits}개가 사라집니다)`
        : `브랜치 삭제: ${plan.branch.name}`,
    );
  if (plan.keptBranch) lines.push(`브랜치 ${plan.keptBranch}은(는) 그대로 둡니다`);
  lines.push("", "세션은 지우기로 했습니다. 남겨 두기를 고르면 worktree와 브랜치는 그대로 둡니다.");
  return { message: "이 세션의 worktree도 지울까요?", detail: lines.join("\n") };
}

async function uncommittedFiles(git: NativeGitRunner, worktreePath: string): Promise<number> {
  const status = await git(worktreePath, ["status", "--porcelain", "--untracked-files=all"]);
  return status.split("\n").filter(Boolean).length;
}

async function commitsOnlyHere(git: NativeGitRunner, worktreePath: string): Promise<number> {
  const count = await git(worktreePath, ["rev-list", "--count", "HEAD", "--not", "--branches", "--remotes"]);
  return Number.parseInt(count.trim(), 10) || 0;
}

async function localBranchExists(git: NativeGitRunner, root: string, branch: string): Promise<boolean> {
  return git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(
    () => true,
    () => false,
  );
}

async function unpushedCommits(git: NativeGitRunner, root: string, branch: string): Promise<number> {
  const count = await git(root, [
    "rev-list",
    "--count",
    `refs/heads/${branch}`,
    "--not",
    `--exclude=${branch}`,
    "--branches",
    "--remotes",
  ]);
  return Number.parseInt(count.trim(), 10) || 0;
}

type ListedWorktrees = ReturnType<typeof parseWorktreeList>;

async function listWorktrees(git: NativeGitRunner, repository: string): Promise<ListedWorktrees> {
  return parseWorktreeList(await git(repository, ["worktree", "list", "--porcelain"]));
}

export async function planWorktreeRemoval(
  git: NativeGitRunner,
  worktree: ManagedWorktree,
  known?: ListedWorktrees,
): Promise<WorktreeRemovalPlan | undefined> {
  if (!isPeacockWorktree(worktree)) return undefined;
  try {
    const listed = known ?? (await listWorktrees(git, worktree.sourceWorkspace));
    const target = resolvePosixPath(worktree.path);
    const entry = listed.find((candidate) => resolvePosixPath(candidate.path) === target);
    if (!entry || entry.main || entry.locked) return undefined;
    const missing = entry.prunable;
    const uncommitted = missing ? 0 : await uncommittedFiles(git, entry.path);
    const detached = !missing && !entry.branch ? await commitsOnlyHere(git, entry.path) : 0;
    const exists = await localBranchExists(git, worktree.sourceWorkspace, worktree.branch);
    const checkedOutElsewhere = listed.some((candidate) => candidate !== entry && candidate.branch === worktree.branch);
    const owned = exists && worktree.createdBranch === true && !checkedOutElsewhere;
    return {
      worktreePath: entry.path,
      sourceWorkspace: worktree.sourceWorkspace,
      ...(missing ? { worktreeMissing: true } : {}),
      uncommittedFiles: uncommitted,
      detachedCommits: detached,
      ...(owned
        ? { branch: { name: worktree.branch, unpushedCommits: await unpushedCommits(git, worktree.sourceWorkspace, worktree.branch) } }
        : exists
          ? { keptBranch: worktree.branch }
          : {}),
    };
  } catch {
    return undefined;
  }
}

export async function delegationWorktreeRemains(
  git: NativeGitRunner,
  proof: { workspace: string; repository: string; branch: string },
): Promise<boolean> {
  const listed = await listWorktrees(git, proof.repository);
  const target = resolvePosixPath(proof.workspace);
  if (listed.some((entry) => !entry.prunable && resolvePosixPath(entry.path) === target)) return true;
  const ref = `refs/heads/${proof.branch}`;
  return (await git(proof.repository, ["for-each-ref", "--format=%(refname)", ref])).trim() !== "";
}

const repositoryWork = new Map<string, Promise<unknown>>();

async function oneAtATime<T>(repository: string, work: () => Promise<T>): Promise<T> {
  const turn = (repositoryWork.get(repository) ?? Promise.resolve()).then(work, work);
  repositoryWork.set(repository, turn);
  try {
    return await turn;
  } finally {
    if (repositoryWork.get(repository) === turn) repositoryWork.delete(repository);
  }
}

export async function removeSessionWorktree(
  git: NativeGitRunner,
  plan: WorktreeRemovalPlan,
): Promise<{ branchKept?: string; branchError?: string }> {
  const { branch, sourceWorkspace } = plan;
  if (!plan.worktreeMissing)
    await git(sourceWorkspace, [
      "worktree",
      "remove",
      ...(plan.uncommittedFiles > 0 ? ["--force"] : []),
      plan.worktreePath,
    ]);
  else
    await git(sourceWorkspace, ["worktree", "remove", "--force", plan.worktreePath]).catch(() =>
      oneAtATime(sourceWorkspace, () => git(sourceWorkspace, ["worktree", "prune"])).catch(() => undefined),
    );
  if (!branch) return {};
  try {
    await oneAtATime(sourceWorkspace, () => git(sourceWorkspace, ["branch", "-D", branch.name]));
    return {};
  } catch (error) {
    return { branchKept: branch.name, branchError: message(error) };
  }
}

export async function discardNativeSessionWorktree(
  created: { worktree: ManagedWorktree; branchExisted: boolean },
  git: NativeGitRunner = nativeGit,
): Promise<void> {
  const root = created.worktree.sourceWorkspace;
  await git(root, ["worktree", "remove", "--force", created.worktree.path]).catch(() => undefined);
  if (!created.branchExisted) await git(root, ["branch", "-D", created.worktree.branch]).catch(() => undefined);
}

type Assessment = { kind: "none" } | { kind: "shared" } | { kind: "removable"; plan: WorktreeRemovalPlan };

export interface SessionWorktreeRemovalOptions {
  listSessions(): Promise<readonly AgentSession[]>;
  confirm?: NativeConfirm;
  git?: NativeGitRunner;
  now?: () => number;
  discardFolder?: (worktreePath: string) => Promise<void>;
}

export class SessionWorktreeRemoval {
  private readonly answers = new Map<string, { decision: SessionWorktreeDecision | undefined; expires: number }>();
  private readonly git: NativeGitRunner;
  private readonly confirm: NativeConfirm;
  private readonly now: () => number;
  private readonly options: SessionWorktreeRemovalOptions;

  constructor(options: SessionWorktreeRemovalOptions) {
    this.options = options;
    this.git = options.git ?? nativeGit;
    this.confirm = options.confirm ?? nativeConfirm;
    this.now = options.now ?? Date.now;
  }

  async remember(sessionId: string): Promise<void> {
    const decision = await this.offer(sessionId);
    this.answers.set(sessionId, { decision, expires: this.now() + ANSWER_TTL_MS });
  }

  async decide(sessionId: string): Promise<SessionWorktreeDecision | undefined> {
    const given = this.answers.get(sessionId);
    this.answers.delete(sessionId);
    if (given && given.expires >= this.now()) return given.decision;
    return this.offer(sessionId);
  }

  async assessDelegation(
    sessionId: string,
    accept: DelegationVerifier,
  ): Promise<DelegationWorktreeAssessment> {
    try {
      const sessions = await this.options.listSessions();
      const worktree = sessions.find((session) => session.id === sessionId)?.worktree;
      if (!worktree?.managed) return { kind: "missing" };
      if (sessions.some((session) => session.id !== sessionId && usesWorktree(session, worktree.path)))
        return { kind: "kept" };
      if (!isPeacockWorktree(worktree)) return { kind: "kept" };
      const listed = await listWorktrees(this.git, worktree.sourceWorkspace);
      const target = resolvePosixPath(worktree.path);
      const entry = listed.find((candidate) => resolvePosixPath(candidate.path) === target);
      if (!entry) return { kind: "missing" };
      if (entry.main || entry.locked) return { kind: "kept" };
      const plan = await planWorktreeRemoval(this.git, worktree, listed);
      if (!plan) return { kind: "kept" };
      const verdict = await accept(plan);
      return verdict
        ? { kind: "approved", decision: { sessionId, worktree, plan }, preserved: verdict === "preserved" }
        : { kind: "kept" };
    } catch {
      return { kind: "kept" };
    }
  }

  async removeDelegation(
    sessionId: string,
    accept: DelegationVerifier,
  ): Promise<"removed" | "missing" | "kept"> {
    const assessed = await this.assessDelegation(sessionId, accept);
    if (assessed.kind !== "approved") return assessed.kind;
    const { path } = assessed.decision.worktree;
    try {
      const sessions = await this.options.listSessions();
      if (sessions.some((session) => session.id !== sessionId && usesWorktree(session, path))) return "kept";
      const { plan } = assessed.decision;
      const discard = assessed.preserved && !plan.worktreeMissing ? this.options.discardFolder : undefined;
      if (discard && plan.uncommittedFiles === 0 && (await uncommittedFiles(this.git, plan.worktreePath)) > 0) return "kept";
      const aside = discard ? await discard(plan.worktreePath).then(() => true, () => false) : false;
      await removeSessionWorktree(this.git, aside ? { ...plan, worktreeMissing: true } : plan);
      return "removed";
    } catch {
      return "kept";
    }
  }

  async assessFor(
    sessionId: string,
    accept: DelegationVerifier,
  ): Promise<SessionWorktreeDecision | undefined> {
    const result = await this.assessDelegation(sessionId, accept);
    return result.kind === "approved" ? result.decision : undefined;
  }

  preset(sessionId: string, decision: SessionWorktreeDecision | undefined): void {
    this.answers.set(sessionId, { decision, expires: this.now() + ANSWER_TTL_MS });
  }

  async run(decision: SessionWorktreeDecision): Promise<WorktreeRemovalOutcome> {
    let sessions: readonly AgentSession[];
    try {
      sessions = await this.options.listSessions();
    } catch (error) {
      return { status: "kept", reason: "failed", detail: message(error) };
    }
    const assessment = await this.assess(decision.worktree, decision.sessionId, sessions);
    if (assessment.kind === "shared") return { status: "kept", reason: "shared" };
    if (assessment.kind === "none" || JSON.stringify(assessment.plan) !== JSON.stringify(decision.plan))
      return { status: "kept", reason: "changed" };
    try {
      const result = await removeSessionWorktree(this.git, assessment.plan);
      return {
        status: "removed",
        ...(result.branchKept ? { branchKept: result.branchKept } : {}),
        ...(result.branchError ? { detail: result.branchError } : {}),
      };
    } catch (error) {
      return { status: "kept", reason: "failed", detail: message(error) };
    }
  }

  private async offer(sessionId: string): Promise<SessionWorktreeDecision | undefined> {
    try {
      const sessions = await this.options.listSessions();
      const worktree = sessions.find((session) => session.id === sessionId)?.worktree;
      if (!worktree?.managed) return undefined;
      const assessment = await this.assess(worktree, sessionId, sessions);
      if (assessment.kind !== "removable") return undefined;
      const content = worktreeRemovalConfirmation(assessment.plan);
      const agreed = (await this.confirm(content.message, content.detail)) === true;
      return agreed ? { sessionId, worktree, plan: assessment.plan } : undefined;
    } catch {
      return undefined;
    }
  }

  private async assess(
    worktree: ManagedWorktree,
    sessionId: string,
    sessions: readonly AgentSession[],
  ): Promise<Assessment> {
    if (sessions.some((session) => session.id !== sessionId && usesWorktree(session, worktree.path)))
      return { kind: "shared" };
    const plan = await planWorktreeRemoval(this.git, worktree);
    return plan ? { kind: "removable", plan } : { kind: "none" };
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
