import path from "node:path";
import type { AgentSession, GitStatusSnapshot } from "../shared/agent-contract.js";
import { execFile, gitBranchFromHeader, safeGitPath } from "./gjc-sdk-foundation.js";

export interface GitScope {
  readonly workspace: string;
  readonly sessions: ReadonlyMap<string, AgentSession>;
  readonly sessionCwds: ReadonlyMap<string, string>;
}

export async function getGitStatus(
  scope: GitScope,
  sessionId: string,
): Promise<GitStatusSnapshot> {
  const workspace = scope.sessionCwds.get(sessionId) ?? scope.workspace;
  let result: { stdout: string };
  try {
    result = await execFile(
      "git",
      ["-C", workspace, "status", "--porcelain=v1", "-z", "--branch"],
      { maxBuffer: 2 * 1024 * 1024 },
    );
  } catch {
    return { workspace, branch: "", ahead: 0, behind: 0, files: [] };
  }
  let branch = "";
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  const files: GitStatusSnapshot["files"] = [];
  const entries = result.stdout.split("\0").filter(Boolean);
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.startsWith("## ")) {
      const header = entry.slice(3);
      const match =
        /^(.*?)\.\.\.([^ ]+)(?: \[ahead (\d+)(?:, behind (\d+))?\]| \[behind (\d+)\])?$/u.exec(
          header,
        );
      if (match) {
        branch = match[1] ?? "";
        upstream = match[2];
        ahead = Number(match[3] ?? 0);
        behind = Number(match[4] ?? match[5] ?? 0);
      } else branch = gitBranchFromHeader(header);
      continue;
    }
    if (entry.length < 4) continue;
    const indexStatus = entry[0] ?? ".";
    const workingTree = entry[1] ?? ".";
    const filePath = entry.slice(3);
    if (safeGitPath(filePath))
      files.push({ path: filePath, index: indexStatus, workingTree });
    if (indexStatus === "R" || indexStatus === "C") index += 1;
  }
  return {
    workspace,
    branch,
    ...(upstream ? { upstream } : {}),
    ahead,
    behind,
    files,
  };
}

export function managedWorktreePath(
  session: Pick<AgentSession, "workspace" | "worktree"> | undefined,
): string | undefined {
  const worktree = session?.worktree;
  if (
    !session ||
    !worktree?.managed ||
    path.resolve(session.workspace) !== path.resolve(worktree.path)
  )
    return undefined;
  return worktree.path;
}

export function sessionWorktreePath(scope: GitScope, sessionId: string): string | undefined {
  return managedWorktreePath(scope.sessions.get(sessionId));
}

async function managedRoot(scope: GitScope, sessionId: string): Promise<string> {
  const worktreePath = managedWorktreePath(scope.sessions.get(sessionId));
  if (!worktreePath)
    throw new Error("Git mutation requires a managed Peacock worktree");
  const root = (
    await execFile("git", ["-C", worktreePath, "rev-parse", "--show-toplevel"])
  ).stdout.trim();
  if (path.resolve(root) !== path.resolve(worktreePath))
    throw new Error("Managed worktree path verification failed");
  return worktreePath;
}

async function mutateGit(
  scope: GitScope,
  sessionId: string,
  args: string[],
): Promise<GitStatusSnapshot> {
  const root = await managedRoot(scope, sessionId);
  await execFile("git", ["-C", root, ...args]);
  return getGitStatus(scope, sessionId);
}
export async function stageFiles(
  scope: GitScope,
  sessionId: string,
  paths: string[],
): Promise<GitStatusSnapshot> {
  const status = await getGitStatus(scope, sessionId);
  const allowed = new Set(status.files.map((file) => file.path));
  if (
    paths.some((filePath) => !allowed.has(filePath) || !safeGitPath(filePath))
  )
    throw new Error(
      "Path is not an eligible repository-relative changed file",
    );
  return mutateGit(scope, sessionId, ["add", "--", ...paths]);
}
export async function unstageFiles(
  scope: GitScope,
  sessionId: string,
  paths: string[],
): Promise<GitStatusSnapshot> {
  const status = await getGitStatus(scope, sessionId);
  const allowed = new Set(status.files.map((file) => file.path));
  if (
    paths.some((filePath) => !allowed.has(filePath) || !safeGitPath(filePath))
  )
    throw new Error(
      "Path is not an eligible repository-relative changed file",
    );
  return mutateGit(scope, sessionId, ["restore", "--staged", "--", ...paths]);
}
export async function commitChanges(
  scope: GitScope,
  sessionId: string,
  message: string,
): Promise<GitStatusSnapshot> {
  const text = message.trim();
  if (!text || text.length > 512)
    throw new Error("Commit message is required and bounded");
  return mutateGit(scope, sessionId, ["commit", "-m", text]);
}
const PUSH_TIMEOUT_MS = 120_000;
const CONVENTIONAL_DEFAULT_BRANCHES: readonly string[] = ["main", "master"];

export function pushesToUpstream(branch: string, upstream: string | undefined): boolean {
  if (!branch || !upstream) return false;
  return upstream.slice(upstream.indexOf("/") + 1) === branch;
}

export function pushDestination(git: { branch: string; upstream?: string }): {
  destination: string;
  firstPush: boolean;
} {
  if (git.upstream && pushesToUpstream(git.branch, git.upstream))
    return { destination: git.upstream, firstPush: false };
  return { destination: `origin/${git.branch}`, firstPush: true };
}

export interface PushPlan {
  branch: string;
  firstPush: boolean;
  args: string[];
}

async function recordedDefaultBranch(root: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFile("git", [
      "-C",
      root,
      "symbolic-ref",
      "--short",
      "-q",
      "refs/remotes/origin/HEAD",
    ]);
    const ref = stdout.trim();
    return ref.startsWith("origin/") ? ref.slice("origin/".length) : undefined;
  } catch {
    return undefined;
  }
}

export async function planPush(root: string): Promise<PushPlan> {
  const branch = (
    await execFile("git", ["-C", root, "branch", "--show-current"])
  ).stdout.trim();
  if (!branch) throw new Error("Cannot push a detached HEAD; check out a branch first");
  const defaultBranch = await recordedDefaultBranch(root);
  if (
    defaultBranch !== undefined
      ? branch === defaultBranch
      : CONVENTIONAL_DEFAULT_BRANCHES.includes(branch)
  )
    throw new Error(
      `Refusing to push the default branch (${branch}); push a work branch and open a pull request`,
    );
  let upstream: string | undefined;
  try {
    upstream =
      (
        await execFile("git", [
          "-C",
          root,
          "rev-parse",
          "--abbrev-ref",
          "--symbolic-full-name",
          "@{u}",
        ])
      ).stdout.trim() || undefined;
  } catch {
    upstream = undefined;
  }
  return pushesToUpstream(branch, upstream)
    ? { branch, firstPush: false, args: ["push"] }
    : { branch, firstPush: true, args: ["push", "-u", "origin", "HEAD"] };
}

export async function pushChanges(
  scope: GitScope,
  sessionId: string,
): Promise<GitStatusSnapshot> {
  const root = await managedRoot(scope, sessionId);
  const plan = await planPush(root);
  await execFile("git", ["-C", root, ...plan.args], {
    timeout: PUSH_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return getGitStatus(scope, sessionId);
}
