import { execFile } from "node:child_process";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ModelUsageRow,
  ModelUsageSource,
  ModelUsageReport,
} from "../shared/model-usage.js";
import {
  parseAntigravityUsage,
  parseClaudeUsage,
  parseCodexRollout,
} from "../shared/model-usage-parse.js";

export { parseAntigravityUsage, parseClaudeUsage, parseCodexRollout };

const execFileAsync = promisify(execFile);

const TAIL_BYTES = 512 * 1024;

const ANTIGRAVITY_CACHE_MS = 10 * 60_000;

function readTail(file: string, bytes = TAIL_BYTES): string {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    let read = 0;
    while (read < buffer.length) {
      const got = readSync(fd, buffer, read, buffer.length - read, start + read);
      if (got <= 0) break;
      read += got;
    }
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function newestRolloutFiles(root: string, limit: number): string[] {
  const directories = (parent: string): string[] => {
    try {
      return readdirSync(parent, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
        .reverse();
    } catch {
      return [];
    }
  };
  const files: string[] = [];
  const sessions = path.join(root, "sessions");
  for (const year of directories(sessions)) {
    for (const month of directories(path.join(sessions, year))) {
      for (const day of directories(path.join(sessions, year, month))) {
        const directory = path.join(sessions, year, month, day);
        const rolls = readdirSync(directory, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
          .map((entry) => entry.name)
          .sort()
          .reverse();
        for (const roll of rolls) {
          files.push(path.join(directory, roll));
          if (files.length >= limit) return files;
        }
      }
    }
  }
  return files;
}

export interface ModelUsageOptions {
  home?: string;
  resolveAntigravity?: () => Promise<string | undefined>;
  now?: () => number;
}

function failed(id: ModelUsageSource["id"], label: string, note: NonNullable<ModelUsageSource["note"]>): ModelUsageSource {
  return { id, label, rows: [], note };
}

async function readCodexUsage(home: string): Promise<ModelUsageSource | undefined> {
  const directory = process.env["CODEX_HOME"] || path.join(home, ".codex");
  for (const file of newestRolloutFiles(directory, 6)) {
    try {
      const parsed = parseCodexRollout(readTail(file).split("\n"));
      if (!parsed) continue;
      return {
        id: "codex",
        label: "Codex",
        rows: [{ label: parsed.limit, windows: parsed.windows }],
        ...(parsed.recordedAt ? { recordedAt: parsed.recordedAt } : {}),
      };
    } catch {
    }
  }
  return undefined;
}

async function readClaudeUsageFromDisk(home: string): Promise<ModelUsageSource | undefined> {
  const configDirectory = process.env["CLAUDE_CONFIG_DIR"] || path.join(home, ".claude");
  const history = path.join(configDirectory, "usage-history");
  const now = new Date();
  const months = [
    now.toISOString().slice(0, 7),
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 7),
  ];
  const settingsFile = process.env["CLAUDE_CONFIG_DIR"]
    ? path.join(configDirectory, ".claude.json")
    : path.join(home, ".claude.json");
  let signedInAs: string | undefined;
  try {
    const settings = record(JSON.parse(readFileSync(settingsFile, "utf8")));
    const oauth = record(settings?.["oauthAccount"]);
    if (typeof oauth?.["emailAddress"] === "string") signedInAs = oauth["emailAddress"];
  } catch {
  }
  for (const month of months) {
    let parsed: ReturnType<typeof parseClaudeUsage>;
    try {
      parsed = parseClaudeUsage(readTail(path.join(history, `usage-${month}.jsonl`)).split("\n"), signedInAs);
    } catch {
      continue;
    }
    if (!parsed) continue;
    return {
      id: "claude",
      label: "Claude",
      rowKind: "account",
      rows: parsed.rows,
      ...(parsed.recordedAt ? { recordedAt: parsed.recordedAt } : {}),
    };
  }
  return undefined;
}

let antigravityCache: { executable: string; at: number; source: ModelUsageSource } | undefined;
const antigravityRuns = new Map<string, Promise<ModelUsageSource>>();

function readAntigravityUsage(
  executable: string,
  now: () => number,
): Promise<ModelUsageSource> {
  const cached = antigravityCache;
  if (cached && cached.executable === executable && now() - cached.at < ANTIGRAVITY_CACHE_MS)
    return Promise.resolve(cached.source);
  const running = antigravityRuns.get(executable);
  if (running) return running;
  const run = runAntigravityUsage(executable, now).finally(() => {
    if (antigravityRuns.get(executable) === run) antigravityRuns.delete(executable);
  });
  antigravityRuns.set(executable, run);
  return run;
}

async function runAntigravityUsage(
  executable: string,
  now: () => number,
): Promise<ModelUsageSource> {
  let source: ModelUsageSource;
  try {
    const { stdout } = await execFileAsync(executable, ["-p", "/usage"], {
      cwd: tmpdir(),
      timeout: 25_000,
      maxBuffer: 1024 * 1024,
      env: process.env,
    });
    const rows = parseAntigravityUsage(stdout);
    source = rows.length > 0
      ? { id: "antigravity", label: "Antigravity", rowKind: "group", rows, recordedAt: new Date(now()).toISOString() }
      : failed("antigravity", "Antigravity", "read_failed");
  } catch {
    source = failed("antigravity", "Antigravity", "cli_failed");
  }
  antigravityCache = { executable, at: now(), source };
  return source;
}

export async function readModelUsage(options: ModelUsageOptions = {}): Promise<ModelUsageReport> {
  const home = options.home ?? homedir();
  const now = options.now ?? Date.now;
  const [claude, codex, executable] = await Promise.all([
    readClaudeUsageFromDisk(home).catch(() => undefined),
    readCodexUsage(home).catch(() => undefined),
    options.resolveAntigravity
      ? options.resolveAntigravity().catch(() => undefined)
      : Promise.resolve<string | undefined>(undefined),
  ]);
  const antigravity = executable
    ? await readAntigravityUsage(executable, now)
    : failed("antigravity", "Antigravity", "cli_missing");
  return {
    readAt: new Date(now()).toISOString(),
    sources: [
      claude ?? failed("claude", "Claude", "no_local_record"),
      codex ?? failed("codex", "Codex", "no_local_record"),
      antigravity,
    ],
  };
}
