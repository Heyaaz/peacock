import { invoke } from "@tauri-apps/api/core";
import type {
  ManagedWorktree,
  WorktreePull,
  WorktreeSetupReport,
} from "../../shared/agent-contract";
import { safeBranchName } from "../../shared/parallel-run";
import type { ProjectSettings } from "../../shared/project-settings";
import { parseProjectSettingsDocument } from "./native-settings-model";

function worktreeError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === "string") {
    try {
      const parsed = JSON.parse(error) as { message?: unknown };
      if (parsed && typeof parsed.message === "string" && parsed.message)
        return new Error(parsed.message);
    } catch {
      return new Error(error);
    }
    return new Error(error);
  }
  return new Error(String(error));
}

const MAX_PATH = 4096;
const SAFE_SUFFIX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const GIT_TIMEOUT_MS = 120_000;
const PROJECT_SETTINGS_FILE = "project-settings.json";
const PROJECT_SETTINGS_KEY = "peacock-native:project-settings";
const BENIGN_COPY_SKIPS: ReadonlySet<string> = new Set(["missing", "tracked", "exists"]);
const REPORT_OUTPUT_LIMIT = 2000;

export interface NativeWorktreeRequest {
  workspace: string;
  branch?: string;
  branchExisting?: boolean;
  pull?: WorktreePull;
  suffix: string;
}

export interface NativeWorktreeCreation {
  worktree: ManagedWorktree;
  branchExisted: boolean;
  setup?: WorktreeSetupReport;
}

export interface NativeWorktreeOptions {
  readProjectSettings?: (roots: readonly string[]) => Promise<ProjectSettings | undefined>;
  freshBranch?: boolean;
}

interface NativeCopyReport {
  copied?: unknown;
  skipped?: unknown;
}

interface NativeSetupReport {
  status?: unknown;
  exitCode?: unknown;
  output?: unknown;
}

interface NativePreparation {
  copy?: NativeCopyReport;
  setup?: NativeSetupReport;
}

interface NativeRepoRunResult {
  stdout?: unknown;
  stderr?: unknown;
  code?: unknown;
}

interface GitResult {
  stdout: string;
  stderr: string;
  code: number;
}

export function checkedAbsoluteWorkspace(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_PATH ||
    !value.startsWith("/") ||
    [...value].some((character) => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127)
  )
    throw new Error("Session workspace must be an absolute directory");
  return value;
}

export function checkedWorktreePull(value: unknown): WorktreePull | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { remote, number } = value as { remote?: unknown; number?: unknown };
  if (
    typeof remote !== "string" ||
    remote.length === 0 ||
    remote.length > 100 ||
    !REMOTE_NAME.test(remote) ||
    typeof number !== "number" ||
    !Number.isSafeInteger(number) ||
    number <= 0
  )
    return undefined;
  return { remote, number };
}

export function checkedWorktreeBranch(value: unknown): string {
  if (!safeBranchName(value)) throw new Error("Session worktree branch is invalid");
  return value;
}

export function worktreeHome(root: string): string {
  const trimmed = root.replace(/\/+$/u, "") || "/";
  const index = trimmed.lastIndexOf("/");
  if (index <= 0) return `/${trimmed.slice(1) || "workspace"}.gajae-worktrees`;
  return `${trimmed.slice(0, index)}/${trimmed.slice(index + 1)}.gajae-worktrees`;
}

async function runGitResult(
  args: readonly string[],
  cwd: string,
  invokeNative: typeof invoke,
): Promise<GitResult> {
  let raw: NativeRepoRunResult;
  try {
    raw = await invokeNative<NativeRepoRunResult>("native_repo_run", {
      program: "git",
      args: [...args],
      cwd,
      timeoutMs: GIT_TIMEOUT_MS,
      keepTail: null,
    });
  } catch (error) {
    throw worktreeError(error);
  }
  return {
    stdout: typeof raw?.stdout === "string" ? raw.stdout : "",
    stderr: typeof raw?.stderr === "string" ? raw.stderr : "",
    code: typeof raw?.code === "number" ? raw.code : 1,
  };
}

