import type { AgentSession } from "../backend/types";

export function sessionDirectoryLabel(workspace: string, path: string): string {
  const root = workspace.replace(/\/+$/u, "");
  if (root && path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  return path.split("/").filter(Boolean).at(-1) ?? path;
}

export function sessionBranch(
  session: Pick<AgentSession, "currentDirectory" | "worktree">,
  gitBranch: string | undefined,
): string | undefined {
  if (session.currentDirectory) return session.currentDirectory.branch;
  return gitBranch || session.worktree?.branch;
}
