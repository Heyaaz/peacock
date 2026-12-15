import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_WATCH_DIGEST_CADENCE,
  WATCH_DELIVERIES,
  WATCH_DIGEST_CADENCES,
  WATCH_INTERVAL_MS,
  WATCH_NOT_USEFUL_REASONS,
  WATCH_NOTE_LIMIT,
} from "../shared/watch-ipc.js";
import type {
  PullWatch,
  PullWatchInput,
  WatchDelivery,
  WatchDigestCadence,
  WatchFeedbackInput,
  WatchFinding,
  WatchMute,
  WatchNotUsefulReason,
  WatchState,
} from "../shared/watch-ipc.js";
import { classifyGithubFailure, defaultCommandRunner, readGhJson } from "./repo-service.js";
import type { CommandRunner, GithubFailureClassification } from "./repo-service.js";
import {
  applyFailure,
  applyFeedback,
  applyLook,
  applyResume,
  dismissFinding,
  isDue,
  markSeen,
  parsePullSnapshot,
  PULL_WATCH_FIELDS,
  removeMute,
} from "../shared/watch-diff.js";
import type { PullSnapshot, WatchRecord } from "../shared/watch-diff.js";
import { collectDigest, immediateNotices, isDigestDue, nextDigestAt } from "./watch-delivery.js";
import type { WatchNotice } from "./watch-delivery.js";


export const WATCH_TICK_MS = 5 * 60_000;
export const WATCH_RETRY_MS = 10 * 60_000;
export const WATCH_WAKE_DELAY_MS = 30_000;
export const WATCH_START_DELAY_MS = 20_000;

const NON_INTERACTIVE: Readonly<Record<string, string>> = Object.freeze({
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  GH_NO_EXTENSION_UPDATE_NOTIFIER: "1",
  GH_SPINNER_DISABLED: "1",
  GH_HOST: "github.com",
  NO_COLOR: "1",
});

const GITHUB_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
const RECORD_FILE = /^[0-9a-f-]{36}\.json$/u;
const TITLE_LIMIT = 256;
const WORKSPACE_LIMIT = 4096;
const ID_LIMIT = 100;
const SEEN_LIMIT = 500;
const NAME_LIMIT = 200;
const NOTE_INPUT_LIMIT = WATCH_NOTE_LIMIT * 4;

function isRepository(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = value.split("/");
  return parts.length === 2 && parts.every((part) => GITHUB_NAME.test(part));
}

function isPullNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function oneLine(value: string, limit: number): string {
  return value.replace(/[\r\n\t\0]+/gu, " ").trim().slice(0, limit);
}

export function validateWatchId(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > ID_LIMIT) throw new Error("invalid watch id");
  return value;
}

export function validatePullWatchInput(input: unknown): PullWatchInput {
  if (!input || typeof input !== "object") throw new Error("invalid watch");
  const value = input as Record<string, unknown>;
  if (!isRepository(value.repo)) throw new Error("invalid watch repository");
  if (!isPullNumber(value.number)) throw new Error("invalid pull request number");
  const title = typeof value.title === "string" ? oneLine(value.title, TITLE_LIMIT) : "";
  const workspace =
    typeof value.workspace === "string" &&
    value.workspace.length > 0 &&
    value.workspace.length <= WORKSPACE_LIMIT &&
    !value.workspace.includes("\0")
      ? value.workspace
      : undefined;
  return { repo: value.repo, number: value.number, title, ...(workspace ? { workspace } : {}) };
}

export function validateWatchOptions(input: unknown): { ci: boolean; reviews: boolean } {
  if (!input || typeof input !== "object") throw new Error("invalid watch options");
  const { ci, reviews } = input as Record<string, unknown>;
  if (typeof ci !== "boolean" || typeof reviews !== "boolean") throw new Error("invalid watch options");
  if (!ci && !reviews) throw new Error("a watch has to look at CI or reviews");
  return { ci, reviews };
}

