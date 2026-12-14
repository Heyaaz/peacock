import { execFile, spawn } from "node:child_process";
import path from "node:path";
import {
  REPO_FAILED_LOG_LIMIT,
  REPO_LIST_LIMIT,
} from "../shared/repo-ipc.js";
import type {
  GithubFailedLog,
  GithubIssueDetail,
  GithubIssueSummary,
  GithubLabel,
  GithubPullDetail,
  GithubPullSummary,
  GithubQuery,
  GithubRepositoryStatus,
  GithubReview,
  GithubReviewState,
  ProjectPathResolution,
  RepoBranch,
  RepoCiSummary,
  RepoWorktree,
  RepositoryRemote,
  RepositorySnapshot,
} from "../shared/repo-ipc.js";


export interface CommandResult {
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  keepTail?: number;
  timeoutMs?: number;
  env?: Readonly<Record<string, string>>;
  cwd?: string;
}

export type CommandRunner = (
  file: string,
  args: readonly string[],
  options?: CommandOptions,
) => Promise<CommandResult>;

export interface RepoServiceOptions {
  gitExecutable?: string;
  ghExecutable?: string;
  run?: CommandRunner;
  now?: () => number;
  resolveCacheMs?: number;
}

const GIT_TIMEOUT = 10_000;
const GH_TIMEOUT = 25_000;
const MAX_BUFFER = 4 * 1024 * 1024;
const DEFAULT_RESOLVE_CACHE_MS = 5000;
const MAX_GIT_PROCESSES = 8;

export class BoundedProcessGate {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly limit: number) {}

  get activeCount(): number {
    return this.active;
  }

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit || this.queue.length > 0)
      await new Promise<void>((resolve) => this.queue.push(resolve));
    else this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next();
      else this.active -= 1;
    };
  }
}
const TRANSIENT_GIT_FAILURE = /\b(?:EAGAIN|EMFILE|ENFILE|ENOMEM|EBUSY|ETIMEDOUT)\b/u;
const DETAIL_LIMIT = 200;
const GITHUB_HOST = "github.com";

const CREDENTIAL =
  /(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})/gu;

const NOT_A_REPOSITORY = /not a git repository|not a working tree|must be run in a work tree/iu;

function isTransientGitFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return (
    (typeof code === "string" && TRANSIENT_GIT_FAILURE.test(code)) ||
    TRANSIENT_GIT_FAILURE.test(errorText(error))
  );
}

export function defaultCommandRunner(ghExecutable: string): CommandRunner {
  return (file, args, options) =>
    new Promise<CommandResult>((resolve, reject) => {
      const timeout = options?.timeoutMs ?? (file === ghExecutable ? GH_TIMEOUT : GIT_TIMEOUT);
      const env = options?.env ? { ...process.env, ...options.env } : undefined;
      if (options?.keepTail !== undefined) {
        runKeepingTail(file, args, timeout, options.keepTail, env, options.cwd).then(resolve, reject);
        return;
      }
      const cwd = options?.cwd;
      execFile(file, args, { timeout, maxBuffer: MAX_BUFFER, windowsHide: true, ...(env ? { env } : {}), ...(cwd ? { cwd } : {}) }, (error, stdout, stderr) => {
        if (error) {
          reject(commandFailure(file, error, stderr));
          return;
        }
        resolve({ stdout, stderr });
      });
    });
}

function runKeepingTail(
  file: string,
  args: readonly string[],
  timeout: number,
  keepTail: number,
  env?: NodeJS.ProcessEnv,
  cwd?: string,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      ...(env ? { env } : {}),
      ...(cwd ? { cwd } : {}),
    });
    let tail = Buffer.alloc(0);
    let stderr = "";
    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      outcome();
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(() => reject(commandFailure(file, { message: `${file} timed out` }, stderr)));
    }, timeout);
    child.stdout.on("data", (chunk: Buffer) => {
      tail = Buffer.concat([tail, chunk]);
      if (tail.length > keepTail) tail = tail.subarray(tail.length - keepTail);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < DETAIL_LIMIT * 4) stderr += chunk.toString("utf8");
    });
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish(() => reject(commandFailure(file, error, stderr))),
    );
    child.on("close", (code) =>
      finish(() =>
        code === 0
          ? resolve({ stdout: tail.toString("utf8"), stderr })
          : reject(commandFailure(file, { message: `${file} exited with ${code}` }, stderr)),
      ),
    );
  });
}