async function git(
  args: readonly string[],
  cwd: string,
  invokeNative: typeof invoke,
): Promise<string> {
  const result = await runGitResult(args, cwd, invokeNative);
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || `git exited with code ${result.code}`);
  }
  return result.stdout;
}

async function localBranchExists(
  root: string,
  branch: string,
  invokeNative: typeof invoke,
): Promise<boolean> {
  const result = await runGitResult(
    ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`],
    root,
    invokeNative,
  );
  return result.code === 0;
}

async function onOneRemote(
  root: string,
  branch: string,
  invokeNative: typeof invoke,
): Promise<boolean> {
  const [remotes, refs] = await Promise.all([
    git(["remote"], root, invokeNative),
    git(["for-each-ref", "--format=%(refname)", "refs/remotes/"], root, invokeNative),
  ]);
  const present = new Set(
    refs
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean),
  );
  let count = 0;
  for (const remote of remotes.split(/\r?\n/u).map((line) => line.trim())) {
    if (remote && present.has(`refs/remotes/${remote}/${branch}`)) count += 1;
  }
  return count === 1;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function storedProjectSettings(
  roots: readonly string[],
  invokeNative: typeof invoke,
): Promise<ProjectSettings | undefined> {
  let stored: unknown;
  try {
    const raw = await invokeNative<unknown>("native_store_read", { name: PROJECT_SETTINGS_FILE });
    if (typeof raw === "string") stored = JSON.parse(raw);
  } catch {
    stored = undefined;
  }
  if (stored === undefined) {
    try {
      const local =
        typeof localStorage === "undefined" ? null : localStorage.getItem(PROJECT_SETTINGS_KEY);
      if (local) stored = JSON.parse(local);
    } catch {
      stored = undefined;
    }
  }
  if (!isRecord(stored)) return undefined;
  const projects = parseProjectSettingsDocument(stored);
  for (const root of roots) {
    const settings = projects.get(root);
    if (settings) return settings;
  }
  return undefined;
}

export function worktreeSetupReport(
  preparation: NativePreparation,
): WorktreeSetupReport | undefined {
  const skipped = Array.isArray(preparation.copy?.skipped) ? preparation.copy.skipped : [];
  const copyProblems = skipped.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.path !== "string" || typeof entry.reason !== "string")
      return [];
    return BENIGN_COPY_SKIPS.has(entry.reason) ? [] : [{ path: entry.path, reason: entry.reason }];
  });
  const setup = preparation.setup;
  const failed =
    isRecord(setup) && setup.status !== "ok" && typeof setup.status === "string"
      ? (setup as { status: string; exitCode?: unknown; output?: unknown })
      : undefined;
  if (copyProblems.length === 0 && !failed) return undefined;
  const status =
    failed?.status === "timeout" || failed?.status === "error" ? failed.status : "failed";
  return {
    ...(copyProblems.length > 0 ? { copyProblems } : {}),
    ...(failed
      ? {
          setup: {
            status,
            ...(typeof failed.exitCode === "number" ? { exitCode: failed.exitCode } : {}),
            output: (typeof failed.output === "string" ? failed.output : "")
              .slice(-REPORT_OUTPUT_LIMIT)
              .trim(),
          },
        }
      : {}),
  };
}

export async function excludeGjcState(
  workspace: string,
  invokeNative: typeof invoke = invoke,
): Promise<boolean> {
  try {
    return (
      (await invokeNative<unknown>("native_exclude_gjc_state", {
        workspace: checkedAbsoluteWorkspace(workspace),
      })) === true
    );
  } catch {
    return false;
  }
}

async function prepareNativeWorktree(
  input: { root: string; workspace: string; worktree: ManagedWorktree },
  invokeNative: typeof invoke,
  options: NativeWorktreeOptions,
): Promise<WorktreeSetupReport | undefined> {
  let settings: ProjectSettings | undefined;
  try {
    settings = await (options.readProjectSettings ?? ((roots) => storedProjectSettings(roots, invokeNative)))(
      [...new Set([input.root, input.workspace])],
    );
  } catch {
    settings = undefined;
  }
  const copyFiles = settings?.copyFiles ?? [];
  const setupScript = settings?.setupScript.trim() ? settings.setupScript : "";
  if (copyFiles.length === 0 && !setupScript) return undefined;
  try {
    const preparation = await invokeNative<NativePreparation>("native_worktree_prepare", {
      sourceRoot: input.root,
      worktreePath: input.worktree.path,
      branch: input.worktree.branch,
      copyFiles: [...copyFiles],
      setupScript,
    });
    return worktreeSetupReport(isRecord(preparation) ? preparation : {});
  } catch (error) {
    const output = error instanceof Error ? error.message : String(error);
    return {
      ...(copyFiles.length > 0
        ? { copyProblems: copyFiles.map((path) => ({ path, reason: "failed" })) }
        : {}),
      ...(setupScript ? { setup: { status: "error" as const, output: output.slice(-REPORT_OUTPUT_LIMIT) } } : {}),
    };
  }
}

export async function createNativeWorktree(
  request: NativeWorktreeRequest,
  invokeNative: typeof invoke = invoke,
  options: NativeWorktreeOptions = {},
): Promise<NativeWorktreeCreation> {
  const workspace = checkedAbsoluteWorkspace(request.workspace);
  if (typeof request.suffix !== "string" || !SAFE_SUFFIX.test(request.suffix))
    throw new Error("Session worktree suffix is invalid");
  const requestedBranch =
    request.branch === undefined ? undefined : checkedWorktreeBranch(request.branch);
  if (request.branchExisting === true && requestedBranch === undefined)
    throw new Error("Only a named worktree branch can be required to exist");
  if (request.branchExisting !== undefined && request.branchExisting !== true)
    throw new Error("Only a named worktree branch can be required to exist");
  if (request.pull !== undefined) {
    const pull = checkedWorktreePull(request.pull);
    if (!pull) throw new Error("Only a named new worktree branch can be fetched from a pull request head");
    if (requestedBranch === undefined) throw new Error("Only a named new worktree branch can be fetched from a pull request head");
    if (request.branchExisting !== undefined)
      throw new Error("Only a named new worktree branch can be fetched from a pull request head");
  }

  const root = (await git(["rev-parse", "--show-toplevel"], workspace, invokeNative)).trim();
  if (!root) throw new Error("Workspace is not a git repository");
  const branch = requestedBranch ?? `peacock/${request.suffix}`;
  if (!safeBranchName(branch)) throw new Error("Session worktree branch is invalid");
  const worktreePath = `${worktreeHome(root)}/${request.suffix}`;
  const branchExisted = options.freshBranch ? false : await localBranchExists(root, branch, invokeNative);
  const pull = request.pull === undefined ? undefined : checkedWorktreePull(request.pull);
  if (!branchExisted && pull) {
    try {
      await git(
        ["fetch", "--no-tags", pull.remote, `pull/${pull.number}/head:refs/heads/${branch}`],
        root,
        invokeNative,
      );
    } catch (error) {
      throw new Error(`PR #${pull.number}의 head를 ${pull.remote}에서 받아 오지 못했습니다.`, {
        cause: error,
      });
    }
  }
  const remoteBranch =
    !options.freshBranch &&
    !branchExisted &&
    requestedBranch !== undefined &&
    !pull &&
    (await onOneRemote(root, branch, invokeNative));
  const existingBranch = branchExisted || remoteBranch || request.branchExisting === true || pull !== undefined;
  try {
    await git(
      [
        "worktree",
        "add",
        ...(existingBranch ? [worktreePath, branch] : ["-b", branch, worktreePath]),
      ],
      root,
      invokeNative,
    );
  } catch (error) {
    if (request.branchExisting && !branchExisted) {
      throw new Error(
        `브랜치 ${branch}을(를) 로컬이나 원격에서 찾지 못했습니다. git fetch로 받아 온 뒤 다시 시도하세요.`,
        { cause: error },
      );
    }
    throw error;
  }
  const worktree: ManagedWorktree = {
    sourceWorkspace: root,
    path: worktreePath,
    branch,
    managed: true,
    createdBranch: !branchExisted,
  };
  await excludeGjcState(worktreePath, invokeNative);
  const setup = await prepareNativeWorktree({ root, workspace, worktree }, invokeNative, options);
  return { worktree, branchExisted, ...(setup ? { setup } : {}) };
}