export function validateWatchMute(input: unknown): WatchMute {
  if (!input || typeof input !== "object") throw new Error("invalid mute");
  const value = input as Record<string, unknown>;
  if (value.kind === "check" && typeof value.name === "string" && value.name && value.name.length <= NAME_LIMIT)
    return { kind: "check", name: value.name };
  if (value.kind === "reviewer" && typeof value.login === "string" && value.login && value.login.length <= NAME_LIMIT)
    return { kind: "reviewer", login: value.login };
  throw new Error("invalid mute");
}

export function validateWatchDelivery(input: unknown): WatchDelivery {
  if (!(WATCH_DELIVERIES as readonly unknown[]).includes(input)) throw new Error("invalid watch delivery");
  return input as WatchDelivery;
}

export function validateDigestCadence(input: unknown): WatchDigestCadence {
  if (!(WATCH_DIGEST_CADENCES as readonly unknown[]).includes(input)) throw new Error("invalid digest cadence");
  return input as WatchDigestCadence;
}

export function validateFindingIds(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > SEEN_LIMIT) throw new Error("invalid finding ids");
  return input.map(validateWatchId);
}

export function validateWatchFeedback(input: unknown): WatchFeedbackInput {
  if (!input || typeof input !== "object") throw new Error("invalid feedback");
  const value = input as Record<string, unknown>;
  const findingId = validateWatchId(value.findingId);
  if (value.verdict !== "useful" && value.verdict !== "not-useful") throw new Error("invalid feedback");
  let reasons: WatchNotUsefulReason[] | undefined;
  if (value.reasons !== undefined) {
    if (!Array.isArray(value.reasons) || value.reasons.length > WATCH_NOT_USEFUL_REASONS.length * 2)
      throw new Error("invalid feedback reasons");
    reasons = value.reasons.map((reason) => {
      if (!(WATCH_NOT_USEFUL_REASONS as readonly unknown[]).includes(reason)) throw new Error("invalid feedback reason");
      return reason as WatchNotUsefulReason;
    });
  }
  if (value.note !== undefined && (typeof value.note !== "string" || value.note.length > NOTE_INPUT_LIMIT))
    throw new Error("invalid feedback note");
  return {
    findingId,
    verdict: value.verdict,
    ...(reasons ? { reasons } : {}),
    ...(typeof value.note === "string" ? { note: value.note } : {}),
  };
}

function readRecord(raw: string, id: string): WatchRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const record = parsed as Partial<WatchRecord> | null;
  const watch = record?.watch;
  if (!record || record.version !== 1 || !watch || watch.id !== id) return undefined;
  if (!isRepository(watch.repo) || !isPullNumber(watch.number) || !Array.isArray(record.findings)) return undefined;
  if (!Array.isArray(watch.mutes) || !Array.isArray(watch.notes)) return undefined;
  if (!(WATCH_DELIVERIES as readonly unknown[]).includes(watch.delivery)) watch.delivery = "immediate";
  return record as WatchRecord;
}