function commandFailure(
  file: string,
  error: { message: string; code?: string | number | null },
  stderr: string,
): Error {
  const failure = new Error(stderr.trim() || error.message || `${file} 실행이 실패했습니다.`);
  if (typeof error.code === "string") (failure as { code?: string }).code = error.code;
  return failure;
}

export function parseWorktreeList(stdout: string): RepoWorktree[] {
  const worktrees: RepoWorktree[] = [];
  let current: RepoWorktree | undefined;
  for (const raw of stdout.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const separator = line.indexOf(" ");
    const key = separator < 0 ? line : line.slice(0, separator);
    const value = separator < 0 ? "" : line.slice(separator + 1).trim();
    if (key === "worktree") {
      if (!value) continue;
      current = {
        path: value,
        head: "",
        main: worktrees.length === 0,
        locked: false,
        prunable: false,
      };
      worktrees.push(current);
      continue;
    }
    if (!current) continue;
    if (key === "HEAD") current.head = value;
    else if (key === "branch") {
      const name = value.replace(/^refs\/heads\//u, "");
      if (name) current.branch = name;
    } else if (key === "locked") current.locked = true;
    else if (key === "prunable") current.prunable = true;
  }
  return worktrees;
}

export function countStatusEntries(stdout: string): number {
  const fields = stdout.split("\0");
  let entries = 0;
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    if (entry.length === 0) continue;
    entries += 1;
    const staged = entry[0];
    const followedByOriginalPath =
      staged === "R" || staged === "C"
        ? index + 1 < fields.length && fields[index + 1].length > 0
        : false;
    if (followedByOriginalPath) index += 1;
  }
  return entries;
}

export interface GithubRemote {
  host: string;
  owner: string;
  name: string;
  slug: string;
  webUrl: string;
}

const REMOTE_SCHEMES = new Set(["https:", "http:", "ssh:", "git:"]);
const SCP_REMOTE = /^(?:[^/@:]+@)?([^/@:]+):(?!\/)(.+)$/u;

function publicRemoteUrl(url: string): string {
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(url)) {
    try {
      const parsed = new URL(url);
      parsed.username = "";
      parsed.password = "";
      return parsed.toString().replace(/\/$/u, url.endsWith("/") ? "/" : "");
    } catch {
    }
  }
  return url.replace(/^([^/@:]+)@([^/@:]+):(?!\/)/u, "$2:");
}

export function parseGithubRemote(url: string): GithubRemote | undefined {
  const trimmed = url.trim();
  if (!trimmed) return undefined;
  let host: string;
  let pathPart: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return undefined;
    }
    if (!REMOTE_SCHEMES.has(parsed.protocol)) return undefined;
    host = parsed.hostname;
    pathPart = parsed.pathname;
  } else {
    const scp = SCP_REMOTE.exec(trimmed);
    if (!scp) return undefined;
    host = scp[1];
    pathPart = scp[2];
  }
  if (host.toLowerCase() !== GITHUB_HOST) return undefined;
  const segments = pathPart.split("/").filter((segment) => segment.length > 0);
  if (segments.length !== 2) return undefined;
  const owner = segments[0];
  const name = segments[1].replace(/\.git$/u, "");
  if (!owner || !name) return undefined;
  return {
    host: GITHUB_HOST,
    owner,
    name,
    slug: `${GITHUB_HOST}/${owner}/${name}`,
    webUrl: `https://${GITHUB_HOST}/${owner}/${name}`,
  };
}

const FAILING_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED", "STALE"]);
const FAILING_STATES = new Set(["FAILURE", "ERROR"]);
const PENDING_STATES = new Set(["PENDING", "EXPECTED"]);

export function entryOutcome(entry: unknown): "failing" | "pending" | "passing" {
  const source = asRecord(entry);
  const status = upper(source.status);
  const conclusion = upper(source.conclusion);
  const state = upper(source.state);
  if (FAILING_CONCLUSIONS.has(conclusion) || FAILING_STATES.has(state)) return "failing";
  if ((status !== "" && status !== "COMPLETED") || PENDING_STATES.has(state)) return "pending";
  return "passing";
}

