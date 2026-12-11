import { execFile } from "node:child_process";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ModelUsageRow,
  ModelUsageSource,
  ModelUsageWindow,
  ModelUsageReport,
} from "../shared/model-usage.js";

const execFileAsync = promisify(execFile);

/**
 * How much of a rollout or usage file is read.
 *
 * Both files are append-only and already large (a rollout passed 100 MB here), so
 * only the end is read: the last token_count of a rollout and the last few hours
 * of Claude's status-line captures lie within it.
 */
const TAIL_BYTES = 512 * 1024;

/**
 * Running the Antigravity CLI is the expensive part (a few seconds, a process each
 * time), while its windows move at the pace of a turn. Ten minutes of cache keeps a
 * one-minute window poll from spawning it every minute.
 */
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

function remaining(usedPercent: number): number {
  const left = Math.max(0, Math.min(100, 100 - usedPercent));
  return Math.round(left * 10) / 10;
}

function isoFromSeconds(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function isoFromText(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const date = new Date(value);
  // Antigravity sends the epoch as its "no reset" answer; it is not a date to show.
  if (Number.isNaN(date.getTime()) || date.getUTCFullYear() <= 1970) return undefined;
  return date.toISOString();
}

/** A rolling window named by how long it lasts, which is what the three providers meter. */
function kindOfMinutes(minutes: number): ModelUsageWindow["kind"] {
  if (minutes > 0 && minutes <= 360) return "five_hour";
  if (minutes >= 1440) return "weekly";
  return "scoped";
}

function windowOf(
  kind: ModelUsageWindow["kind"],
  usedPercent: unknown,
  resetsAt: string | undefined,
  label?: string,
): ModelUsageWindow | undefined {
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return undefined;
  return {
    kind,
    ...(label ? { label } : {}),
    remainingPercent: remaining(usedPercent),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/**
 * Codex's own account of its windows, from a session rollout's `token_count` event.
 *
 * Every event carries the latest reading, so the last one in the file is the
 * current state even though it was written before the turn finished.
 */
export function parseCodexRollout(
  lines: readonly string[],
): { limit: string; windows: ModelUsageWindow[]; recordedAt?: string } | undefined {
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index];
    if (!line || !line.includes("rate_limits")) continue;
    let row: Record<string, unknown> | undefined;
    try {
      row = record(JSON.parse(line));
    } catch {
      continue;
    }
    const limits = record(record(row?.["payload"])?.["rate_limits"]);
    if (!limits) continue;
    const windows: ModelUsageWindow[] = [];
    for (const key of ["primary", "secondary"]) {
      const window = record(limits[key]);
      if (!window) continue;
      const minutes = typeof window["window_minutes"] === "number" ? window["window_minutes"] : 0;
      const built = windowOf(
        kindOfMinutes(minutes),
        window["used_percent"],
        isoFromSeconds(window["resets_at"]),
      );
      if (built) windows.push(built);
    }
    if (windows.length === 0) continue;
    const limitName = limits["limit_name"];
    return {
      limit: typeof limitName === "string" && limitName ? limitName : "Codex",
      windows,
      ...(typeof row?.["timestamp"] === "string" ? { recordedAt: row["timestamp"] } : {}),
    };
  }
  return undefined;
}

/** The newest rollout files, day by day, which is where the freshest windows are. */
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

/** One status-line capture: the five-hour and weekly windows, and any scoped model limit. */
export function parseClaudeUsage(
  lines: readonly string[],
  signedInAs?: string,
): { rows: ModelUsageRow[]; recordedAt?: string } | undefined {
  const byAccount = new Map<string, { row: ModelUsageRow; recordedAt?: string }>();
  for (const line of lines) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown> | undefined;
    try {
      entry = record(JSON.parse(line));
    } catch {
      continue;
    }
    if (!entry) continue;
    const account = typeof entry["account"] === "string" ? entry["account"] : "";
    const email = typeof entry["email"] === "string" ? entry["email"] : "";
    if (!account && !email) continue;
    const windows: ModelUsageWindow[] = [];
    for (const [key, kind] of [["five_hour", "five_hour"], ["seven_day", "weekly"]] as const) {
      const window = record(entry[key]);
      const built = windowOf(kind, window?.["pct"], isoFromText(window?.["resets_at"]));
      if (built) windows.push(built);
    }
    if (Array.isArray(entry["scoped"])) {
      for (const scoped of entry["scoped"]) {
        const model = record(scoped);
        const name = typeof model?.["name"] === "string" ? model["name"] : "";
        if (!name) continue;
        const built = windowOf("scoped", model?.["pct"], isoFromText(model?.["resets_at"]), name);
        if (built) windows.push(built);
      }
    }
    if (windows.length === 0) continue;
    const label = email || account;
    byAccount.set(label, {
      row: { label, windows, ...(signedInAs === label ? { active: true } : {}) },
      ...(typeof entry["ts"] === "string" ? { recordedAt: entry["ts"] } : {}),
    });
  }
  if (byAccount.size === 0) return undefined;
  const rows = [...byAccount.values()];
  const recordedAt = rows
    .map((entry) => entry.recordedAt)
    .filter((value): value is string => Boolean(value))
    .sort()
    .at(-1);
  return { rows: rows.map((entry) => entry.row), ...(recordedAt ? { recordedAt } : {}) };
}

