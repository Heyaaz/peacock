import { execFile, spawn } from "node:child_process";
import {
  RepoService as SharedRepoService,
  type CommandOptions,
  type CommandResult,
  type CommandRunner,
  type RepoServiceOptions,
} from "../shared/repo-service-core.js";

export * from "../shared/repo-service-core.js";

const GIT_TIMEOUT = 10_000;
const GH_TIMEOUT = 25_000;
const MAX_BUFFER = 4 * 1024 * 1024;
const DETAIL_LIMIT = 200;

export class RepoService extends SharedRepoService {
  constructor(options: RepoServiceOptions = {}) {
    const ghExecutable = options.ghExecutable ?? "gh";
    super({ ...options, run: options.run ?? defaultCommandRunner(ghExecutable) });
  }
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
      execFile(
        file,
        args,
        {
          timeout,
          maxBuffer: MAX_BUFFER,
          windowsHide: true,
          ...(env ? { env } : {}),
          ...(cwd ? { cwd } : {}),
        },
        (error, stdout, stderr) => {
          if (error) {
            reject(commandFailure(file, error, stderr));
            return;
          }
          resolve({ stdout, stderr });
        },
      );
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
