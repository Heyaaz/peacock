/*
 * Parts adapted from Ovis (https://github.com/devswha/ovis), MIT License, Copyright (c) 2026 devswha:
 * the descriptor-closing launch (app/electron/src/children.ts `withoutInherited`) and the
 * `env -0` block reader (server/herdr-core/terminal-env.ts `envBlock`).
 */
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { homedir } from "node:os";
import { runtimePath } from "../runtime-path.js";
import { withUtf8Locale } from "../shell-locale.js";

type SourceEnv = Readonly<Record<string, string | undefined>>;

const CORE_ENV = /^(?:HOME|USER|LOGNAME|SHELL|LANG|LC_[A-Z_]+|TZ|TMPDIR|SSH_AUTH_SOCK|__CF_USER_TEXT_ENCODING)$/u;

const CONTAMINATED =
  /^(?:CLAUDECODE|CLAUDE_.*|CODEX_.*|AI_AGENT|ELECTRON_.*|NODE_OPTIONS|NO_COLOR|FORCE_COLOR|npm_.*|VSCODE_.*|TERMINFO|GAJAE_.*|.*(?:TOKEN|SECRET|PASSWORD|API_KEY).*)$/iu;

export function coreEnvironment(
  source: SourceEnv,
  options: { session: string; path: string; locale?: string },
): Record<string, string> {
  return { ...agentEnvironment(source, options.path, options.locale), HC_SESSION: options.session };
}

export function agentEnvironment(
  source: SourceEnv,
  path: string,
  locale?: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source))
    if (value !== undefined && CORE_ENV.test(name)) env[name] = value;
  env.PATH = path;
  return withUtf8Locale(env, locale);
}

export function contaminatedNames(env: Readonly<Record<string, string>>): string[] {
  return Object.keys(env)
    .filter((name) => CONTAMINATED.test(name))
    .sort();
}

export function parseEnvBlock(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .split("\0")
      .filter((entry) => entry.includes("="))
      .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)]),
  );
}

export const CLOSE_INHERITED =
  'for fd in $(ls /dev/fd 2>/dev/null); do if [ "$fd" -gt 2 ] 2>/dev/null; then eval "exec $fd>&-" 2>/dev/null; fi; done; exec "$@"';

export function withoutInherited(
  command: string,
  args: readonly string[],
  bash = "/bin/bash",
  platform: NodeJS.Platform = process.platform,
): [string, string[]] {
  if (platform === "win32" || !isFile(bash)) return [command, [...args]];
  return [bash, ["-c", CLOSE_INHERITED, "gajae", command, ...args]];
}

const PATH_START = "__GAJAE_PATH_START__";
const PATH_END = "__GAJAE_PATH_END__";

export function parseLoginPath(output: string): string | null {
  const lines = output.split(/\r?\n/u);
  const start = lines.lastIndexOf(PATH_START);
  if (start === -1 || lines[start + 2] !== PATH_END) return null;
  const value = lines[start + 1]!.trim();
  return value === "" ? null : value;
}

export function loginShellPath(options: {
  shell: string;
  env: Readonly<Record<string, string>>;
  timeoutMs?: number;
}): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? 3000;
  const script = `printf '\\n%s\\n%s\\n%s\\n' '${PATH_START}' "$PATH" '${PATH_END}'`;
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const finish = (value: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(options.shell, ["-l", "-i", "-c", script], {
        env: { ...options.env, GAJAE_PATH_PROBE: "1" },
        cwd: homeDirectory(options.env.HOME),
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
      });
    } catch {
      finish(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      finish(null);
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (output.length < 256 * 1024) output += chunk.toString("utf8");
    });
    child.on("error", () => finish(null));
    child.on("close", () => finish(parseLoginPath(output)));
  });
}

export async function corePath(source: SourceEnv, timeoutMs?: number): Promise<string> {
  const shell = source.SHELL && source.SHELL.startsWith("/") ? source.SHELL : "/bin/zsh";
  const base: Record<string, string> = {};
  for (const [name, value] of Object.entries(source))
    if (value !== undefined && CORE_ENV.test(name)) base[name] = value;
  base.PATH = runtimePath(source.PATH ?? "");
  const login = await loginShellPath({ shell, env: base, timeoutMs }).catch(() => null);
  return runtimePath(login ?? source.PATH ?? "");
}

function homeDirectory(home: string | undefined): string {
  try {
    if (home && statSync(home).isDirectory()) return home;
  } catch {
  }
  return homedir();
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}
