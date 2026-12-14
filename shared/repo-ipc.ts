
export const REPO_IPC = {
  resolveProjects: "agent-control:repo:resolve-projects",
  readRepository: "agent-control:repo:read-repository",
  readGithub: "agent-control:repo:read-github",
  listIssues: "agent-control:repo:list-issues",
  getIssue: "agent-control:repo:get-issue",
  listPulls: "agent-control:repo:list-pulls",
  getPull: "agent-control:repo:get-pull",
  readFailedLog: "agent-control:repo:read-failed-log",
  openExternal: "agent-control:repo:open-external",
  revealFolder: "agent-control:repo:reveal-folder",
} as const;

export interface ProjectPathResolution {
  path: string;
  root: string;
  repository: boolean;
}

export interface RepoBranch {
  name: string;
  worktreePath?: string;
}

export interface RepoWorktree {
  path: string;
  branch?: string;
  head: string;
  main: boolean;
  locked: boolean;
  prunable: boolean;
  changed?: number;
}

export interface RepositoryRemote {
  name: string;
  url: string;
  slug?: string;
  webUrl?: string;
}

export interface RepositorySnapshot {
  root: string;
  name: string;
  repository: boolean;
  branch: string;
  remote?: RepositoryRemote;
  branches: RepoBranch[];
  worktrees: RepoWorktree[];
  error?: string;
  refreshedAt: string;
}

export type GithubFailureState =
  | "no-remote"
  | "not-github"
  | "no-cli"
  | "unauthenticated"
  | "unreachable"
  | "error";

export type GithubFailure =
  | { state: Exclude<GithubFailureState, "no-remote" | "not-github">; detail: string }
  | { state: "no-remote" }
  | { state: "not-github"; remote: string };

export type GithubQuery<T> = { state: "ok"; value: T } | GithubFailure;

export type CiState = "passing" | "failing" | "pending" | "none";

export interface RepoCiSummary {
  state: CiState;
  total: number;
  failing: number;
  pending: number;
  failedRuns: number[];
}

export const REPO_FAILED_RUNS_LIMIT = 3;
export const REPO_FAILED_LOG_LIMIT = 32 * 1024;

export interface GithubFailedLog {
  runs: { id: number; url: string; skipped?: string }[];
  log: string;
  truncated: boolean;
}

export interface GithubRepositoryStatus {
  fullName: string;
  url: string;
  defaultBranch: string;
  openIssues: number;
  openPulls: number;
  ci: RepoCiSummary;
  private: boolean;
}

export interface GithubLabel {
  name: string;
  color: string;
}

export interface GithubIssueSummary {
  number: number;
  title: string;
  state: "open" | "closed";
  url: string;
  author: string;
  labels: GithubLabel[];
  comments: number;
  updatedAt: string;
}

export interface GithubIssueDetail extends GithubIssueSummary {
  body: string;
  createdAt: string;
  assignees: string[];
}

export type GithubReviewState =
  | "approved"
  | "changes-requested"
  | "review-required"
  | "none";

export interface GithubReview {
  author: string;
  state: "approved" | "changes-requested" | "commented" | "dismissed" | "pending";
  submittedAt?: string;
}

export interface GithubPullSummary {
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  url: string;
  author: string;
  headRefName: string;
  baseRefName: string;
  review: GithubReviewState;
  ci: RepoCiSummary;
  updatedAt: string;
}

export interface GithubPullDetail extends GithubPullSummary {
  crossRepository: boolean;
  body: string;
  createdAt: string;
  mergeable: "mergeable" | "conflicting" | "unknown";
  additions: number;
  deletions: number;
  changedFiles: number;
  reviews: GithubReview[];
}

export const REPO_LIST_LIMIT = 30;

export interface RepoDesktopBridge {
  resolveProjects(paths: string[]): Promise<ProjectPathResolution[]>;
  readRepository(root: string): Promise<RepositorySnapshot>;
  readGithub(root: string): Promise<GithubQuery<GithubRepositoryStatus>>;
  listIssues(root: string): Promise<GithubQuery<GithubIssueSummary[]>>;
  getIssue(
    root: string,
    number: number,
  ): Promise<GithubQuery<GithubIssueDetail>>;
  listPulls(root: string): Promise<GithubQuery<GithubPullSummary[]>>;
  getPull(
    root: string,
    number: number,
  ): Promise<GithubQuery<GithubPullDetail>>;
  readFailedLog(
    root: string,
    runIds: number[],
  ): Promise<GithubQuery<GithubFailedLog>>;
  openExternal(url: string): Promise<void>;
  revealFolder(path: string): Promise<void>;
}
