import {
  REPO_FAILED_RUNS_LIMIT,
  type GithubFailedLog,
  type GithubIssueDetail,
  type GithubIssueSummary,
  type GithubPullDetail,
  type GithubPullSummary,
  type GithubQuery,
  type GithubRepositoryStatus,
  type ProjectPathResolution,
  type RepoDesktopBridge,
  type RepositorySnapshot,
} from "../../shared/repo-ipc";
import {
  RepoService,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
} from "../../shared/repo-service-core";
import { invoke } from "@tauri-apps/api/core";
import { parseNativeError } from "./native-bridge";

const MAX_PATH = 4096;
const MAX_PATHS = 500;
const REPO_FAILED_LOG_LIMIT = 32 * 1024;

function repoPath(value: unknown, label: string): string {
  const hasControlCharacter =
    typeof value === "string" &&
    [...value].some((character) => {
      const code = character.charCodeAt(0);
      return code <= 31 || code === 127;
    });
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > MAX_PATH ||
    hasControlCharacter
  )
    throw new Error(`${label} must be a bounded path`);
  return value.trim();
}

function resolveAbsolute(path: string): string {
  const segments: string[] = [];
  for (const segment of path.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return `/${segments.join("/")}`;
}

function absoluteRepoPath(value: unknown, label: string): string {
  const candidate = repoPath(value, label);
  if (!candidate.startsWith("/")) throw new Error(`${label} must be an absolute path`);
  return resolveAbsolute(candidate);
}

function repoPaths(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_PATHS)
    throw new Error("Workspace paths must be a bounded array");
  return value.map((entry) => repoPath(entry, "Workspace"));
}

function repoNumber(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > 1_000_000
  )
    throw new Error(`${label} must be a positive issue number`);
  return value;
}

function repoRunIds(value: unknown): number[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > REPO_FAILED_RUNS_LIMIT ||
    !value.every((entry) => typeof entry === "number" && Number.isSafeInteger(entry) && entry > 0)
  )
    throw new Error(`Run ids must be 1 to ${REPO_FAILED_RUNS_LIMIT} positive integers`);
  return [...new Set(value as number[])];
}

function externalRepoUrl(value: unknown): string {
  if (typeof value !== "string" || value.length > MAX_PATH)
    throw new Error("Link must be a bounded URL");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Link must be an absolute URL");
  }
  if (url.protocol !== "https:" || !url.hostname)
    throw new Error("Only https links can be opened");
  return url.toString();
}

async function runNative(
  program: string,
  args: readonly string[],
  options?: CommandOptions,
): Promise<CommandResult> {
  try {
    const result = await invoke<{ stdout?: unknown; stderr?: unknown; code?: unknown }>(
      "native_repo_run",
      {
        program,
        args: [...args],
        cwd: options?.cwd ?? null,
        timeoutMs: options?.timeoutMs ?? null,
        keepTail: options?.keepTail ?? null,
      },
    );
    const stdout = typeof result?.stdout === "string" ? result.stdout : "";
    const stderr = typeof result?.stderr === "string" ? result.stderr : "";
    const code = typeof result?.code === "number" ? result.code : 1;
    if (code !== 0) {
      const failure = new Error(stderr.trim() || `${program} exited with ${code}`) as Error & {
        code?: string | number;
      };
      failure.code = code;
      throw failure;
    }
    return { stdout, stderr };
  } catch (error) {
    const failure = parseNativeError(error) as Error & { code?: string | number };
    if (failure.code === undefined && /\(ENOENT\)/u.test(failure.message)) failure.code = "ENOENT";
    throw failure;
  }
}

async function openExternalNative(url: string): Promise<void> {
  try {
    await invoke("native_open_external", { url });
  } catch (error) {
    throw parseNativeError(error);
  }
}

async function revealFolderNative(path: string): Promise<void> {
  try {
    await invoke("native_reveal_folder", { path });
  } catch (error) {
    throw parseNativeError(error);
  }
}

export interface TauriRepoOptions {
  run?: CommandRunner;
  gitExecutable?: string;
  ghExecutable?: string;
  now?: () => number;
  resolveCacheMs?: number;
  openExternal?: (url: string) => Promise<void>;
  revealFolder?: (path: string) => Promise<void>;
}

export function createTauriRepoBridge(options: TauriRepoOptions = {}): RepoDesktopBridge {
  const service = new RepoService({
    run: options.run ?? runNative,
    gitExecutable: options.gitExecutable ?? "git",
    ghExecutable: options.ghExecutable ?? "gh",
    now: options.now,
    resolveCacheMs: options.resolveCacheMs,
  });
  const openExternal = options.openExternal ?? openExternalNative;
  const revealFolder = options.revealFolder ?? revealFolderNative;

  return {
    resolveProjects: (paths: string[]): Promise<ProjectPathResolution[]> =>
      service.resolveProjects(repoPaths(paths)),
    readRepository: (root: string): Promise<RepositorySnapshot> =>
      service.readRepository(absoluteRepoPath(root, "Project root")),
    readGithub: (root: string): Promise<GithubQuery<GithubRepositoryStatus>> =>
      service.readGithub(absoluteRepoPath(root, "Project root")),
    listIssues: (root: string): Promise<GithubQuery<GithubIssueSummary[]>> =>
      service.listIssues(absoluteRepoPath(root, "Project root")),
    getIssue: (root: string, number: number): Promise<GithubQuery<GithubIssueDetail>> =>
      service.getIssue(
        absoluteRepoPath(root, "Project root"),
        repoNumber(number, "Issue number"),
      ),
    listPulls: (root: string): Promise<GithubQuery<GithubPullSummary[]>> =>
      service.listPulls(absoluteRepoPath(root, "Project root")),
    getPull: (root: string, number: number): Promise<GithubQuery<GithubPullDetail>> =>
      service.getPull(
        absoluteRepoPath(root, "Project root"),
        repoNumber(number, "Pull request number"),
      ),
    readFailedLog: (root: string, runIds: number[]): Promise<GithubQuery<GithubFailedLog>> =>
      service.readFailedLog(
        absoluteRepoPath(root, "Project root"),
        repoRunIds(runIds),
      ),
    openExternal: async (url: string) => {
      await openExternal(externalRepoUrl(url));
    },
    revealFolder: async (folder: string) => {
      const target = absoluteRepoPath(folder, "Folder");
      await revealFolder(target);
    },
  };
}

export { REPO_FAILED_LOG_LIMIT };