async function atomicJson(file: string, value: unknown): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { encoding: "utf8", mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

type Look = { snapshot: PullSnapshot } | { failure: GithubFailureClassification };

export interface WatchServiceOptions {
  directory: string;
  ghExecutable?: string;
  run?: CommandRunner;
  now?: () => number;
  newId?: () => string;
  notify?: (state: WatchState) => void;
  announce?: (notice: WatchNotice) => void;
  log?: (message: string) => void;
  intervalMs?: number;
  retryMs?: number;
  tickMs?: number;
  wakeDelayMs?: number;
  startDelayMs?: number;
}

export class WatchService {
  private readonly directory: string;
  private readonly ghExecutable: string;
  private readonly run: CommandRunner;
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly notify?: (state: WatchState) => void;
  private readonly announce?: (notice: WatchNotice) => void;
  private readonly log: (message: string) => void;
  private readonly intervalMs: number;
  private readonly retryMs: number;
  private readonly tickMs: number;
  private readonly wakeDelayMs: number;
  private readonly startDelayMs: number;
  private readonly records = new Map<string, WatchRecord>();
  private enabled = true;
  private digestCadence: WatchDigestCadence = DEFAULT_WATCH_DIGEST_CADENCE;
  private lastDigestAt?: string;
  private configCorrupt = false;
  private loading?: Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();
  private ticking?: Promise<void>;
  private again = false;
  private timer?: ReturnType<typeof setInterval>;
  private delayed?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(options: WatchServiceOptions) {
    if (!path.isAbsolute(options.directory)) throw new Error("watch directory must be absolute");
    this.directory = options.directory;
    this.ghExecutable = options.ghExecutable ?? "gh";
    this.run = options.run ?? defaultCommandRunner(this.ghExecutable);
    this.now = options.now ?? Date.now;
    this.newId = options.newId ?? randomUUID;
    this.notify = options.notify;
    this.announce = options.announce;
    this.log = options.log ?? (() => undefined);
    this.intervalMs = options.intervalMs ?? WATCH_INTERVAL_MS;
    this.retryMs = options.retryMs ?? WATCH_RETRY_MS;
    this.tickMs = options.tickMs ?? WATCH_TICK_MS;
    this.wakeDelayMs = options.wakeDelayMs ?? WATCH_WAKE_DELAY_MS;
    this.startDelayMs = options.startDelayMs ?? WATCH_START_DELAY_MS;
  }

  async read(): Promise<WatchState> {
    await this.load();
    return this.state();
  }

  create(input: PullWatchInput): Promise<PullWatch> {
    return this.exclusive(async () => {
      const at = new Date(this.now()).toISOString();
      const existing = [...this.records.values()].find(
        (record) =>
          record.watch.repo.toLowerCase() === input.repo.toLowerCase() && record.watch.number === input.number,
      );
      let record: WatchRecord;
      if (existing) {
        const resumed = existing.watch.status === "active" ? existing : applyResume(existing, this.now());
        record = {
          ...resumed,
          watch: {
            ...resumed.watch,
            title: input.title || resumed.watch.title,
            ...(input.workspace ? { workspace: input.workspace } : {}),
          },
        };
      } else {
        record = {
          version: 1,
          watch: {
            id: this.newId(),
            repo: input.repo,
            number: input.number,
            title: input.title,
            url: `https://github.com/${input.repo}/pull/${input.number}`,
            ...(input.workspace ? { workspace: input.workspace } : {}),
            ci: true,
            reviews: true,
            delivery: "immediate",
            status: "active",
            mutes: [],
            notes: [],
            baselined: false,
            createdAt: at,
          },
          findings: [],
        };
      }
      await this.save(record);
      this.changed();
      this.soon();
      return record.watch;
    });
  }

  remove(id: string): Promise<void> {
    return this.exclusive(async () => {
      if (!this.records.delete(id)) return;
      await rm(this.recordFile(id), { force: true });
      this.changed();
    });
  }

  resume(id: string): Promise<PullWatch> {
    return this.change(id, (record) => applyResume(record, this.now()), true);
  }

  setOptions(id: string, options: { ci: boolean; reviews: boolean }): Promise<PullWatch> {
    return this.change(id, (record) => ({ ...record, watch: { ...record.watch, ...options } }));
  }

  unmute(id: string, mute: WatchMute): Promise<PullWatch> {
    return this.change(id, (record) => removeMute(record, mute));
  }

  setDelivery(id: string, delivery: WatchDelivery): Promise<PullWatch> {
    return this.change(id, (record) => ({ ...record, watch: { ...record.watch, delivery } }));
  }

  setEnabled(enabled: boolean): Promise<boolean> {
    return this.exclusive(async () => {
      await this.writeConfig({ enabled });
      this.enabled = enabled;
      this.changed();
      if (enabled) this.soon();
      return enabled;
    });
  }

  setDigestCadence(cadence: WatchDigestCadence): Promise<WatchDigestCadence> {
    return this.exclusive(async () => {
      await this.writeConfig({ digestCadence: cadence });
      this.digestCadence = cadence;
      this.changed();
      this.soon();
      return cadence;
    });
  }

  markSeen(ids: readonly string[]): Promise<void> {
    const wanted = new Set(ids);
    return this.exclusive(async () => {
      let touched = false;
      for (const record of [...this.records.values()]) {
        const next = markSeen(record, wanted, this.now());
        if (next === record) continue;
        await this.save(next);
        touched = true;
      }
      if (touched) this.changed();
    });
  }

  feedback(input: WatchFeedbackInput): Promise<void> {
    return this.exclusive(async () => {
      for (const record of [...this.records.values()]) {
        const next = applyFeedback(record, input, this.now());
        if (!next) continue;
        await this.save(next);
        this.changed();
        return;
      }
      throw new Error("finding not found");
    });
  }

  dismiss(findingId: string): Promise<void> {
    return this.exclusive(async () => {
      const record = this.recordOf(findingId);
      if (!record) throw new Error("finding not found");
      await this.save(dismissFinding(record, findingId, this.now()));
      this.changed();
    });
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.timer.unref?.();
    this.later(this.startDelayMs);
  }

  wake(): void {
    if (!this.timer) return;
    this.later(this.wakeDelayMs);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.delayed) clearTimeout(this.delayed);
    this.timer = undefined;
    this.delayed = undefined;
  }

  tick(): Promise<void> {
    if (this.ticking) {
      this.again = true;
      return this.ticking;
    }
    this.ticking = this.tickNow().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  private async tickNow(): Promise<void> {
    await this.load();
    do {
      this.again = false;
      const due = [...this.records.values()]
        .filter((record) => isDue(record.watch, this.now()))
        .map((record) => record.watch.id);
      for (const id of due) {
        if (this.stopped || !this.enabled) return;
        try {
          await this.look(id);
        } catch (error) {
          this.log(`watch ${id} could not be updated: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } while (this.again && !this.stopped);
    if (this.stopped || !this.enabled) return;
    try {
      await this.digestIfDue();
    } catch (error) {
      this.log(`watch digest could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private digestIfDue(): Promise<void> {
    return this.exclusive(async () => {
      const now = this.now();
      if (!this.enabled || !isDigestDue({ cadence: this.digestCadence, lastDigestAt: this.lastDigestAt }, now)) return;
      const { changed, gathered, unseen } = collectDigest([...this.records.values()], this.newId(), now);
      for (const record of changed) await this.save(record);
      const at = new Date(now).toISOString();
      await this.writeConfig({ lastDigestAt: at });
      this.lastDigestAt = at;
      if (gathered > 0) this.changed();
      if (unseen > 0) this.tell({ kind: "digest", count: unseen });
    });
  }

  private tell(notice: WatchNotice): void {
    try {
      this.announce?.(notice);
    } catch (error) {
      this.log(`watch notice could not be shown: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async look(id: string): Promise<void> {
    const before = this.records.get(id);
    if (!before || !this.enabled || !isDue(before.watch, this.now())) return;
    const { repo, number } = before.watch;
    let look: Look;
    try {
      const answer = await readGhJson(
        this.run,
        this.ghExecutable,
        ["pr", "view", String(number), "--repo", repo, "--json", PULL_WATCH_FIELDS],
        { env: NON_INTERACTIVE },
      );
      look = { snapshot: parsePullSnapshot(answer) };
    } catch (error) {
      look = { failure: classifyGithubFailure(error) };
    }
    await this.exclusive(async () => {
      const current = this.records.get(id);
      if (!current || current.watch.status !== "active" || !this.enabled) return;
      const context = { now: this.now(), newId: this.newId, intervalMs: this.intervalMs, retryMs: this.retryMs };
      const next =
        "snapshot" in look ? applyLook(current, look.snapshot, context) : applyFailure(current, look.failure, context);
      await this.save(next);
      this.changed();
      for (const notice of immediateNotices(current, next)) this.tell(notice);
    });
  }

  private change(id: string, update: (record: WatchRecord) => WatchRecord, lookSoon = false): Promise<PullWatch> {
    return this.exclusive(async () => {
      const record = this.records.get(id);
      if (!record) throw new Error("watch not found");
      const next = update(record);
      await this.save(next);
      this.changed();
      if (lookSoon) this.soon();
      return next.watch;
    });
  }

  private recordOf(findingId: string): WatchRecord | undefined {
    for (const record of this.records.values())
      if (record.findings.some((finding) => finding.id === findingId)) return record;
    return undefined;
  }

  private soon(): void {
    if (this.timer) this.later(0);
  }

  private later(ms: number): void {
    if (this.delayed) clearTimeout(this.delayed);
    this.delayed = setTimeout(() => {
      this.delayed = undefined;
      void this.tick();
    }, ms);
    this.delayed.unref?.();
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(() => this.load()).then(work);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private load(): Promise<void> {
    if (!this.loading) {
      const loading = this.loadNow();
      this.loading = loading;
      loading.catch(() => {
        if (this.loading === loading) this.loading = undefined;
      });
    }
    return this.loading;
  }

  private async loadNow(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    let raw: string | undefined;
    try {
      raw = await readFile(this.configFile(), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.configUnreadable(error);
    }
    if (raw !== undefined) {
      try {
        const config = JSON.parse(raw) as {
          enabled?: unknown;
          digestCadence?: unknown;
          lastDigestAt?: unknown;
        } | null;
        if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("not a settings object");
        this.enabled = config.enabled !== false;
        if ((WATCH_DIGEST_CADENCES as readonly unknown[]).includes(config.digestCadence))
          this.digestCadence = config.digestCadence as WatchDigestCadence;
        if (typeof config.lastDigestAt === "string" && Number.isFinite(Date.parse(config.lastDigestAt)))
          this.lastDigestAt = config.lastDigestAt;
      } catch (error) {
        this.configUnreadable(error);
      }
    }
    if (!this.lastDigestAt) {
      const at = new Date(this.now()).toISOString();
      await this.writeConfig({ lastDigestAt: at });
      this.lastDigestAt = at;
    }
    for (const name of await readdir(this.directory)) {
      if (!RECORD_FILE.test(name)) continue;
      const id = name.slice(0, -".json".length);
      try {
        const record = readRecord(await readFile(path.join(this.directory, name), "utf8"), id);
        if (record) this.records.set(id, record);
        else this.log(`watch file ${name} was not readable and is skipped`);
      } catch (error) {
        this.log(`watch file ${name} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  private configUnreadable(error: unknown): void {
    this.configCorrupt = true;
    this.log(
      `watch config.json could not be read, so the defaults are used and the file is kept: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  private async writeConfig(
    change: Partial<{ enabled: boolean; digestCadence: WatchDigestCadence; lastDigestAt: string }>,
  ): Promise<void> {
    if (this.configCorrupt) {
      if (change.enabled === undefined && change.digestCadence === undefined) return;
      await rename(this.configFile(), `${this.configFile()}.corrupt`).catch(() => undefined);
      this.configCorrupt = false;
    }
    await atomicJson(this.configFile(), {
      enabled: this.enabled,
      digestCadence: this.digestCadence,
      ...(this.lastDigestAt ? { lastDigestAt: this.lastDigestAt } : {}),
      ...change,
    });
  }

  private async save(record: WatchRecord): Promise<void> {
    await atomicJson(this.recordFile(record.watch.id), record);
    this.records.set(record.watch.id, record);
  }

  private state(): WatchState {
    const records = [...this.records.values()];
    const findings: WatchFinding[] = records.flatMap((record) => record.findings);
    const next = nextDigestAt({ cadence: this.digestCadence, lastDigestAt: this.lastDigestAt });
    return {
      enabled: this.enabled,
      digestCadence: this.digestCadence,
      ...(this.lastDigestAt ? { lastDigestAt: this.lastDigestAt } : {}),
      ...(next ? { nextDigestAt: next } : {}),
      watches: records
        .map((record) => record.watch)
        .sort((left, right) => left.createdAt.localeCompare(right.createdAt)),
      findings: findings.sort((left, right) => right.createdAt.localeCompare(left.createdAt)),
    };
  }

  private changed(): void {
    this.notify?.(this.state());
  }

  private configFile(): string {
    return path.join(this.directory, "config.json");
  }

  private recordFile(id: string): string {
    return path.join(this.directory, `${id}.json`);
  }
}