/**
 * Antigravity's `/usage` answer: one tab-separated line per window, grouped by the
 * models it covers.
 *
 *   Gemini Models  Weekly Limit Remaining  97%  2026-12-08T23:40:29Z
 */
export function parseAntigravityUsage(text: string): ModelUsageRow[] {
  const rows: ModelUsageRow[] = [];
  const byLabel = new Map<string, ModelUsageRow>();
  for (const line of text.split("\n")) {
    const columns = line.split("\t").map((column) => column.trim());
    if (columns.length < 3) continue;
    const [group, name, percent] = columns;
    if (!group || !name || !percent?.endsWith("%")) continue;
    const used = Number.parseFloat(percent.slice(0, -1));
    if (!Number.isFinite(used)) continue;
    const kind = /five/i.test(name) ? "five_hour" : /week|day/i.test(name) ? "weekly" : "scoped";
    const built = windowOf(kind, 100 - used, isoFromText(columns[3]), kind === "scoped" ? name : undefined);
    if (!built) continue;
    let row = byLabel.get(group);
    if (!row) {
      row = { label: group, windows: [] };
      byLabel.set(group, row);
      rows.push(row);
    }
    row.windows.push(built);
  }
  return rows;
}

export interface ModelUsageOptions {
  home?: string;
  /** The Antigravity CLI, resolved the way its sessions are. */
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
      /* an unreadable rollout does not stop the next one */
    }
  }
  return undefined;
}

async function readClaudeUsage(home: string): Promise<ModelUsageSource | undefined> {
  const configDirectory = process.env["CLAUDE_CONFIG_DIR"] || path.join(home, ".claude");
  const history = path.join(configDirectory, "usage-history");
  // The month rolls over: the previous month's last captures are better than no row.
  const now = new Date();
  const months = [
    now.toISOString().slice(0, 7),
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 7),
  ];
  // Which of several sign-ins Claude Code is on now, so the rail can lead with it
  // instead of with whichever account happens to be closest to a limit.
  // Claude Code keeps the sign-in beside its config directory, not inside it: with
  // `CLAUDE_CONFIG_DIR` set the file moves with the directory.
  const settingsFile = process.env["CLAUDE_CONFIG_DIR"]
    ? path.join(configDirectory, ".claude.json")
    : path.join(home, ".claude.json");
  let signedInAs: string | undefined;
  try {
    const settings = record(JSON.parse(readFileSync(settingsFile, "utf8")));
    const oauth = record(settings?.["oauthAccount"]);
    if (typeof oauth?.["emailAddress"] === "string") signedInAs = oauth["emailAddress"];
  } catch {
    /* an unknown sign-in leaves every account equal */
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
/**
 * The CLI runs that are under way, per executable. A read that finds the cache empty or stale
 * waits for the run already going instead of starting its own: `agy -p /usage` takes up to 25
 * seconds, and every window that asks while it runs would otherwise start another.
 */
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

/**
 * Every provider's last known windows.
 *
 * A provider that has no local trace reports why instead of disappearing, so an
 * empty row reads as "nothing recorded yet" rather than "no such subscription".
 */
export async function readModelUsage(options: ModelUsageOptions = {}): Promise<ModelUsageReport> {
  const home = options.home ?? homedir();
  const now = options.now ?? Date.now;
  const [claude, codex, executable] = await Promise.all([
    readClaudeUsage(home).catch(() => undefined),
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
