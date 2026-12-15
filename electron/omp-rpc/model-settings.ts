import { spawn } from "node:child_process";
import { withoutInherited } from "../herdr-core/env.js";
import type { OmpConfigRunner } from "../../shared/omp-rpc/model-settings.js";

export * from "../../shared/omp-rpc/model-settings.js";

const CONFIG_TIMEOUT_MS = 15_000;

export function ompConfigRunner(options: {
  binary: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
}): OmpConfigRunner {
  return (args) =>
    new Promise<string>((resolve, reject) => {
      const [command, argv] = withoutInherited(options.binary, ["config", ...args]);
      const child = spawn(command, argv, { cwd: options.cwd, env: options.env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      let finished = false;
      const finish = (action: () => void): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        action();
      };
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finish(() => reject(new Error(`omp config ${args.slice(0, 2).join(" ")} timed out`)));
      }, options.timeoutMs ?? CONFIG_TIMEOUT_MS);
      child.stdout.on("data", (chunk: Buffer | string) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer | string) => (stderr += chunk.toString()));
      child.on("error", (error) => finish(() => reject(error)));
      child.on("close", (code) =>
        finish(() => {
          if (code === 0) resolve(stdout);
          else reject(new Error(`omp config ${args.slice(0, 2).join(" ")} failed: ${(stderr || stdout).trim() || `exit ${code}`}`));
        }),
      );
    });
}