const ACTIONS_RUN = /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/(\d+)(?:[/?#]|$)/u;

function actionsRunId(entry: unknown): number | undefined {
  const source = asRecord(entry);
  for (const key of ["detailsUrl", "details_url", "targetUrl", "target_url"]) {
    const match = ACTIONS_RUN.exec(text(source, key));
    const id = match ? Number(match[1]) : NaN;
    if (Number.isSafeInteger(id) && id > 0) return id;
  }
  return undefined;
}

function summarize(entries: readonly unknown[]): RepoCiSummary {
  let failing = 0;
  let pending = 0;
  const failedRuns: number[] = [];
  for (const entry of entries) {
    const outcome = entryOutcome(entry);
    if (outcome === "failing") {
      failing += 1;
      const run = actionsRunId(entry);
      if (run !== undefined && !failedRuns.includes(run)) failedRuns.push(run);
    } else if (outcome === "pending") pending += 1;
  }
  const total = entries.length;
  const state = total === 0 ? "none" : failing > 0 ? "failing" : pending > 0 ? "pending" : "passing";
  return { state, total, failing, pending, failedRuns };
}

export function logTail(log: string, limit: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(log, "utf8");
  if (bytes.length <= limit) return { text: log, truncated: false };
  const tail = bytes.subarray(bytes.length - limit).toString("utf8");
  const lineStart = tail.indexOf("\n");
  return { text: lineStart >= 0 ? tail.slice(lineStart + 1) : tail, truncated: true };
}

export function summarizeCheckRuns(entries: readonly unknown[]): RepoCiSummary {
  return summarize(entries);
}

export function summarizeRollup(entries: readonly unknown[]): RepoCiSummary {
  return summarize(entries);
}

export interface GithubFailureClassification {
  state: "no-cli" | "unauthenticated" | "unreachable" | "error";
  detail: string;
}

const NO_CLI = /ENOENT|command not found|not recognized as an internal or external command/iu;
const UNAUTHENTICATED = /gh auth login|not logged|authentication|Bad credentials|HTTP 401|401 Unauthorized/iu;
const UNREACHABLE =
  /could not resolve host|no such host|dial tcp|network is unreachable|connection refused|i\/o timeout|timed out|timeout|proxy|TLS handshake|HTTP 50[0-9]|HTTP 429|rate limit/iu;

export function classifyGithubFailure(error: unknown): GithubFailureClassification {
  const message = errorText(error);
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (code === "ENOENT" || NO_CLI.test(message)) {
    return { state: "no-cli", detail: "GitHub CLI(gh)를 찾을 수 없습니다." };
  }
  const reason = redactDetail(message);
  if (UNAUTHENTICATED.test(message)) {
    return { state: "unauthenticated", detail: redactDetail(`GitHub 인증이 필요합니다. ${reason}`) };
  }
  if (UNREACHABLE.test(message)) {
    return { state: "unreachable", detail: reason || "GitHub에 연결할 수 없습니다." };
  }
  return { state: "error", detail: reason || "GitHub 정보를 읽지 못했습니다." };
}

export function errorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (!error || typeof error !== "object") return "";
  const source = error as { message?: unknown; stderr?: unknown };
  const parts = [source.message, source.stderr].filter(
    (part): part is string => typeof part === "string" && part.length > 0,
  );
  return parts.filter((part, index) => parts.indexOf(part) === index).join(" ");
}

export function redactDetail(text: string): string {
  const collapsed = text.replace(CREDENTIAL, "[redacted]").replace(/\s+/gu, " ").trim();
  return collapsed.length > DETAIL_LIMIT
    ? `${collapsed.slice(0, DETAIL_LIMIT - 1)}…`
    : collapsed;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export function asList(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function text(source: Record<string, unknown>, key: string): string {
  const value = source[key];
  return typeof value === "string" ? value : "";
}

function upper(value: unknown): string {
  return typeof value === "string" ? value.trim().toUpperCase() : "";
}

function amount(source: Record<string, unknown>, key: string): number {
  const value = source[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function issueState(value: string): "open" | "closed" {
  return value.toLowerCase() === "open" ? "open" : "closed";
}

function pullState(value: string): "open" | "closed" | "merged" {
  const state = value.toLowerCase();
  if (state === "open") return "open";
  if (state === "merged") return "merged";
  return "closed";
}

function reviewDecision(value: string): GithubReviewState {
  switch (value.trim().toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "REVIEW_REQUIRED":
      return "review-required";
    default:
      return "none";
  }
}

function reviewOutcome(value: string): GithubReview["state"] {
  switch (value.trim().toUpperCase()) {
    case "APPROVED":
      return "approved";
    case "CHANGES_REQUESTED":
      return "changes-requested";
    case "COMMENTED":
      return "commented";
    case "DISMISSED":
      return "dismissed";
    default:
      return "pending";
  }
}

function mergeableState(value: string): GithubPullDetail["mergeable"] {
  switch (value.trim().toUpperCase()) {
    case "MERGEABLE":
      return "mergeable";
    case "CONFLICTING":
      return "conflicting";
    default:
      return "unknown";
  }
}

function labelsOf(value: unknown): GithubLabel[] {
  return asList(value).map((entry) => {
    const label = asRecord(entry);
    return { name: text(label, "name"), color: text(label, "color") };
  });
}

function loginsOf(value: unknown): string[] {
  return asList(value)
    .map((entry) => text(asRecord(entry), "login"))
    .filter((login) => login.length > 0);
}

function parseIssue(value: unknown): GithubIssueSummary {
  const source = asRecord(value);
  return {
    number: amount(source, "number"),
    title: text(source, "title"),
    state: issueState(text(source, "state")),
    url: text(source, "url"),
    author: text(asRecord(source.author), "login"),
    labels: labelsOf(source.labels),
    comments: amount(source, "comments"),
    updatedAt: text(source, "updatedAt"),
  };
}

function parseIssueDetail(value: unknown): GithubIssueDetail {
  const source = asRecord(value);
  return {
    ...parseIssue(source),
    body: text(source, "body"),
    createdAt: text(source, "createdAt"),
    assignees: loginsOf(source.assignees),
  };
}

export function parsePull(value: unknown): GithubPullSummary {
  const source = asRecord(value);
  return {
    number: amount(source, "number"),
    title: text(source, "title"),
    state: pullState(text(source, "state")),
    draft: source.isDraft === true,
    url: text(source, "url"),
    author: text(asRecord(source.author), "login"),
    headRefName: text(source, "headRefName"),
    baseRefName: text(source, "baseRefName"),
    review: reviewDecision(text(source, "reviewDecision")),
    ci: summarizeRollup(asList(source.statusCheckRollup)),
    updatedAt: text(source, "updatedAt"),
  };
}

function parsePullDetail(value: unknown): GithubPullDetail {
  const source = asRecord(value);
  return {
    ...parsePull(source),
    crossRepository: source.isCrossRepository === true,
    body: text(source, "body"),
    createdAt: text(source, "createdAt"),
    mergeable: mergeableState(text(source, "mergeable")),
    additions: amount(source, "additions"),
    deletions: amount(source, "deletions"),
    changedFiles: amount(source, "changedFiles"),
    reviews: asList(source.reviews).map((entry) => {
      const review = asRecord(entry);
      const submittedAt = text(review, "submittedAt");
      return {
        author: text(asRecord(review.author), "login"),
        state: reviewOutcome(text(review, "state")),
        ...(submittedAt ? { submittedAt } : {}),
      };
    }),
  };
}

const ISSUE_FIELDS = "number,title,state,url,labels,comments,updatedAt,author";
const ISSUE_DETAIL_FIELDS = `${ISSUE_FIELDS},body,createdAt,assignees`;
export const PULL_FIELDS =
  "number,title,state,isDraft,url,author,headRefName,baseRefName,reviewDecision,updatedAt,statusCheckRollup";
const PULL_DETAIL_FIELDS =
  "number,title,state,isDraft,url,author,headRefName,baseRefName,reviewDecision,updatedAt,createdAt,body,mergeable,additions,deletions,changedFiles,statusCheckRollup,reviews,isCrossRepository";

export type GitRead = (args: readonly string[], cwd: string) => Promise<CommandResult>;

export async function readRemote(
  git: GitRead,
  root: string,
  named?: string,
): Promise<RepositoryRemote | undefined> {
  const listed = await git(["remote"], root);
  const names = listed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) return undefined;
  const name = named !== undefined ? named : names.includes("origin") ? "origin" : names[0];
  if (!names.includes(name)) return undefined;
  const fetched = await git(["remote", "get-url", name], root);
  const url = fetched.stdout.trim();
  if (!url) return undefined;
  const github = parseGithubRemote(url);
  const publicUrl = publicRemoteUrl(url);
  return github
    ? { name, url: publicUrl, slug: github.slug, webUrl: github.webUrl }
    : { name, url: publicUrl };
}

export async function githubQuery<T>(
  remoteOf: () => Promise<RepositoryRemote | undefined>,
  query: (owner: string, name: string) => Promise<T>,
): Promise<GithubQuery<T>> {
  let remote: RepositoryRemote | undefined;
  try {
    remote = await remoteOf();
  } catch (error) {
    return { state: "error", detail: redactDetail(errorText(error)) || "원격 저장소를 읽지 못했습니다." };
  }
  if (!remote) return { state: "no-remote" };
  const github = parseGithubRemote(remote.url);
  if (!github) return { state: "not-github", remote: remote.url };
  try {
    return { state: "ok", value: await query(github.owner, github.name) };
  } catch (error) {
    return classifyGithubFailure(error);
  }
}

export async function readGhJson(
  run: CommandRunner,
  ghExecutable: string,
  args: readonly string[],
  options?: CommandOptions,
): Promise<unknown> {
  const result = await run(ghExecutable, args, options);
  try {
    return JSON.parse(result.stdout) as unknown;
  } catch {
    const sample = result.stdout.trim().slice(0, DETAIL_LIMIT);
    throw new Error(sample ? `gh 응답을 읽지 못했습니다: ${sample}` : "gh가 빈 응답을 반환했습니다.");
  }
}

interface CachedResolution {
  at: number;
  resolution: ProjectPathResolution;
}

export class RepoService {
  private readonly gitExecutable: string;
  private readonly ghExecutable: string;
  private readonly run: CommandRunner;
  private readonly now: () => number;
  private readonly resolveCacheMs: number;
  private readonly resolutions = new Map<string, CachedResolution>();
  private readonly pendingResolutions = new Map<string, Promise<ProjectPathResolution>>();
  private readonly pendingReads = new Map<string, Promise<RepositorySnapshot>>();
  private readonly gitGate = new BoundedProcessGate(MAX_GIT_PROCESSES);

  constructor(options: RepoServiceOptions = {}) {
    this.gitExecutable = options.gitExecutable ?? "git";
    this.ghExecutable = options.ghExecutable ?? "gh";
    this.run = options.run ?? defaultCommandRunner(this.ghExecutable);
    this.now = options.now ?? Date.now;
    this.resolveCacheMs = options.resolveCacheMs ?? DEFAULT_RESOLVE_CACHE_MS;
  }

  async resolveProjects(paths: readonly string[]): Promise<ProjectPathResolution[]> {
    const asked = [...new Set(paths.map((entry) => entry.trim()))];
    const resolved = new Map<string, ProjectPathResolution>();
    await Promise.all(
      asked.map(async (trimmed) => {
        resolved.set(trimmed, await this.resolveProject(trimmed));
      }),
    );
    return paths.map((inputPath) => {
      const trimmed = inputPath.trim();
      const entry = resolved.get(trimmed);
      return entry ? { ...entry, path: inputPath } : { path: inputPath, root: inputPath, repository: false };
    });
  }

  private async resolveProject(trimmed: string): Promise<ProjectPathResolution> {
    const cached = this.resolutions.get(trimmed);
    if (cached && this.now() - cached.at < this.resolveCacheMs) return cached.resolution;
    const pending = this.pendingResolutions.get(trimmed);
    if (pending) return pending;
    const lookup = this.lookupProject(trimmed).then(({ resolution, cacheable }) => {
      if (cacheable) this.resolutions.set(trimmed, { at: this.now(), resolution });
      return resolution;
    });
    this.pendingResolutions.set(trimmed, lookup);
    try {
      return await lookup;
    } finally {
      this.pendingResolutions.delete(trimmed);
    }
  }

  private async lookupProject(
    trimmed: string,
  ): Promise<{ resolution: ProjectPathResolution; cacheable: boolean }> {
    const outside = { path: trimmed, root: trimmed, repository: false };
    if (!trimmed || !path.isAbsolute(trimmed)) return { resolution: outside, cacheable: true };
    for (let attempt = 0; ; attempt += 1) {
      try {
        const listed = await this.git(["worktree", "list", "--porcelain"], trimmed);
        const [main] = parseWorktreeList(listed.stdout);
        return {
          resolution: main ? { path: trimmed, root: main.path, repository: true } : outside,
          cacheable: true,
        };
      } catch (error) {
        if (attempt === 0 && isTransientGitFailure(error)) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          continue;
        }
        return { resolution: outside, cacheable: !isTransientGitFailure(error) };
      }
    }
  }

  async readRepository(root: string): Promise<RepositorySnapshot> {
    const pending = this.pendingReads.get(root);
    if (pending) return pending;
    const read = this.readRepositoryNow(root);
    this.pendingReads.set(root, read);
    try {
      return await read;
    } finally {
      this.pendingReads.delete(root);
    }
  }

  private async readRepositoryNow(root: string): Promise<RepositorySnapshot> {
    const name = path.basename(root);
    const refreshedAt = new Date(this.now()).toISOString();
    let worktrees: RepoWorktree[];
    let failure: string | undefined;
    try {
      const listed = await this.git(["worktree", "list", "--porcelain"], root);
      worktrees = parseWorktreeList(listed.stdout);
    } catch (error) {
      worktrees = [];
      if (!NOT_A_REPOSITORY.test(errorText(error)))
        failure = redactDetail(errorText(error)) || "저장소를 읽지 못했습니다.";
    }
    if (worktrees.length === 0) {
      const empty: RepositorySnapshot = {
        root,
        name,
        repository: false,
        branch: "",
        branches: [],
        worktrees: [],
        refreshedAt,
      };
      if (failure) empty.error = failure;
      return empty;
    }
    const failures: string[] = [];
    const [changed, branches, remote] = await Promise.all([
      Promise.all(worktrees.map((worktree) => this.changedEntries(worktree.path))),
      this.guarded<RepoBranch[]>("브랜치 목록", failures, () => this.listBranches(root, worktrees), []),
      this.guarded<RepositoryRemote | undefined>("원격", failures, () => this.readRemote(root), undefined),
    ]);
    changed.forEach((count, index) => {
      if (count !== undefined) worktrees[index].changed = count;
    });
    const snapshot: RepositorySnapshot = {
      root,
      name,
      repository: true,
      branch: worktrees[0].branch ?? "",
      branches,
      worktrees,
      refreshedAt,
    };
    if (remote) snapshot.remote = remote;
    if (failures.length > 0) {
      snapshot.error = redactDetail(`저장소 정보를 일부만 읽었습니다: ${failures.join("; ")}`);
    }
    return snapshot;
  }

  private async changedEntries(worktreePath: string): Promise<number | undefined> {
    try {
      const status = await this.git(["status", "--porcelain=v1", "-z"], worktreePath);
      return countStatusEntries(status.stdout);
    } catch {
      return undefined;
    }
  }

  private async listBranches(root: string, worktrees: readonly RepoWorktree[]): Promise<RepoBranch[]> {
    const listed = await this.git(["branch", "--format=%(refname:short)%09%(upstream:short)"], root);
    const branches = new Map<string, RepoBranch>();
    for (const raw of listed.stdout.split("\n")) {
      const name = raw.split("\t")[0].trim();
      if (!name || name.startsWith("(HEAD detached")) continue;
      if (!branches.has(name)) branches.set(name, { name });
    }
    for (const worktree of worktrees) {
      if (!worktree.branch) continue;
      const branch = branches.get(worktree.branch);
      if (branch) branch.worktreePath = worktree.path;
    }
    return [...branches.values()].sort((left, right) => left.name.localeCompare(right.name));
  }

  private readRemote(root: string): Promise<RepositoryRemote | undefined> {
    return readRemote((args, cwd) => this.git(args, cwd), root);
  }

  private githubQuery<T>(
    root: string,
    query: (owner: string, name: string) => Promise<T>,
  ): Promise<GithubQuery<T>> {
    return githubQuery(() => this.readRemote(root), query);
  }

  private ghJson(args: readonly string[]): Promise<unknown> {
    return readGhJson(this.run, this.ghExecutable, args);
  }

  async readGithub(root: string): Promise<GithubQuery<GithubRepositoryStatus>> {
    return this.githubQuery(root, async (owner, name) => {
      const fullName = `${owner}/${name}`;
      const repository = asRecord(await this.ghJson(["api", `repos/${fullName}`]));
      const defaultBranch = text(repository, "default_branch");
      const [issues, pulls, checks] = await Promise.all([
        this.ghJson(["api", `search/issues?q=repo:${fullName}+is:issue+is:open&per_page=1`]),
        this.ghJson(["api", `search/issues?q=repo:${fullName}+is:pr+is:open&per_page=1`]),
        this.ghJson(["api", `repos/${fullName}/commits/${defaultBranch || "HEAD"}/check-runs?per_page=100`]),
      ]);
      return {
        fullName,
        url: `https://${GITHUB_HOST}/${fullName}`,
        defaultBranch,
        openIssues: amount(asRecord(issues), "total_count"),
        openPulls: amount(asRecord(pulls), "total_count"),
        ci: summarizeCheckRuns(asList(asRecord(checks).check_runs)),
        private: repository.private === true,
      };
    });
  }

  async listIssues(root: string): Promise<GithubQuery<GithubIssueSummary[]>> {
    return this.githubQuery(root, async (owner, name) =>
      asList(
        await this.ghJson([
          "issue",
          "list",
          "--repo",
          `${owner}/${name}`,
          "--state",
          "open",
          "--limit",
          String(REPO_LIST_LIMIT),
          "--json",
          ISSUE_FIELDS,
        ]),
      ).map(parseIssue),
    );
  }

  async getIssue(root: string, number: number): Promise<GithubQuery<GithubIssueDetail>> {
    return this.githubQuery(root, async (owner, name) =>
      parseIssueDetail(
        await this.ghJson([
          "issue",
          "view",
          String(number),
          "--repo",
          `${owner}/${name}`,
          "--json",
          ISSUE_DETAIL_FIELDS,
        ]),
      ),
    );
  }

  async listPulls(root: string): Promise<GithubQuery<GithubPullSummary[]>> {
    return this.githubQuery(root, async (owner, name) =>
      asList(
        await this.ghJson([
          "pr",
          "list",
          "--repo",
          `${owner}/${name}`,
          "--state",
          "open",
          "--limit",
          String(REPO_LIST_LIMIT),
          "--json",
          PULL_FIELDS,
        ]),
      ).map(parsePull),
    );
  }

  async getPull(root: string, number: number): Promise<GithubQuery<GithubPullDetail>> {
    return this.githubQuery(root, async (owner, name) =>
      parsePullDetail(
        await this.ghJson([
          "pr",
          "view",
          String(number),
          "--repo",
          `${owner}/${name}`,
          "--json",
          PULL_DETAIL_FIELDS,
        ]),
      ),
    );
  }

  async readFailedLog(root: string, runIds: readonly number[]): Promise<GithubQuery<GithubFailedLog>> {
    return this.githubQuery(root, async (owner, name) => {
      const repository = `${owner}/${name}`;
      const share = Math.floor(REPO_FAILED_LOG_LIMIT / Math.max(1, runIds.length));
      const runs: GithubFailedLog["runs"] = [];
      const parts: string[] = [];
      let truncated = false;
      let firstFailure: unknown;
      for (const id of runIds) {
        const url = `https://${GITHUB_HOST}/${repository}/actions/runs/${id}`;
        let stdout: string;
        try {
          ({ stdout } = await this.run(
            this.ghExecutable,
            ["run", "view", String(id), "--repo", repository, "--log-failed"],
            { keepTail: share + 1 },
          ));
        } catch (error) {
          if (classifyGithubFailure(error).state !== "error") throw error;
          firstFailure ??= error;
          runs.push({ id, url, skipped: redactDetail(errorText(error)) || "로그를 읽지 못했습니다." });
          continue;
        }
        const tail = logTail(stdout, share);
        truncated ||= tail.truncated;
        runs.push({ id, url });
        parts.push(runIds.length > 1 ? `# ${url}\n${tail.text}` : tail.text);
      }
      if (parts.length === 0 && firstFailure !== undefined) throw firstFailure;
      return { runs, log: parts.join("\n").replace(CREDENTIAL, "[redacted]"), truncated };
    });
  }

  private async git(args: readonly string[], cwd: string): Promise<CommandResult> {
    const release = await this.gitGate.acquire();
    try {
      return await this.run(this.gitExecutable, ["-C", cwd, ...args]);
    } finally {
      release();
    }
  }

  private async guarded<T>(
    part: string,
    failures: string[],
    read: () => Promise<T>,
    fallback: T,
  ): Promise<T> {
    try {
      return await read();
    } catch (error) {
      failures.push(`${part}: ${redactDetail(errorText(error)) || "읽지 못했습니다."}`);
      return fallback;
    }
  }
}
